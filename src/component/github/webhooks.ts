import { makeFunctionReference } from "convex/server";
import { Array as Arr, Effect, Option, Record, Schema } from "effect";
import { openCredential, type SystemPollEventsResult, type SystemWebhookInput, type SystemWebhookResult } from "jive-abstract-connector";
import type { PullRequestEventPayload } from "jive-resource-provider-git-host";
import { decoded, succeeded, unexpected } from "./answers";
import { gitHubFailure, type GitHubFailure } from "./failure";
import { GitHubHttp, isGitHubAppToken, type GitHubAnswer, type GitHubToken } from "./http/interface";
import { isNumericId, isOrganizationName } from "./names";
import { storedAppWebhookSecretOf } from "./signIn";

const SIGNATURE_PREFIX = "sha256=";
const HEX_64 = /^[0-9a-fA-F]{64}$/;
const HANDLED_PR_ACTIONS = new Set(["opened", "synchronize"]);

const readWebhookSecretFromEnv = (): Option.Option<string> =>
  Option.filter(
    Option.map(Option.fromUndefinedOr(process.env["GITHUB_WEBHOOK_SECRET"]), (value) => value.trim()),
    (value) => value.length > 0,
  );

const headerOf = (headers: Readonly<Record<string, string>>, name: string): Option.Option<string> => {
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === wanted) {
      const trimmed = value.trim();
      return trimmed.length > 0 ? Option.some(trimmed) : Option.none();
    }
  }
  return Option.none();
};

const utf8ArrayBuffer = (text: string): Uint8Array<ArrayBuffer> => {
  const encoded = new TextEncoder().encode(text);
  const out = new Uint8Array(new ArrayBuffer(encoded.byteLength));
  out.set(encoded);
  return out;
};

const decodeHexBytes = (hex: string): Option.Option<Uint8Array<ArrayBuffer>> => {
  if (!HEX_64.test(hex)) return Option.none();
  const out = new Uint8Array(new ArrayBuffer(32));
  for (let index = 0; index < 32; index += 1) {
    out[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  }
  return Option.some(out);
};

/** Constant-time byte comparison to prevent timing side-channels when verifying HMAC signatures. */
const constantTimeEqual = (left: Uint8Array, right: Uint8Array): boolean => {
  if (left.byteLength !== right.byteLength) return false;
  const leftView = new DataView(left.buffer, left.byteOffset, left.byteLength);
  const rightView = new DataView(right.buffer, right.byteOffset, right.byteLength);
  let diff = 0;
  for (let index = 0; index < left.byteLength; index += 1) {
    diff |= leftView.getUint8(index) ^ rightView.getUint8(index);
  }
  return diff === 0;
};

/** Verifies GitHub's `X-Hub-Signature-256` (`sha256=<hex>`) using Web Crypto HMAC-SHA256 and constant-time comparison. */
const verifyGitHubSignature = (input: {
  readonly secret: string;
  readonly body: string;
  readonly signatureHeader: string;
}): Effect.Effect<boolean, GitHubFailure> =>
  Effect.gen(function* () {
    if (!input.signatureHeader.startsWith(SIGNATURE_PREFIX)) return false;
    const maybeExpectedBytes = decodeHexBytes(input.signatureHeader.slice(SIGNATURE_PREFIX.length));
    if (Option.isNone(maybeExpectedBytes)) return false;
    const key = yield* Effect.tryPromise({
      try: () => crypto.subtle.importKey("raw", utf8ArrayBuffer(input.secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]),
      catch: () => gitHubFailure("Failed to initialize HMAC-SHA256 verification key."),
    });
    const computed = yield* Effect.tryPromise({
      try: () => crypto.subtle.sign("HMAC", key, utf8ArrayBuffer(input.body)),
      catch: () => gitHubFailure("Failed to compute HMAC-SHA256 webhook signature."),
    });
    return constantTimeEqual(new Uint8Array(computed), maybeExpectedBytes.value);
  });

const parseTimestampMs = (candidates: ReadonlyArray<Option.Option<string>>): number => {
  for (const maybeCandidate of candidates) {
    if (Option.isSome(maybeCandidate)) {
      const parsed = Date.parse(maybeCandidate.value);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return Date.now();
};

const ActionEnvelope = Schema.fromJsonString(
  Schema.Struct({
    action: Schema.String,
  }),
);

const WebhookPullRequestBody = Schema.fromJsonString(
  Schema.Struct({
    action: Schema.Literals(["opened", "synchronize"]),
    repository: Schema.Struct({
      full_name: Schema.String,
    }),
    pull_request: Schema.Struct({
      number: Schema.Int.check(Schema.isGreaterThan(0)),
      title: Schema.String,
      html_url: Schema.String,
      draft: Schema.OptionFromOptionalKey(Schema.Boolean),
      created_at: Schema.OptionFromOptionalKey(Schema.OptionFromNullOr(Schema.String)),
      updated_at: Schema.OptionFromOptionalKey(Schema.OptionFromNullOr(Schema.String)),
      user: Schema.OptionFromOptionalKey(Schema.OptionFromNullOr(Schema.Struct({ login: Schema.String }))),
      base: Schema.Struct({ ref: Schema.String }),
      head: Schema.Struct({ ref: Schema.String, sha: Schema.String }),
      labels: Schema.OptionFromOptionalKey(Schema.Array(Schema.Struct({ name: Schema.String }))),
    }),
  }),
);

const toPullRequestResourceEvent = (input: {
  readonly action: "opened" | "synchronize";
  readonly eventId: string;
  readonly repository: string;
  readonly prNumber: number;
  readonly title: string;
  readonly author: string;
  readonly baseBranch: string;
  readonly headBranch: string;
  readonly headSha: string;
  readonly url: string;
  readonly labels: ReadonlyArray<string>;
  readonly draft: boolean;
  readonly occurredAt: number;
}) => {
  const payload: PullRequestEventPayload = {
    repository: input.repository,
    prNumber: input.prNumber,
    title: input.title,
    author: input.author,
    baseBranch: input.baseBranch,
    headBranch: input.headBranch,
    headSha: input.headSha,
    url: input.url,
    labels: [...input.labels],
    draft: input.draft,
  };
  return {
    provider: "git-host",
    resourceType: "repository",
    instance: input.repository,
    eventType: input.action === "opened" ? "pull_request.opened" : "pull_request.synchronize",
    eventId: input.eventId,
    occurredAt: input.occurredAt,
    payload,
  } as const;
};

const InstallationEnvelope = Schema.fromJsonString(
  Schema.Struct({
    installation: Schema.OptionFromOptionalKey(
      Schema.Struct({
        id: Schema.Int.check(Schema.isGreaterThan(0)),
      }),
    ),
  }),
);

interface SealedWebhookConnectionRow {
  readonly connection: string;
  readonly organization: string;
  readonly accountId: string;
  readonly sealed: string;
  readonly keyVersion: number;
}

const sealedWebhookConnectionsRef = makeFunctionReference<"query", { readonly organization: string }, ReadonlyArray<SealedWebhookConnectionRow>>(
  "events:sealedWebhookConnections",
);

const maybeConnectionKeyFromEnv = (): Option.Option<string> => Option.fromUndefinedOr(process.env["CONNECTION_KEY"]);

/**
 * Resolves candidate webhook secrets for this delivery in strict priority order:
 * 1. Per-connection sealed `webhookSecret` (matched by `maybeConnectionId`, or by payload `installation.id` across
 *    active GitHub App connections for `organization` using bounded indexed reads).
 * 2. Caller-provided `maybeSecret` (for legacy/external callers).
 * 3. `GITHUB_WEBHOOK_SECRET` environment variable (backward-compatible fallback).
 */
const resolveCandidateWebhookSecrets = (input: SystemWebhookInput): Effect.Effect<ReadonlyArray<string>> =>
  Effect.promise(async () => {
    const candidates: Array<string> = [];
    const seen = new Set<string>();
    const add = (secret: string) => {
      const trimmed = secret.trim();
      if (trimmed.length > 0 && !seen.has(trimmed)) {
        seen.add(trimmed);
        candidates.push(trimmed);
      }
    };

    const maybeKey = maybeConnectionKeyFromEnv();
    if (Option.isSome(maybeKey)) {
      const maybeInstallationId = Option.flatMap(Schema.decodeUnknownOption(InstallationEnvelope)(input.body), ({ installation }) =>
        Option.map(installation, ({ id }) => id),
      );
      try {
        const rows = await input.ctx.runQuery(sealedWebhookConnectionsRef, { organization: input.organization });
        const matchedRows = Option.match(input.maybeConnectionId, {
          onSome: (connectionId) => rows.filter((row) => row.connection === connectionId),
          onNone: () => rows,
        });
        for (const row of matchedRows) {
          const opened = await openCredential(maybeKey, { sealed: row.sealed, keyVersion: row.keyVersion }, JSON.stringify([row.organization, "github"]));
          if (typeof opened === "string") continue;
          const maybeStored = storedAppWebhookSecretOf(opened.plaintext);
          if (Option.isNone(maybeStored)) continue;
          if (Option.isNone(input.maybeConnectionId) && Option.isSome(maybeInstallationId) && maybeStored.value.installationId !== maybeInstallationId.value) {
            continue;
          }
          add(maybeStored.value.webhookSecret);
        }
      } catch {
        // Fall back cleanly if the internal lookup is unavailable in an isolated unit harness.
      }
    }

    if (Option.isSome(input.maybeSecret)) add(input.maybeSecret.value);
    const maybeEnvSecret = readWebhookSecretFromEnv();
    if (Option.isSome(maybeEnvSecret)) add(maybeEnvSecret.value);

    return candidates;
  });

/**
 * Verifies an inbound GitHub webhook delivery via HMAC-SHA256 (`X-Hub-Signature-256`) and normalizes `pull_request`
 * `opened` and `synchronize` events into `git-host.repository` `ResourceEvent`s.
 */
export const receiveWebhook = (input: SystemWebhookInput): Effect.Effect<SystemWebhookResult, GitHubFailure> =>
  Effect.gen(function* () {
    const secrets = yield* resolveCandidateWebhookSecrets(input);
    if (secrets.length === 0) {
      return { status: "refused" as const, reason: "GitHub webhook secret is not configured." };
    }
    const maybeSignature = headerOf(input.headers, "x-hub-signature-256");
    if (Option.isNone(maybeSignature)) {
      return { status: "refused" as const, reason: "Missing X-Hub-Signature-256 header." };
    }
    let valid = false;
    for (const secret of secrets) {
      if (yield* verifyGitHubSignature({ secret, body: input.body, signatureHeader: maybeSignature.value })) {
        valid = true;
        break;
      }
    }
    if (!valid) {
      return { status: "refused" as const, reason: "Invalid GitHub webhook signature." };
    }

    const maybeEvent = Option.map(headerOf(input.headers, "x-github-event"), (value) => value.toLowerCase());
    if (Option.isNone(maybeEvent)) {
      return { status: "refused" as const, reason: "Missing X-GitHub-Event header." };
    }
    if (maybeEvent.value === "ping") {
      return { status: "ignored" as const, reason: "GitHub ping event" };
    }
    if (maybeEvent.value !== "pull_request") {
      return { status: "ignored" as const, reason: `Unhandled GitHub event "${maybeEvent.value}"` };
    }

    const maybeDeliveryId = headerOf(input.headers, "x-github-delivery");
    if (Option.isNone(maybeDeliveryId)) {
      return { status: "refused" as const, reason: "Missing X-GitHub-Delivery header." };
    }

    const maybeEnvelope = Schema.decodeUnknownOption(ActionEnvelope)(input.body);
    if (Option.isNone(maybeEnvelope)) {
      return { status: "refused" as const, reason: "Invalid GitHub pull_request webhook payload." };
    }
    if (!HANDLED_PR_ACTIONS.has(maybeEnvelope.value.action)) {
      return { status: "ignored" as const, reason: `Unhandled GitHub pull_request action "${maybeEnvelope.value.action}"` };
    }

    const maybeParsed = Schema.decodeUnknownOption(WebhookPullRequestBody)(input.body);
    if (Option.isNone(maybeParsed)) {
      return { status: "refused" as const, reason: "Invalid GitHub pull_request webhook payload." };
    }
    const { action, repository, pull_request: pr } = maybeParsed.value;
    const author = Option.getOrElse(
      Option.map(Option.flatten(pr.user), ({ login }) => login),
      () => "ghost",
    );
    const labels = Option.getOrElse(pr.labels, () => []).map(({ name }) => name);
    const draft = Option.getOrElse(pr.draft, () => false);
    const occurredAt = parseTimestampMs([Option.flatten(pr.updated_at), Option.flatten(pr.created_at)]);

    return {
      status: "received" as const,
      events: [
        toPullRequestResourceEvent({
          action,
          eventId: maybeDeliveryId.value,
          repository: repository.full_name,
          prNumber: pr.number,
          title: pr.title,
          author,
          baseBranch: pr.base.ref,
          headBranch: pr.head.ref,
          headSha: pr.head.sha,
          url: pr.html_url,
          labels,
          draft,
          occurredAt,
        }),
      ],
    };
  });

const PollCursor = Schema.fromJsonString(
  Schema.Struct({
    owner: Schema.OptionFromOptionalKey(Schema.String),
    etag: Schema.OptionFromOptionalKey(Schema.String),
    lastEventId: Schema.OptionFromOptionalKey(Schema.String),
  }),
);

const encodePollCursor = (cursor: {
  readonly owner: Option.Option<string>;
  readonly etag: Option.Option<string>;
  readonly lastEventId: Option.Option<string>;
}): Option.Option<string> => {
  const fields = Record.getSomes(cursor);
  return Object.keys(fields).length === 0 ? Option.none() : Option.some(JSON.stringify(fields));
};

const AuthenticatedUserLogin = Schema.fromJsonString(Schema.Struct({ login: Schema.String }));

const RawGitHubEvent = Schema.Struct({
  id: Schema.String,
  type: Schema.String,
  created_at: Schema.OptionFromOptionalKey(Schema.OptionFromNullOr(Schema.String)),
  repo: Schema.OptionFromOptionalKey(Schema.Struct({ name: Schema.String })),
  actor: Schema.OptionFromOptionalKey(Schema.Struct({ login: Schema.String })),
  payload: Schema.OptionFromOptionalKey(Schema.Unknown),
});

const RawGitHubEvents = Schema.fromJsonString(Schema.Array(RawGitHubEvent));

const PollPullRequestPayload = Schema.Struct({
  action: Schema.Literals(["opened", "synchronize"]),
  pull_request: Schema.Struct({
    number: Schema.Int.check(Schema.isGreaterThan(0)),
    title: Schema.OptionFromOptionalKey(Schema.String),
    html_url: Schema.OptionFromOptionalKey(Schema.String),
    draft: Schema.OptionFromOptionalKey(Schema.Boolean),
    created_at: Schema.OptionFromOptionalKey(Schema.OptionFromNullOr(Schema.String)),
    updated_at: Schema.OptionFromOptionalKey(Schema.OptionFromNullOr(Schema.String)),
    user: Schema.OptionFromOptionalKey(Schema.OptionFromNullOr(Schema.Struct({ login: Schema.String }))),
    base: Schema.Struct({ ref: Schema.String }),
    head: Schema.Struct({ ref: Schema.String, sha: Schema.String }),
    labels: Schema.OptionFromOptionalKey(Schema.Array(Schema.Struct({ name: Schema.String }))),
  }),
});

const isSeenEvent = (eventId: string, lastEventId: string): boolean => {
  if (eventId === lastEventId) return true;
  if (isNumericId(eventId) && isNumericId(lastEventId)) {
    return BigInt(eventId) <= BigInt(lastEventId);
  }
  return false;
};

/**
 * Polls GitHub's Events API using conditional `If-None-Match` ETags (0 rate-limit points on `304 Not Modified`)
 * and normalizes unseen `PullRequestEvent` (`opened` / `synchronize`) entries into `git-host.repository` events.
 */
export function* pollEvents({
  token,
  maybeCursor,
}: {
  readonly token: GitHubToken;
  readonly maybeCursor: Option.Option<string>;
}): Effect.fn.Return<SystemPollEventsResult, GitHubFailure, GitHubHttp> {
  const doing = "polling GitHub events";
  let maybeOwner = Option.none<string>();
  let maybeEtag = Option.none<string>();
  let maybeLastEventId = Option.none<string>();

  if (Option.isSome(maybeCursor)) {
    const maybeParsed = Schema.decodeUnknownOption(PollCursor)(maybeCursor.value);
    if (Option.isNone(maybeParsed)) {
      return { status: "refused" as const, reason: "Invalid GitHub poll cursor." };
    }
    maybeOwner = Option.filter(
      Option.map(maybeParsed.value.owner, (value) => value.trim()),
      (value) => value.length > 0,
    );
    maybeEtag = Option.filter(
      Option.map(maybeParsed.value.etag, (value) => value.trim()),
      (value) => value.length > 0,
    );
    maybeLastEventId = Option.filter(
      Option.map(maybeParsed.value.lastEventId, (value) => value.trim()),
      (value) => value.length > 0,
    );
  }

  if (Option.isSome(maybeOwner) && !isOrganizationName(maybeOwner.value)) {
    return { status: "refused" as const, reason: `"${maybeOwner.value}" isn't a valid GitHub organization or user login.` };
  }

  const http = yield* GitHubHttp;
  const query = { per_page: "100" };
  let answer: GitHubAnswer;

  if (Option.isSome(maybeOwner)) {
    answer = yield* http.readConditional({ token, path: ["orgs", maybeOwner.value, "events"], query, maybeIfNoneMatch: maybeEtag });
    if (answer.status === 404) {
      answer = yield* http.readConditional({ token, path: ["users", maybeOwner.value, "received_events"], query, maybeIfNoneMatch: maybeEtag });
    }
  } else if (isGitHubAppToken(token)) {
    const path = token.ownerType === "Organization" ? ["orgs", token.owner, "events"] : ["users", token.owner, "received_events"];
    answer = yield* http.readConditional({ token, path, query, maybeIfNoneMatch: maybeEtag });
  } else {
    const userAnswer = yield* http.read({ token, path: ["user"], query: {} });
    if (!succeeded(userAnswer)) return yield* unexpected({ answer: userAnswer, doing });
    const user = yield* decoded({ schema: AuthenticatedUserLogin, answer: userAnswer, doing });
    answer = yield* http.readConditional({ token, path: ["users", user.login, "received_events"], query, maybeIfNoneMatch: maybeEtag });
  }

  if (answer.status === 304) {
    return {
      status: "polled" as const,
      events: [],
      maybeNextCursor: maybeCursor,
    };
  }
  if (!succeeded(answer)) return yield* unexpected({ answer, doing });

  const rawEvents = yield* decoded({ schema: RawGitHubEvents, answer, doing });
  const unseen: Array<typeof RawGitHubEvent.Type> = [];
  for (const event of rawEvents) {
    if (Option.isSome(maybeLastEventId) && isSeenEvent(event.id, maybeLastEventId.value)) break;
    unseen.push(event);
  }

  // Emit in chronological order (oldest unseen first) so `opened` precedes `synchronize`.
  const normalized = [];
  for (const event of unseen.reverse()) {
    if (event.type !== "PullRequestEvent" || Option.isNone(event.repo) || Option.isNone(event.payload)) continue;
    const maybePrPayload = Schema.decodeUnknownOption(PollPullRequestPayload)(event.payload.value);
    if (Option.isNone(maybePrPayload)) continue;
    const { action, pull_request: pr } = maybePrPayload.value;
    const fullName = event.repo.value.name;
    const author = Option.getOrElse(
      Option.orElse(
        Option.map(Option.flatten(pr.user), ({ login }) => login),
        () => Option.map(event.actor, ({ login }) => login),
      ),
      () => "ghost",
    );
    const title = Option.getOrElse(pr.title, () => "");
    const url = Option.getOrElse(pr.html_url, () => `https://github.com/${fullName}/pull/${pr.number}`);
    const labels = Option.getOrElse(pr.labels, () => []).map(({ name }) => name);
    const draft = Option.getOrElse(pr.draft, () => false);
    const occurredAt = parseTimestampMs([Option.flatten(pr.updated_at), Option.flatten(pr.created_at), Option.flatten(event.created_at)]);

    normalized.push(
      toPullRequestResourceEvent({
        action,
        eventId: `gh-event:${event.id}`,
        repository: fullName,
        prNumber: pr.number,
        title,
        author,
        baseBranch: pr.base.ref,
        headBranch: pr.head.ref,
        headSha: pr.head.sha,
        url,
        labels,
        draft,
        occurredAt,
      }),
    );
  }

  const maybeNextEtag = Option.orElse(answer.maybeEtag, () => maybeEtag);
  const maybeNextLastEventId = Option.orElse(
    Option.map(Arr.head(rawEvents), ({ id }) => id),
    () => maybeLastEventId,
  );

  return {
    status: "polled" as const,
    events: normalized,
    maybeNextCursor: encodePollCursor({ owner: maybeOwner, etag: maybeNextEtag, lastEventId: maybeNextLastEventId }),
  };
}
