import { makeFunctionReference } from "convex/server";
import { Array as Arr, Effect, Option, Record, Schema } from "effect";
import { openCredential, reachIncludes, type SystemPollEventsResult, type SystemWebhookInput, type SystemWebhookResult } from "jive-abstract-connector";
import type { PullRequestCommentEventPayload, PullRequestEventPayload, PushEventPayload } from "jive-resource-provider-git-host";
import { decoded, isMissing, reasonOf, succeeded, unexpected } from "./answers";
import { gitHubFailure, type GitHubFailure } from "./failure";
import { GitHubHttp, isGitHubAppToken, type GitHubAnswer, type GitHubToken } from "./http/interface";
import { isNumericId, isOrganizationName, parseRepositoryId } from "./names";
import { pollReactions, ReactionPositions, type PolledReactions } from "./reactions";
import { storedAppMetadataOf } from "./signIn";

const SIGNATURE_PREFIX = "sha256=";
const HEX_64 = /^[0-9a-fA-F]{64}$/;
const HANDLED_PR_ACTIONS = new Set(["opened", "synchronize"]);
const APP_ACCOUNT_PREFIX = "app:";
const CUSTOM_APP_ACCOUNT_PREFIX = "custom-app:";

/**
 * Reads all non-empty Jive GitHub webhook secrets from environment variables in rotation order:
 * current `GITHUB_WEBHOOK_SECRET` first, followed by optional `GITHUB_WEBHOOK_SECRET_PREVIOUS` for zero-downtime rotation.
 */
export const readWebhookSecretsFromEnv = (): ReadonlyArray<string> => {
  const secrets: Array<string> = [];
  const seen = new Set<string>();
  for (const name of ["GITHUB_WEBHOOK_SECRET", "GITHUB_WEBHOOK_SECRET_PREVIOUS"]) {
    const maybeValue = Option.filter(
      Option.map(Option.fromUndefinedOr(process.env[name]), (value) => value.trim()),
      (value) => value.length > 0,
    );
    if (Option.isSome(maybeValue) && !seen.has(maybeValue.value)) {
      seen.add(maybeValue.value);
      secrets.push(maybeValue.value);
    }
  }
  return secrets;
};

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

/**
 * Verifies GitHub's `X-Hub-Signature-256` (`sha256=<hex>`) in constant time against every non-empty candidate secret
 * (supporting zero-downtime dual-secret rotation across `[GITHUB_WEBHOOK_SECRET, GITHUB_WEBHOOK_SECRET_PREVIOUS]`).
 */
export const verifyGitHubWebhookSignature = (input: {
  readonly webhookSecrets: ReadonlyArray<string>;
  readonly body: string;
  readonly signatureHeader: string;
}): Effect.Effect<boolean, GitHubFailure> =>
  Effect.gen(function* () {
    let matched = false;
    for (const rawSecret of input.webhookSecrets) {
      const secret = rawSecret.trim();
      if (secret.length === 0) continue;
      if (yield* verifyGitHubSignature({ secret, body: input.body, signatureHeader: input.signatureHeader })) {
        matched = true;
      }
    }
    return matched;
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

/** The branch a pushed ref names, or none for a ref that is no branch's, such as a tag. */
const branchOfRef = (ref: string): Option.Option<string> =>
  ref.startsWith("refs/heads/") && ref.length > "refs/heads/".length ? Option.some(ref.slice("refs/heads/".length)) : Option.none();

/** A commit id of zeros: what GitHub names before a branch is made, and after it is deleted. */
const isNoCommit = (sha: string): boolean => /^0+$/.test(sha);

const toPushResourceEvent = (input: {
  readonly eventId: string;
  readonly repository: string;
  readonly branch: string;
  readonly defaultBranch: string;
  readonly before: string;
  readonly after: string;
  readonly forced: boolean;
  readonly deleted: boolean;
  readonly occurredAt: number;
}) => {
  const payload: PushEventPayload = {
    repository: input.repository,
    branch: input.branch,
    defaultBranch: input.defaultBranch,
    before: input.before,
    after: input.after,
    forced: input.forced,
    deleted: input.deleted,
  };
  return {
    provider: "git-host",
    resourceType: "repository",
    instance: input.repository,
    eventType: "push",
    eventId: input.eventId,
    occurredAt: input.occurredAt,
    payload,
  } as const;
};

const WebhookPushBody = Schema.fromJsonString(
  Schema.Struct({
    ref: Schema.String,
    before: Schema.String,
    after: Schema.String,
    forced: Schema.Boolean,
    deleted: Schema.Boolean,
    repository: Schema.Struct({ full_name: Schema.String, default_branch: Schema.String }),
    head_commit: Schema.OptionFromOptionalKey(Schema.OptionFromNullOr(Schema.Struct({ timestamp: Schema.String }))),
  }),
);

/** A `push` delivery as a `git-host.repository` `push` event: one for a branch, none for a tag. */
const receivedPush = (body: string, deliveryId: string): SystemWebhookResult => {
  const maybeParsed = Schema.decodeUnknownOption(WebhookPushBody)(body);
  if (Option.isNone(maybeParsed)) return { status: "refused", reason: "Invalid GitHub push webhook payload." };
  const push = maybeParsed.value;
  const maybeBranch = branchOfRef(push.ref);
  if (Option.isNone(maybeBranch)) return { status: "ignored", reason: `GitHub push of ${push.ref} moves no branch` };
  return {
    status: "received",
    events: [
      toPushResourceEvent({
        eventId: deliveryId,
        repository: push.repository.full_name,
        branch: maybeBranch.value,
        defaultBranch: push.repository.default_branch,
        before: push.before,
        after: push.after,
        forced: push.forced,
        deleted: push.deleted,
        occurredAt: parseTimestampMs([Option.map(Option.flatten(push.head_commit), ({ timestamp }) => timestamp)]),
      }),
    ],
  };
};

/**
 * An `issue_comment` delivery, as far as it is read. `issue.pull_request` is there only when the issue is a pull request
 * (https://docs.github.com/en/webhooks/webhook-events-and-payloads#issue_comment); `comment.user` is null for a deleted account.
 */
const WebhookIssueCommentBody = Schema.fromJsonString(
  Schema.Struct({
    action: Schema.String,
    repository: Schema.Struct({ full_name: Schema.String }),
    issue: Schema.Struct({
      number: Schema.Int.check(Schema.isGreaterThan(0)),
      pull_request: Schema.OptionFromOptionalKey(Schema.Struct({ url: Schema.String })),
    }),
    comment: Schema.Struct({
      id: Schema.Int.check(Schema.isGreaterThan(0)),
      html_url: Schema.String,
      created_at: Schema.String,
      user: Schema.OptionFromNullOr(Schema.Struct({ login: Schema.String })),
    }),
  }),
);

/**
 * An `issue_comment` delivery as a `pull_request.comment.created` event: only for a comment just posted, only on a pull
 * request. An edit or a deletion, or a comment on a plain issue, emits nothing. The event's id names the comment, not the
 * delivery, so the same comment delivered twice is one event.
 */
const receivedIssueComment = (body: string): SystemWebhookResult => {
  const maybeEnvelope = Schema.decodeUnknownOption(ActionEnvelope)(body);
  if (Option.isNone(maybeEnvelope)) return { status: "refused", reason: "Invalid GitHub issue_comment webhook payload." };
  if (maybeEnvelope.value.action !== "created") {
    return { status: "ignored", reason: `Unhandled GitHub issue_comment action "${maybeEnvelope.value.action}"` };
  }
  const maybeParsed = Schema.decodeUnknownOption(WebhookIssueCommentBody)(body);
  if (Option.isNone(maybeParsed)) return { status: "refused", reason: "Invalid GitHub issue_comment webhook payload." };
  const { repository, issue, comment } = maybeParsed.value;
  if (Option.isNone(issue.pull_request)) return { status: "ignored", reason: "GitHub issue_comment on a plain issue, not a pull request" };
  const payload: PullRequestCommentEventPayload = {
    repository: repository.full_name,
    prNumber: issue.number,
    commentId: String(comment.id),
    author: Option.getOrElse(
      Option.map(comment.user, ({ login }) => login),
      () => "ghost",
    ),
    url: comment.html_url,
  };
  return {
    status: "received",
    events: [
      {
        provider: "git-host",
        resourceType: "repository",
        instance: repository.full_name,
        eventType: "pull_request.comment.created",
        eventId: `pull_request.comment.created:${comment.id}`,
        occurredAt: parseTimestampMs([Option.some(comment.created_at)]),
        payload,
      },
    ],
  };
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

interface AccountClassification {
  readonly kind: "custom-app" | "jive-app" | "oauth";
  readonly maybeInstallationId: Option.Option<number>;
}

const classifyAccountId = (accountId: string): AccountClassification => {
  if (accountId.startsWith(CUSTOM_APP_ACCOUNT_PREFIX)) {
    const parts = accountId.slice(CUSTOM_APP_ACCOUNT_PREFIX.length).split(":");
    const maybeInstallationPart = parts.length === 2 ? Arr.get(parts, 1) : Option.none<string>();
    const maybeInstallationId = Option.map(Option.filter(maybeInstallationPart, isNumericId), Number);
    return { kind: "custom-app", maybeInstallationId };
  }
  if (accountId.startsWith(APP_ACCOUNT_PREFIX)) {
    const rest = accountId.slice(APP_ACCOUNT_PREFIX.length);
    return { kind: "jive-app", maybeInstallationId: isNumericId(rest) ? Option.some(Number(rest)) : Option.none() };
  }
  return { kind: "oauth", maybeInstallationId: Option.none() };
};

interface InspectedWebhookConnection {
  readonly kind: "custom-app" | "jive-app" | "oauth";
  readonly maybeInstallationId: Option.Option<number>;
  readonly maybeWebhookSecret: Option.Option<string>;
}

const inspectWebhookRow = async (maybeKey: Option.Option<string>, row: SealedWebhookConnectionRow): Promise<InspectedWebhookConnection> => {
  const fromAccountId = classifyAccountId(row.accountId);
  if (Option.isNone(maybeKey)) {
    return {
      kind: fromAccountId.kind,
      maybeInstallationId: fromAccountId.maybeInstallationId,
      maybeWebhookSecret: Option.none(),
    };
  }
  const opened = await openCredential(maybeKey, { sealed: row.sealed, keyVersion: row.keyVersion }, JSON.stringify([row.organization, "github"]));
  if (typeof opened === "string") {
    return {
      kind: fromAccountId.kind,
      maybeInstallationId: fromAccountId.maybeInstallationId,
      maybeWebhookSecret: Option.none(),
    };
  }
  const maybeMeta = storedAppMetadataOf(opened.plaintext);
  if (Option.isNone(maybeMeta)) {
    return {
      kind: fromAccountId.kind,
      maybeInstallationId: fromAccountId.maybeInstallationId,
      maybeWebhookSecret: Option.none(),
    };
  }
  const meta = maybeMeta.value;
  const isCustom = fromAccountId.kind === "custom-app" || Option.contains(meta.maybeAppMode, "custom-app") || meta.hasPrivateKey;
  return {
    kind: isCustom ? "custom-app" : "jive-app",
    maybeInstallationId: Option.some(meta.installationId),
    maybeWebhookSecret: isCustom ? meta.maybeWebhookSecret : Option.none(),
  };
};

const jiveWebhookSecretsOf = (maybeCallerSecret: Option.Option<string>): ReadonlyArray<string> => {
  const candidates: Array<string> = [];
  const seen = new Set<string>();
  const add = (secret: string) => {
    const trimmed = secret.trim();
    if (trimmed.length > 0 && !seen.has(trimmed)) {
      seen.add(trimmed);
      candidates.push(trimmed);
    }
  };
  if (Option.isSome(maybeCallerSecret)) add(maybeCallerSecret.value);
  for (const envSecret of readWebhookSecretsFromEnv()) {
    add(envSecret);
  }
  return candidates;
};

/**
 * Resolves candidate webhook secrets under strict multi-tenant custody isolation:
 * - `custom-app` deliveries strictly verify against that connection's own sealed `webhookSecret` with ZERO fallback
 *   to Jive's `GITHUB_WEBHOOK_SECRET` / `GITHUB_WEBHOOK_SECRET_PREVIOUS`.
 * - `jive-app` (and legacy/OAuth) deliveries verify against Jive's configured webhook secrets
 *   (`[maybeSecret, GITHUB_WEBHOOK_SECRET, GITHUB_WEBHOOK_SECRET_PREVIOUS]`) for zero-downtime dual-secret rotation.
 */
const resolveCandidateWebhookSecrets = (input: SystemWebhookInput): Effect.Effect<ReadonlyArray<string>> =>
  Effect.promise(async () => {
    const maybeKey = maybeConnectionKeyFromEnv();
    const maybeInstallationId = Option.flatMap(Schema.decodeUnknownOption(InstallationEnvelope)(input.body), ({ installation }) =>
      Option.map(installation, ({ id }) => id),
    );

    let maybeRows = Option.none<ReadonlyArray<SealedWebhookConnectionRow>>();
    try {
      maybeRows = Option.some(await input.ctx.runQuery(sealedWebhookConnectionsRef, { organization: input.organization }));
    } catch {
      // Fall back cleanly if the internal lookup is unavailable in an isolated unit harness.
    }

    if (Option.isSome(maybeRows)) {
      const rows = maybeRows.value;

      if (Option.isSome(input.maybeConnectionId)) {
        const targetId = input.maybeConnectionId.value;
        const maybeRow = Arr.findFirst(rows, (row) => row.connection === targetId);
        if (Option.isNone(maybeRow)) {
          return [];
        }
        const inspected = await inspectWebhookRow(maybeKey, maybeRow.value);
        if (inspected.kind === "custom-app") {
          return Option.toArray(inspected.maybeWebhookSecret);
        }
        return jiveWebhookSecretsOf(input.maybeSecret);
      }

      const inspectedRows: Array<InspectedWebhookConnection> = [];
      for (const row of rows) {
        inspectedRows.push(await inspectWebhookRow(maybeKey, row));
      }

      const matchesInstallation = (entry: InspectedWebhookConnection): boolean =>
        Option.match(maybeInstallationId, {
          onNone: () => true,
          onSome: (wantedId) => Option.contains(entry.maybeInstallationId, wantedId),
        });

      const matchingCustomApps = inspectedRows.filter((entry) => entry.kind === "custom-app" && matchesInstallation(entry));
      const matchingJiveApps = inspectedRows.filter((entry) => entry.kind === "jive-app" && matchesInstallation(entry));

      if (matchingCustomApps.length > 0 && matchingJiveApps.length === 0) {
        const customSecrets: Array<string> = [];
        const seen = new Set<string>();
        for (const entry of matchingCustomApps) {
          if (Option.isSome(entry.maybeWebhookSecret) && !seen.has(entry.maybeWebhookSecret.value)) {
            seen.add(entry.maybeWebhookSecret.value);
            customSecrets.push(entry.maybeWebhookSecret.value);
          }
        }
        return customSecrets;
      }

      if (matchingJiveApps.length > 0 && matchingCustomApps.length === 0) {
        return jiveWebhookSecretsOf(input.maybeSecret);
      }

      if (matchingCustomApps.length > 0 && matchingJiveApps.length > 0) {
        const combined: Array<string> = [];
        const seen = new Set<string>();
        const add = (secret: string) => {
          if (!seen.has(secret)) {
            seen.add(secret);
            combined.push(secret);
          }
        };
        for (const entry of matchingCustomApps) {
          if (Option.isSome(entry.maybeWebhookSecret)) add(entry.maybeWebhookSecret.value);
        }
        for (const secret of jiveWebhookSecretsOf(input.maybeSecret)) {
          add(secret);
        }
        return combined;
      }
    }

    return jiveWebhookSecretsOf(input.maybeSecret);
  });

/**
 * Verifies an inbound GitHub webhook delivery via HMAC-SHA256 (`X-Hub-Signature-256`) and normalizes `pull_request`
 * `opened` and `synchronize`, `push`, and `issue_comment` `created` on a pull request into `git-host.repository`
 * `ResourceEvent`s. No event is emitted from a delivery whose signature doesn't verify.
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
    const valid = yield* verifyGitHubWebhookSignature({
      webhookSecrets: secrets,
      body: input.body,
      signatureHeader: maybeSignature.value,
    });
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
    if (maybeEvent.value === "issue_comment") return receivedIssueComment(input.body);
    if (maybeEvent.value !== "pull_request" && maybeEvent.value !== "push") {
      return { status: "ignored" as const, reason: `Unhandled GitHub event "${maybeEvent.value}"` };
    }

    const maybeDeliveryId = headerOf(input.headers, "x-github-delivery");
    if (Option.isNone(maybeDeliveryId)) {
      return { status: "refused" as const, reason: "Missing X-GitHub-Delivery header." };
    }
    if (maybeEvent.value === "push") return receivedPush(input.body, maybeDeliveryId.value);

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

/**
 * Where a poll is: `owner`, `etag` and `lastEventId` in GitHub's Events API, and `repositories`, where the poll of each
 * repository's reactions is (`reactions.ts`).
 */
const PollCursor = Schema.fromJsonString(
  Schema.Struct({
    owner: Schema.OptionFromOptionalKey(Schema.String),
    etag: Schema.OptionFromOptionalKey(Schema.String),
    lastEventId: Schema.OptionFromOptionalKey(Schema.String),
    repositories: Schema.OptionFromOptionalKey(ReactionPositions),
  }),
);
const encodeReactionPositions = Schema.encodeSync(ReactionPositions);

const encodePollCursor = (cursor: {
  readonly owner: Option.Option<string>;
  readonly etag: Option.Option<string>;
  readonly lastEventId: Option.Option<string>;
  readonly repositories: Option.Option<ReactionPositions>;
}): Option.Option<string> => {
  const fields = {
    ...Record.getSomes({ owner: cursor.owner, etag: cursor.etag, lastEventId: cursor.lastEventId }),
    ...Option.match(cursor.repositories, { onNone: () => ({}), onSome: (positions) => ({ repositories: encodeReactionPositions(positions) }) }),
  };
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

/**
 * Whether GitHub answers that a repository is gone for this connection: deleted, renamed (a redirect), or no longer its to
 * read (403). A 403 that names a rate limit is no such answer: it passes by itself.
 */
const isGone = (answer: GitHubAnswer): boolean => isMissing(answer) || (answer.status === 403 && !/rate limit/i.test(reasonOf(answer)));

/** What the Events API keeps of a push: only the ref and the commits before and after it. */
const PollPushPayload = Schema.Struct({ ref: Schema.String, head: Schema.String, before: Schema.String });
const RepositoryDefaultBranch = Schema.fromJsonString(Schema.Struct({ default_branch: Schema.String }));
const ComparedStatus = Schema.fromJsonString(Schema.Struct({ status: Schema.String }));

const isSeenEvent = (eventId: string, lastEventId: string): boolean => {
  if (eventId === lastEventId) return true;
  if (isNumericId(eventId) && isNumericId(lastEventId)) {
    return BigInt(eventId) <= BigInt(lastEventId);
  }
  return false;
};

/**
 * Polls GitHub's Events API using conditional `If-None-Match` ETags (0 rate-limit points on `304 Not Modified`)
 * and normalizes unseen `PullRequestEvent` (`opened` / `synchronize`) and branch `PushEvent` entries into `git-host.repository`
 * events.
 */
export function* pollEvents({
  token,
  reach,
  maybeCursor,
}: {
  readonly token: GitHubToken;
  readonly organization: string;
  readonly reach: ReadonlyArray<string>;
  readonly maybeCursor: Option.Option<string>;
}): Effect.fn.Return<SystemPollEventsResult, GitHubFailure, GitHubHttp> {
  const doing = "polling GitHub events";
  let maybeOwner = Option.none<string>();
  let maybeEtag = Option.none<string>();
  let maybeLastEventId = Option.none<string>();
  let maybeRepositories = Option.none<ReactionPositions>();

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
    // Until `events.poll` is given `instances`, the repositories whose reactions are read are the cursor's.
    maybeRepositories = maybeParsed.value.repositories;
  }

  if (Option.isSome(maybeOwner) && !isOrganizationName(maybeOwner.value)) {
    return { status: "refused" as const, reason: `"${maybeOwner.value}" isn't a valid GitHub organization or user login.` };
  }
  if (Option.isSome(maybeOwner) && !reachIncludes(reach, maybeOwner.value)) {
    return { status: "refused" as const, reason: `the connection doesn't reach "${maybeOwner.value}"` };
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

  /**
   * The poll's answer: the Events API's `events`, then the reactions on the connection's keyed comments in each repository
   * the cursor names. The repositories come from the cursor until `events.poll` is given them as `instances`: then they
   * are those, each at the position the cursor holds for it, null for one it holds none for. A poll that found nothing new
   * answers the cursor it was given.
   */
  const finish = function* (activity: {
    readonly events: Extract<SystemPollEventsResult, { readonly status: "polled" }>["events"];
    readonly maybeEtag: Option.Option<string>;
    readonly maybeLastEventId: Option.Option<string>;
    readonly unchanged: boolean;
  }): Effect.fn.Return<SystemPollEventsResult, GitHubFailure, GitHubHttp> {
    const maybeRead: Option.Option<PolledReactions> = Option.isSome(maybeRepositories)
      ? Option.some(yield* pollReactions({ token, reach, positions: maybeRepositories.value, now: Date.now() }))
      : Option.none();
    const reacted = Option.getOrElse(
      Option.map(maybeRead, ({ events }) => events),
      () => [],
    );
    // pollReactions answers a repository's own position where it found nothing new there.
    const samePositions = Option.match(Option.all({ read: maybeRead, given: maybeRepositories }), {
      onNone: () => true,
      onSome: ({ read, given }) => Object.entries(given).every(([name, at]) => Option.exists(Record.get(read.positions, name), (next) => next === at)),
    });
    if (activity.unchanged && reacted.length === 0 && samePositions) return { status: "polled" as const, events: [], maybeNextCursor: maybeCursor };
    return {
      status: "polled" as const,
      events: [...activity.events, ...reacted],
      maybeNextCursor: encodePollCursor({
        owner: maybeOwner,
        etag: activity.maybeEtag,
        lastEventId: activity.maybeLastEventId,
        repositories: Option.map(maybeRead, ({ positions }) => positions),
      }),
    };
  };

  if (answer.status === 304) return yield* finish({ events: [], maybeEtag, maybeLastEventId, unchanged: true });
  if (!succeeded(answer)) return yield* unexpected({ answer, doing });

  const rawEvents = yield* decoded({ schema: RawGitHubEvents, answer, doing });
  const unseen: Array<typeof RawGitHubEvent.Type> = [];
  for (const event of rawEvents) {
    if (Option.isSome(maybeLastEventId) && isSeenEvent(event.id, maybeLastEventId.value)) break;
    unseen.push(event);
  }

  // The Events API keeps no default branch and no "forced" of a push, so a poll reads each repository's default branch
  // once, and compares a push's two commits: a push is forced when its new commit doesn't contain the old one, or when
  // GitHub can't compare them any more because the old commit is gone. A push to a repository that no longer answers
  // (deleted, renamed, or no longer this account's to read) is left out, so it never holds back the events after it. A
  // failure that may pass by itself (a rate limit, a 5xx) fails the poll, whose cursor then stays, so nothing is lost.
  const defaultBranches = new Map<string, Option.Option<string>>();
  const ownerAndName = (fullName: string): ReadonlyArray<string> => fullName.split("/");
  const defaultBranchOf = function* (fullName: string) {
    const maybeKnown = Option.fromUndefinedOr(defaultBranches.get(fullName));
    if (Option.isSome(maybeKnown)) return maybeKnown.value;
    const read = yield* http.read({ token, path: ["repos", ...ownerAndName(fullName)], query: {} });
    if (isGone(read)) {
      defaultBranches.set(fullName, Option.none());
      return Option.none<string>();
    }
    if (!succeeded(read)) return yield* unexpected({ answer: read, doing: "reading a pushed repository's default branch" });
    const { default_branch } = yield* decoded({ schema: RepositoryDefaultBranch, answer: read, doing: "reading a pushed repository's default branch" });
    defaultBranches.set(fullName, Option.some(default_branch));
    return Option.some(default_branch);
  };
  /** Whether the push was forced; none when GitHub no longer lets this account compare in the repository. */
  const isForced = function* (fullName: string, before: string, after: string) {
    const compared = yield* http.read({ token, path: ["repos", ...ownerAndName(fullName), "compare", `${before}...${after}`], query: {} });
    // The repository answered just before, so a compare GitHub can't find means the old commit is gone: history was rewritten.
    if (compared.status === 404) return Option.some(true);
    if (isGone(compared)) return Option.none<boolean>();
    if (!succeeded(compared)) return yield* unexpected({ answer: compared, doing: "comparing a push's commits" });
    const { status } = yield* decoded({ schema: ComparedStatus, answer: compared, doing: "comparing a push's commits" });
    return Option.some(status !== "ahead" && status !== "identical");
  };

  // Emit in chronological order (oldest unseen first) so `opened` precedes `synchronize`.
  const normalized = [];
  for (const event of unseen.reverse()) {
    if (event.type === "PushEvent" && Option.isSome(event.repo) && Option.isSome(event.payload)) {
      const maybePush = Schema.decodeUnknownOption(PollPushPayload)(event.payload.value);
      const maybeBranch = Option.flatMap(maybePush, ({ ref }) => branchOfRef(ref));
      if (Option.isNone(maybePush) || Option.isNone(maybeBranch)) continue;
      const push = maybePush.value;
      const fullName = event.repo.value.name;
      if (!Option.exists(parseRepositoryId(fullName), ({ owner }) => reachIncludes(reach, owner))) continue;
      const deleted = isNoCommit(push.head);
      const maybeDefaultBranch = yield* defaultBranchOf(fullName);
      const maybeForced = Option.isNone(maybeDefaultBranch)
        ? Option.none<boolean>()
        : deleted || isNoCommit(push.before)
          ? Option.some(false)
          : yield* isForced(fullName, push.before, push.head);
      if (Option.isNone(maybeDefaultBranch) || Option.isNone(maybeForced)) {
        yield* Effect.logWarning(
          `leaving out GitHub event ${event.id}, a push to ${fullName}: GitHub no longer answers for that repository to this connection`,
        );
        continue;
      }
      const forced = maybeForced.value;
      normalized.push(
        toPushResourceEvent({
          eventId: `gh-event:${event.id}`,
          repository: fullName,
          branch: maybeBranch.value,
          defaultBranch: maybeDefaultBranch.value,
          before: push.before,
          after: push.head,
          forced,
          deleted,
          occurredAt: parseTimestampMs([Option.flatten(event.created_at)]),
        }),
      );
      continue;
    }
    if (event.type !== "PullRequestEvent" || Option.isNone(event.repo) || Option.isNone(event.payload)) continue;
    const maybePrPayload = Schema.decodeUnknownOption(PollPullRequestPayload)(event.payload.value);
    if (Option.isNone(maybePrPayload)) continue;
    const { action, pull_request: pr } = maybePrPayload.value;
    const fullName = event.repo.value.name;
    if (!Option.exists(parseRepositoryId(fullName), ({ owner }) => reachIncludes(reach, owner))) continue;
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

  return yield* finish({ events: normalized, maybeEtag: maybeNextEtag, maybeLastEventId: maybeNextLastEventId, unchanged: false });
}
