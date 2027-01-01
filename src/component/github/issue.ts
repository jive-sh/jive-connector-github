import { Option, type Effect } from "effect";
import { reachIncludes, type SystemIssueGrant, type SystemJobCredential } from "jive-abstract-connector";
import { signGitHubAppJwt, type GitHubAppConfig } from "./appAuth";
import { gitHubFailure, type GitHubFailure } from "./failure";
import { isGitHubAppToken, type GitHubHttp, type GitHubToken } from "./http/interface";
import { isOrganizationName, parseRepositoryId } from "./names";
import { createInstallationAccessToken, secretsOf } from "./signIn";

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

export interface IssueCall {
  readonly token: GitHubToken;
  readonly reach: ReadonlyArray<string>;
  readonly grant: SystemIssueGrant;
}

type Refused = { readonly status: "refused"; readonly reason: string };

const refused = (reason: string): Refused => ({ status: "refused", reason });

/**
 * Issues a fresh, narrowed 1-hour GitHub App installation access token strictly for `jive-app` / `custom-app`
 * connections matching an allowed `(resourceType, permission)` grant within connection reach. Personal-account OAuth
 * connections are always refused, and the connection's own stored token is never returned.
 */
export function* issueCredential({
  token,
  reach,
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
    if (!isOrganizationName(grant.instance)) {
      return refused(`"${grant.instance}" isn't a GitHub organization name.`);
    }
    if (!reachIncludes(reach, grant.instance)) {
      return refused(`the connection doesn't reach "${grant.instance}"`);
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
    if (!reachIncludes(reach, repository.owner)) {
      return refused(`the connection doesn't reach "${repository.owner}"`);
    }
    if (repository.owner.toLowerCase() !== token.owner.toLowerCase()) {
      return refused(`This GitHub App installation belongs to "${token.owner}", not "${repository.owner}".`);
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
