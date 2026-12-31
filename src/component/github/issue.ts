import { Option, Schema, type Effect } from "effect";
import type { SystemJobCredential } from "jive-abstract-connector";
import { decoded, isMissing, succeeded, unexpected } from "./answers";
import { signGitHubAppJwt, type GitHubAppConfig } from "./appAuth";
import { gitHubFailure, type GitHubFailure } from "./failure";
import { GitHubHttp, isGitHubAppToken, type GitHubAppInstallationToken, type GitHubToken } from "./http/interface";
import { isNumericId, isOrganizationName, parseRepositoryId, repositoryId, type RepositoryName } from "./names";
import { createInstallationAccessToken, secretsOf } from "./signIn";

export const PIN_UNSUPPORTED = "This GitHub connector cannot perform resource operations using an immutable ID grant";

/** Personal-account OAuth sign-ins cannot mint narrower job credentials: jobs act through the connector's own functions. */
export const NO_NARROWER_CREDENTIAL =
  "GitHub makes no narrower credential from this sign-in; a deploy job publishes a site through sites.publish and fetches source by repositories.archiveLink";

const APP_NOT_CONFIGURED_FOR_ISSUE = "GITHUB_APP_PRIVATE_KEY is not configured for this GitHub connector.";

/** Narrowed permissions for org-scoped `organization:administer` jobs: never `administration`, `members`, `pages`, or `actions`. */
const ORGANIZATION_ADMINISTER_PERMISSIONS: Readonly<Record<string, string>> = {
  contents: "write",
  pull_requests: "write",
  issues: "write",
  metadata: "read",
};

/** Narrowed permissions for single-repo `repository:read` jobs. */
const REPOSITORY_READ_PERMISSIONS: Readonly<Record<string, string>> = {
  contents: "read",
  metadata: "read",
  checks: "read",
};

/** Narrowed permissions for single-repo `repository:write-source` jobs. */
const REPOSITORY_WRITE_SOURCE_PERMISSIONS: Readonly<Record<string, string>> = {
  contents: "write",
  pull_requests: "write",
  issues: "write",
  metadata: "read",
};

const PinnedRepositoryIdentity = Schema.fromJsonString(
  Schema.Struct({
    id: Schema.Int.check(Schema.isGreaterThan(0)),
    full_name: Schema.String,
  }),
);

export interface IssueCall {
  readonly token: GitHubToken;
  readonly maybeImmutableIds: Option.Option<ReadonlyArray<string>>;
  readonly grant: {
    readonly resourceType: string;
    readonly instance: string;
    readonly permission: string;
  };
}

type Refused = { readonly status: "refused"; readonly reason: string };

const refused = (reason: string): Refused => ({ status: "refused", reason });

/**
 * Verifies that `GET /repos/{owner}/{name}` resolves directly (no redirect) to a repository whose numeric GitHub ID
 * matches one of `pinned`, before minting a scoped installation token for it.
 */
function* verifyPinnedRepository({
  token,
  repository,
  pinned,
}: {
  readonly token: GitHubAppInstallationToken;
  readonly repository: RepositoryName;
  readonly pinned: ReadonlyArray<string>;
}): Effect.fn.Return<Option.Option<Refused>, GitHubFailure, GitHubHttp> {
  if (pinned.length === 0 || !pinned.every(isNumericId)) {
    return Option.some(refused("This GitHub connector cannot issue a credential for an invalid immutable ID grant."));
  }
  const http = yield* GitHubHttp;
  const answer = yield* http.read({ token, path: ["repos", repository.owner, repository.name], query: {} });
  if (isMissing(answer)) {
    return Option.some(refused(`GitHub repository "${repository.owner}/${repository.name}" was not found.`));
  }
  if (!succeeded(answer)) return yield* unexpected({ answer, doing: "verifying the pinned repository" });
  const found = yield* decoded({ schema: PinnedRepositoryIdentity, answer, doing: "verifying the pinned repository" });
  if (found.full_name.toLowerCase() !== repositoryId(repository) || !pinned.includes(String(found.id))) {
    return Option.some(refused(`GitHub repository "${repository.owner}/${repository.name}" no longer matches the pinned immutable ID grant.`));
  }
  return Option.none();
}

/**
 * Issues a fresh, narrowed 1-hour GitHub App installation access token strictly for `jive-app` connections matching
 * an allowed `(resourceType, permission)` grant. Personal-account OAuth connections are always refused, and the
 * connection's own stored token is never returned.
 */
export function* issueCredential({
  token,
  maybeImmutableIds,
  grant,
  maybeAppConfig,
}: IssueCall & {
  readonly maybeAppConfig: Option.Option<GitHubAppConfig>;
}): Effect.fn.Return<SystemJobCredential, GitHubFailure, GitHubHttp> {
  if (!isGitHubAppToken(token)) {
    return refused(NO_NARROWER_CREDENTIAL);
  }
  const maybeSigningKey = Option.orElse(token.maybePrivateKeyPem, () => Option.map(maybeAppConfig, ({ privateKey }) => privateKey));
  if (Option.isNone(maybeSigningKey)) {
    return { status: "unavailable", reason: APP_NOT_CONFIGURED_FOR_ISSUE };
  }

  let permissions: Readonly<Record<string, string>>;
  let maybeRepositories: Option.Option<ReadonlyArray<string>>;

  if (grant.resourceType === "organization" && grant.permission === "administer") {
    if (Option.isSome(maybeImmutableIds)) return refused(PIN_UNSUPPORTED);
    if (!isOrganizationName(grant.instance)) {
      return refused(`"${grant.instance}" isn't a GitHub organization name.`);
    }
    if (grant.instance.toLowerCase() !== token.owner.toLowerCase()) {
      return refused(`This GitHub App installation belongs to "${token.owner}", not "${grant.instance}".`);
    }
    permissions = ORGANIZATION_ADMINISTER_PERMISSIONS;
    maybeRepositories = Option.none();
  } else if (grant.resourceType === "repository" && (grant.permission === "read" || grant.permission === "write-source")) {
    const maybeRepository = parseRepositoryId(grant.instance);
    if (Option.isNone(maybeRepository)) {
      return refused(`"${grant.instance}" isn't a GitHub repository's owner/name.`);
    }
    const repository = maybeRepository.value;
    if (repository.owner.toLowerCase() !== token.owner.toLowerCase()) {
      return refused(`This GitHub App installation belongs to "${token.owner}", not "${repository.owner}".`);
    }
    if (Option.isSome(maybeImmutableIds)) {
      const maybePinRefusal = yield* verifyPinnedRepository({ token, repository, pinned: maybeImmutableIds.value });
      if (Option.isSome(maybePinRefusal)) return maybePinRefusal.value;
    }
    permissions = grant.permission === "read" ? REPOSITORY_READ_PERMISSIONS : REPOSITORY_WRITE_SOURCE_PERMISSIONS;
    maybeRepositories = Option.some([repository.name]);
  } else {
    return refused(`GitHub does not issue job credentials for "${grant.permission}" on "${grant.resourceType}".`);
  }

  const appId = token.appId.trim().length > 0 ? token.appId.trim() : Option.match(maybeAppConfig, { onNone: () => "", onSome: (config) => config.appId });
  const appJwt = yield* signGitHubAppJwt({ appId, privateKey: maybeSigningKey.value, nowMs: Date.now() });
  const minted = yield* createInstallationAccessToken({
    installationId: token.installationId,
    appJwt,
    maybePermissions: Option.some(permissions),
    maybeRepositories,
    doing: "issuing a scoped GitHub installation token",
  });
  if (minted.token === token.accessToken || secretsOf(token).includes(minted.token)) {
    return yield* gitHubFailure("GitHub returned the connection's own token instead of a fresh scoped token.");
  }
  return {
    status: "issued",
    variables: { GITHUB_TOKEN: minted.token },
    maybeExpiresAt: Option.some(minted.expiresAtMs),
  };
}
