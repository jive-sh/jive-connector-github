import { makeFunctionReference } from "convex/server";
import type { Infer } from "convex/values";
import { Effect, Option, Result, Schema, pipe } from "effect";
import type { SystemCall, SystemJobCredential } from "jive-abstract-connector";
import type { grant, job } from "jive-abstract-resource-provider";
import { decoded, isMissing, succeeded, unexpected } from "./answers";
import { gitHubFailure, type GitHubFailure } from "./failure";
import { GitHubHttp, type GitHubToken } from "./http/interface";
import { isNumericId, parseRepositoryId, repositoryId, type RepositoryName } from "./names";
import { PUBLISHING_BRANCH } from "./pages/publishing";
import { generateEd25519KeyPair } from "./sshKey";

/**
 * Ephemeral single-repository SSH deploy keys for publishing a GitHub Pages site directly to `gh-pages`.
 * Keys are registered on one verified repository with a 10-minute TTL, tracked without secrets in Convex,
 * scheduled for automatic revocation at expiry, and opportunistically reaped on subsequent issuances.
 */

export const DEPLOY_KEY_TTL_MS = 10 * 60 * 1000;
export const DEPLOY_KEY_TITLE_PREFIX = "jive-pages-deploy:";

export const PAGES_DEPLOY_VARIABLES = {
  key: "GITHUB_PAGES_DEPLOY_KEY",
  repository: "GITHUB_PAGES_REPOSITORY",
  branch: "GITHUB_PAGES_BRANCH",
} as const;

export const NO_NARROWER_CREDENTIAL =
  "GitHub makes no narrower credential for this grant; static-site-host.site publish issues a single-repository deploy key, and repositories fetch source by repositories.archiveLink";

export const deployKeyTitle = (expiresAt: number): string => `${DEPLOY_KEY_TITLE_PREFIX}${new Date(expiresAt).toISOString()}`;

export interface TrackedDeployKey {
  readonly id: string;
  readonly repositoryImmutableId: string;
  readonly ownerImmutableId: string;
  readonly keyId: number;
  readonly expiresAt: number;
}

type RecordDeployKeyArgs = {
  readonly connectionId: string;
  readonly organization: string;
  readonly repository: string;
  readonly repositoryImmutableId: string;
  readonly ownerImmutableId: string;
  readonly keyId: number;
  readonly title: string;
  readonly expiresAt: number;
};

const deployKeysStore = {
  record: makeFunctionReference<"mutation", RecordDeployKeyArgs, string>("deployKeys:record"),
  expiredForRepository: makeFunctionReference<
    "query",
    { readonly connectionId: string; readonly repository: string; readonly now: number },
    ReadonlyArray<TrackedDeployKey>
  >("deployKeys:expiredForRepository"),
  remove: makeFunctionReference<"mutation", { readonly id: string }, void>("deployKeys:remove"),
};

const RepositoryIdentity = Schema.fromJsonString(
  Schema.Struct({
    id: Schema.Number,
    full_name: Schema.String,
    owner: Schema.Struct({ id: Schema.Number, login: Schema.String }),
    archived: Schema.Boolean,
  }),
);

const CreatedDeployKey = Schema.fromJsonString(
  Schema.Struct({
    id: Schema.Number,
    read_only: Schema.Boolean,
  }),
);

type IssueInput = SystemCall<GitHubToken> & {
  readonly grant: Infer<typeof grant>;
  readonly job: Infer<typeof job>;
};

/** Removes one deploy key from GitHub. HTTP 404 is treated as already revoked. */
function* deleteDeployKey(input: {
  readonly token: GitHubToken;
  readonly repository: RepositoryName;
  readonly keyId: number;
}): Effect.fn.Return<void, GitHubFailure, GitHubHttp> {
  const http = yield* GitHubHttp;
  const answer = yield* http.remove({
    token: input.token,
    path: ["repos", input.repository.owner, input.repository.name, "keys", String(input.keyId)],
  });
  if (answer.status === 204 || answer.status === 404) return;
  return yield* unexpected({ answer, doing: "revoking the GitHub Pages deploy key" });
}

/** Opportunistically revokes expired deploy keys tracked for this connection and repository. */
function* reapExpiredKeys(input: {
  readonly token: GitHubToken;
  readonly ctx: SystemCall<GitHubToken>["ctx"];
  readonly connectionId: string;
  readonly repository: RepositoryName;
  readonly canonical: string;
  readonly repositoryImmutableId: string;
  readonly ownerImmutableId: string;
  readonly now: number;
}): Effect.fn.Return<void, GitHubFailure, GitHubHttp> {
  const expiredResult = yield* Effect.result(
    Effect.tryPromise({
      try: () =>
        input.ctx.runQuery(deployKeysStore.expiredForRepository, {
          connectionId: input.connectionId,
          repository: input.canonical,
          now: input.now,
        }),
      catch: () => gitHubFailure("could not read expired deploy keys"),
    }),
  );
  if (Result.isFailure(expiredResult)) return;
  for (const row of expiredResult.success) {
    const sameRepository = row.repositoryImmutableId === input.repositoryImmutableId && row.ownerImmutableId === input.ownerImmutableId;
    if (sameRepository) {
      const revoked = yield* Effect.result(Effect.gen(() => deleteDeployKey({ token: input.token, repository: input.repository, keyId: row.keyId })));
      if (Result.isFailure(revoked)) {
        if (revoked.failure.signInExpired) return yield* revoked.failure;
        continue;
      }
    }
    yield* Effect.ignore(
      Effect.tryPromise({
        try: () => input.ctx.runMutation(deployKeysStore.remove, { id: row.id }),
        catch: () => gitHubFailure("could not remove revoked deploy key record"),
      }),
    );
  }
}

/** Issues a short-lived single-repository SSH deploy key for `static-site-host.site` `"publish"`. */
export function* issuePagesDeployKey(input: IssueInput): Effect.fn.Return<SystemJobCredential, GitHubFailure, GitHubHttp> {
  const { token, ctx, connection, caller, maybeImmutableIds, grant: asked, job: askedJob } = input;
  if (asked.resourceType !== "site" || asked.permission !== "publish") {
    return { status: "refused" as const, reason: NO_NARROWER_CREDENTIAL };
  }
  const maybeRepository = parseRepositoryId(asked.instance);
  if (Option.isNone(maybeRepository)) {
    return yield* gitHubFailure(`"${asked.instance.slice(0, 200)}" isn't a repository's owner/name`);
  }
  const repository = maybeRepository.value;
  const canonical = repositoryId(repository);

  // Enforce pinned repository identity before contacting GitHub.
  if (Option.isSome(maybeImmutableIds)) {
    const pinned = maybeImmutableIds.value;
    if (pinned.length === 0 || !pinned.every(isNumericId)) {
      return yield* gitHubFailure("Issuing a site publish credential requires a valid numeric repository pin");
    }
    if (!isNumericId(askedJob.repository.id) || !pinned.includes(askedJob.repository.id)) {
      return yield* gitHubFailure("The deploy job's repository ID does not match the pinned site grant");
    }
  }

  const http = yield* GitHubHttp;
  const found = yield* http.read({ token, path: ["repos", repository.owner, repository.name], query: {} });
  if (isMissing(found)) return yield* gitHubFailure(`GitHub repository "${canonical}" was not found`);
  if (!succeeded(found)) return yield* unexpected({ answer: found, doing: "reading the site's repository" });
  const entry = yield* decoded({ schema: RepositoryIdentity, answer: found, doing: "reading the site's repository" });
  if (entry.full_name.toLowerCase() !== canonical) {
    return yield* gitHubFailure(`GitHub answered "${entry.full_name}" instead of "${canonical}"`);
  }
  if (entry.archived) {
    return yield* gitHubFailure(`GitHub repository "${canonical}" is archived and cannot be published to`);
  }
  const repositoryImmutableId = String(entry.id);
  const ownerImmutableId = String(entry.owner.id);
  if (Option.isSome(maybeImmutableIds) && !maybeImmutableIds.value.includes(repositoryImmutableId)) {
    return yield* gitHubFailure("GitHub's repository ID does not match the pinned site grant");
  }

  const now = Date.now();
  yield* reapExpiredKeys({
    token,
    ctx,
    connectionId: connection,
    repository,
    canonical,
    repositoryImmutableId,
    ownerImmutableId,
    now,
  });

  const issuedAt = Date.now();
  const expiresAt = issuedAt + DEPLOY_KEY_TTL_MS;
  const title = deployKeyTitle(expiresAt);
  const { publicKey, privateKey } = yield* generateEd25519KeyPair(title);

  const createdAnswer = yield* http.write({
    token,
    method: "POST",
    path: ["repos", repository.owner, repository.name, "keys"],
    body: { title, key: publicKey, read_only: false },
  });
  if (createdAnswer.status !== 201) return yield* unexpected({ answer: createdAnswer, doing: "creating the GitHub Pages deploy key" });
  const created = yield* decoded({ schema: CreatedDeployKey, answer: createdAnswer, doing: "creating the GitHub Pages deploy key" });
  if (!Number.isSafeInteger(created.id) || created.id < 1 || created.read_only) {
    return yield* gitHubFailure("GitHub returned an invalid writable deploy key");
  }

  yield* pipe(
    Effect.tryPromise({
      try: () =>
        ctx.runMutation(deployKeysStore.record, {
          connectionId: connection,
          organization: caller.organization,
          repository: canonical,
          repositoryImmutableId,
          ownerImmutableId,
          keyId: created.id,
          title,
          expiresAt,
        }),
      catch: () => gitHubFailure("Could not record the GitHub Pages deploy key for automatic revocation"),
    }),
    // Never leave an untracked writable deploy key on GitHub if recording fails.
    Effect.tapError(() => Effect.ignore(Effect.gen(() => deleteDeployKey({ token, repository, keyId: created.id })))),
  );

  return {
    status: "issued" as const,
    variables: {
      [PAGES_DEPLOY_VARIABLES.key]: privateKey,
      [PAGES_DEPLOY_VARIABLES.repository]: canonical,
      [PAGES_DEPLOY_VARIABLES.branch]: PUBLISHING_BRANCH,
    },
    maybeExpiresAt: Option.some(expiresAt),
  };
}

/**
 * Revokes one tracked deploy key after verifying the repository identity still matches.
 * Treats HTTP 404 or a missing/replaced repository as already revoked so the tracking row can be removed,
 * and fails on transient errors so the tracking row is kept for retry.
 */
export function* revokeTrackedDeployKey(input: {
  readonly token: GitHubToken;
  readonly repository: string;
  readonly repositoryImmutableId: string;
  readonly ownerImmutableId: string;
  readonly keyId: number;
}): Effect.fn.Return<void, GitHubFailure, GitHubHttp> {
  const maybeRepository = parseRepositoryId(input.repository);
  if (Option.isNone(maybeRepository)) return;
  const repository = maybeRepository.value;
  const canonical = repositoryId(repository);
  const http = yield* GitHubHttp;
  const found = yield* http.read({ token: input.token, path: ["repos", repository.owner, repository.name], query: {} });
  if (isMissing(found)) return;
  if (!succeeded(found)) return yield* unexpected({ answer: found, doing: "verifying the repository before revoking its deploy key" });
  const entry = yield* decoded({ schema: RepositoryIdentity, answer: found, doing: "verifying the repository before revoking its deploy key" });
  if (entry.full_name.toLowerCase() !== canonical || String(entry.id) !== input.repositoryImmutableId || String(entry.owner.id) !== input.ownerImmutableId) {
    return;
  }
  yield* deleteDeployKey({ token: input.token, repository, keyId: input.keyId });
}
