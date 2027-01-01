import { Array as Arr, Option, Record } from "effect";
import type { ResourceTypeRef } from "jive-abstract-connector";
import { gitHost } from "jive-resource-provider-git-host";
import { staticSiteHost } from "jive-resource-provider-static-site-host";
import { GITHUB_APP_OPTION_ID, GITHUB_CUSTOM_APP_OPTION_ID } from "../../identity";
import { EXPIRING_TOKEN_SCOPE } from "../../oauth-app";
import { GITHUB_APP_BOT_LOGIN, GITHUB_APP_DEFAULT_ID, GITHUB_APP_SLUG } from "./appAuth";

/**
 * Which GitHub OAuth scopes a sign-in asks for, from the resource types a person checked, and what the credential can
 * then do, in words for that person. Scopes are GitHub's classic OAuth app scopes
 * (https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/scopes-for-oauth-apps#available-scopes).
 */

export type Scope = "repo" | "read:org";

/** In the order a request names them, so one set of resource types always asks for the same text. */
const SCOPE_ORDER: ReadonlyArray<Scope> = ["repo", "read:org"];

export type RequestedResource = ResourceTypeRef;

/**
 * The narrowest scopes under which every function of the type works:
 * - organization: listing the account's organizations needs `read:org`; reading one needs no scope.
 * - repository: creating a private repository, its rulesets, a private archive, its check runs, a commit and a workflow
 *   dispatch need `repo`, and `public_repo` would refuse every private one.
 * - pullRequest: opening, reading and closing a private repository's pull requests needs `repo`, as for repositories.
 * - site: GitHub Pages and the Git Data calls that publish need `repo`.
 */
const SCOPES_OF_TYPE: ReadonlyArray<{ readonly provider: string; readonly resourceType: string; readonly scopes: ReadonlyArray<Scope> }> = [
  { provider: gitHost.kind, resourceType: "organization", scopes: ["read:org"] },
  { provider: gitHost.kind, resourceType: "repository", scopes: ["repo"] },
  { provider: gitHost.kind, resourceType: "pullRequest", scopes: ["repo"] },
  { provider: staticSiteHost.kind, resourceType: "site", scopes: ["repo"] },
];

/** What each scope lets the credential do, as GitHub's scope page describes it. */
const CAN_DO: Readonly<Record<Scope, string>> = {
  repo: "use your GitHub account’s permissions to read and change the code, settings and GitHub Pages sites of repositories, public or private, create repositories in your organizations, and manage projects, invitations, team memberships and webhooks",
  "read:org": "see which organizations and teams your GitHub account belongs to and read organization projects",
};

/** Every resource type this connector offers. */
export const EVERY_RESOURCE_TYPE: ReadonlyArray<RequestedResource> = SCOPES_OF_TYPE.map(({ provider, resourceType }) => ({ provider, resourceType }));

/**
 * What a sign-in made before resources could be checked serves: the types offered then. Pull requests came later, so
 * such a connection serves them only once someone signs in again with them checked.
 */
export const LEGACY_RESOURCE_TYPES: ReadonlyArray<RequestedResource> = [
  { provider: gitHost.kind, resourceType: "organization" },
  { provider: gitHost.kind, resourceType: "repository" },
  { provider: staticSiteHost.kind, resourceType: "site" },
];

const ordered = (scopes: ReadonlySet<Scope>): ReadonlyArray<Scope> => SCOPE_ORDER.filter((scope) => scopes.has(scope));

export type CredentialRequest =
  { readonly status: "requested"; readonly scopes: ReadonlyArray<Scope>; readonly warning: string } | { readonly status: "refused"; readonly reason: string };

/** The scopes a sign-in asks GitHub for so that the credential covers `requested`, and nothing more. */
export const credentialFor = ({ requested }: { readonly requested: ReadonlyArray<RequestedResource> }): CredentialRequest => {
  if (requested.length === 0) return { status: "refused", reason: "no resource is checked" };
  const scopes = new Set<Scope>();
  for (const { provider, resourceType } of requested) {
    const maybeKnown = Arr.findFirst(SCOPES_OF_TYPE, (entry) => entry.provider === provider && entry.resourceType === resourceType);
    if (Option.isNone(maybeKnown)) return { status: "refused", reason: `GitHub offers no ${provider} resource type "${resourceType}"` };
    for (const scope of maybeKnown.value.scopes) scopes.add(scope);
  }
  const asked = ordered(scopes);
  const abilities = asked.map((scope) => CAN_DO[scope]);
  return {
    status: "requested",
    scopes: asked,
    warning: `This sign-in lets Jive ${abilities.join(", and ")}. It can't delete a repository. GitHub's page names the app "GitHub CLI". You can disconnect it here or revoke it at https://github.com/settings/applications.`,
  };
};

/** The resource types a credential with exactly these scopes covers: what a sign-in, or an imported one, may enable. */
export const resourceTypesCoveredBy = (scopes: ReadonlyArray<string>): ReadonlyArray<RequestedResource> =>
  SCOPES_OF_TYPE.filter((entry) => entry.scopes.every((scope) => scopes.includes(scope))).map(({ provider, resourceType }) => ({ provider, resourceType }));

/** Whether GitHub's granted scopes are exactly the asked ones; GitHub lists them comma-separated. */
export const sameScopes = ({ granted, asked }: { readonly granted: ReadonlyArray<string>; readonly asked: ReadonlyArray<string> }): boolean => {
  const given = new Set(granted);
  return given.size === asked.length && asked.every((scope) => given.has(scope));
};

/** The scopes the sign-in asks GitHub for, with the one that makes the token expire and refresh. */
export const scopeParameter = (scopes: ReadonlyArray<string>): string => [...scopes, EXPIRING_TOKEN_SCOPE].join(" ");

/**
 * Fine-grained GitHub App installation permissions required for each resource type when connecting via the shared
 * Jive GitHub App (`jive-app`) or an organization's own custom GitHub App (`custom-app`).
 */
export type GitHubAppPermissionLevel = "read" | "write" | "admin";

export type GitHubAppPermissionName = "actions" | "administration" | "checks" | "contents" | "issues" | "members" | "metadata" | "pages" | "pull_requests";

const PERMISSION_LEVEL_RANK: Readonly<Record<string, number>> = {
  read: 1,
  write: 2,
  admin: 3,
};

const APP_PERMISSION_ORDER: ReadonlyArray<GitHubAppPermissionName> = [
  "actions",
  "administration",
  "checks",
  "contents",
  "issues",
  "members",
  "metadata",
  "pages",
  "pull_requests",
];

interface RequiredAppPermission {
  readonly name: GitHubAppPermissionName;
  readonly level: GitHubAppPermissionLevel;
}

const APP_PERMISSIONS_OF_TYPE: ReadonlyArray<{
  readonly provider: string;
  readonly resourceType: string;
  readonly permissions: ReadonlyArray<RequiredAppPermission>;
}> = [
  { provider: gitHost.kind, resourceType: "organization", permissions: [{ name: "members", level: "read" }] },
  {
    provider: gitHost.kind,
    resourceType: "repository",
    permissions: [
      { name: "metadata", level: "read" },
      { name: "administration", level: "write" },
      { name: "contents", level: "write" },
      { name: "checks", level: "read" },
      { name: "actions", level: "write" },
      // A pull request's conversation: reading a pull request needs Pull requests; reacting to a comment, and reading its
      // reactions, needs Issues, which also reads, posts, edits and deletes the comments
      // (https://docs.github.com/en/rest/authentication/permissions-required-for-github-apps).
      { name: "pull_requests", level: "read" },
      { name: "issues", level: "write" },
    ],
  },
  {
    provider: gitHost.kind,
    resourceType: "pullRequest",
    permissions: [
      { name: "metadata", level: "read" },
      { name: "pull_requests", level: "write" },
      { name: "issues", level: "write" },
      { name: "contents", level: "write" },
    ],
  },
  {
    provider: staticSiteHost.kind,
    resourceType: "site",
    permissions: [
      { name: "metadata", level: "read" },
      { name: "pages", level: "write" },
      { name: "contents", level: "write" },
    ],
  },
];

const APP_PERMISSION_SUMMARY: Readonly<Record<GitHubAppPermissionName, string>> = {
  actions: "dispatch GitHub Actions workflows",
  administration: "create repositories and manage repository settings, visibility, and branch protection rulesets",
  checks: "read commit check runs",
  contents: "read repository archives and commit source or Pages content",
  issues: "read, post, edit and react to conversation comments on pull requests",
  members: "read organization membership and plan information",
  metadata: "read basic repository metadata",
  pages: "configure GitHub Pages sites and inspect Pages builds",
  pull_requests: "open, read, update, and merge pull requests",
};

const levelRankOf = (level: string): number => Option.getOrElse(Record.get(PERMISSION_LEVEL_RANK, level), () => 0);

const strongerLevel = (maybeCurrent: Option.Option<GitHubAppPermissionLevel>, next: GitHubAppPermissionLevel): GitHubAppPermissionLevel =>
  Option.match(maybeCurrent, {
    onNone: () => next,
    onSome: (existing) => (levelRankOf(next) > levelRankOf(existing) ? next : existing),
  });

const satisfiesPermission = (granted: Readonly<Record<string, string>>, name: GitHubAppPermissionName, required: GitHubAppPermissionLevel): boolean =>
  Option.exists(Record.get(granted, name), (actual) => levelRankOf(actual) >= levelRankOf(required));

export type GitHubAppCredentialRequest =
  | {
      readonly status: "requested";
      readonly permissions: Readonly<Record<string, GitHubAppPermissionLevel>>;
      readonly scopes: ReadonlyArray<string>;
      readonly parameters: Readonly<Record<string, string>>;
      readonly warning: string;
    }
  | { readonly status: "refused"; readonly reason: string };

const collectAppPermissions = (
  requested: ReadonlyArray<RequestedResource>,
):
  | {
      readonly status: "requested";
      readonly permissions: Readonly<Record<string, GitHubAppPermissionLevel>>;
      readonly scopes: ReadonlyArray<string>;
      readonly abilities: ReadonlyArray<string>;
    }
  | { readonly status: "refused"; readonly reason: string } => {
  if (requested.length === 0) return { status: "refused", reason: "no resource is checked" };
  const merged = new Map<GitHubAppPermissionName, GitHubAppPermissionLevel>();
  for (const { provider, resourceType } of requested) {
    const maybeKnown = Arr.findFirst(APP_PERMISSIONS_OF_TYPE, (entry) => entry.provider === provider && entry.resourceType === resourceType);
    if (Option.isNone(maybeKnown)) return { status: "refused", reason: `GitHub offers no ${provider} resource type "${resourceType}"` };
    for (const { name, level } of maybeKnown.value.permissions) {
      merged.set(name, strongerLevel(Option.fromUndefinedOr(merged.get(name)), level));
    }
  }
  const permissions: Record<string, GitHubAppPermissionLevel> = {};
  const scopes: Array<string> = [];
  const abilities: Array<string> = [];
  for (const name of APP_PERMISSION_ORDER) {
    const maybeLevel = Option.fromUndefinedOr(merged.get(name));
    if (Option.isNone(maybeLevel)) continue;
    permissions[name] = maybeLevel.value;
    scopes.push(`${name}:${maybeLevel.value}`);
    abilities.push(`${APP_PERMISSION_SUMMARY[name]} (${name}: ${maybeLevel.value})`);
  }
  return { status: "requested", permissions, scopes, abilities };
};

/**
 * The exact fine-grained GitHub App permissions required to cover `requested`, in deterministic order, plus a plain-language
 * warning describing what the shared Jive GitHub App (`clanker-jive[bot]`) can do on the installed organization or account.
 */
export const githubAppCredentialFor = ({ requested }: { readonly requested: ReadonlyArray<RequestedResource> }): GitHubAppCredentialRequest => {
  const collected = collectAppPermissions(requested);
  if (collected.status === "refused") return collected;
  return {
    status: "requested",
    permissions: collected.permissions,
    scopes: collected.scopes,
    parameters: { app: GITHUB_APP_SLUG, appId: GITHUB_APP_DEFAULT_ID, method: GITHUB_APP_OPTION_ID },
    warning: `Installing the ${GITHUB_APP_SLUG} GitHub App (${GITHUB_APP_BOT_LOGIN}) grants short-lived 1-hour installation tokens scoped to the installed organization or account to ${collected.abilities.join(", and ")}. You can adjust repository access or uninstall the app anytime at https://github.com/apps/${GITHUB_APP_SLUG}.`,
  };
};

/**
 * The exact fine-grained GitHub App permissions required to cover `requested` for an organization's own custom GitHub
 * App (`custom-app`), whose private key and webhook secret stay sealed in that organization's Convex server.
 */
export const customGitHubAppCredentialFor = ({ requested }: { readonly requested: ReadonlyArray<RequestedResource> }): GitHubAppCredentialRequest => {
  const collected = collectAppPermissions(requested);
  if (collected.status === "refused") return collected;
  return {
    status: "requested",
    permissions: collected.permissions,
    scopes: collected.scopes,
    parameters: { method: GITHUB_CUSTOM_APP_OPTION_ID },
    warning: `Connecting your custom GitHub App grants short-lived 1-hour installation tokens scoped to your organization's installation to ${collected.abilities.join(", and ")}. Your App's private key and webhook secret stay sealed in your organization's Convex server.`,
  };
};

/** The resource types a live GitHub App installation with `grantedPermissions` covers. */
export const githubAppResourceTypesCoveredBy = (grantedPermissions: Readonly<Record<string, string>>): ReadonlyArray<RequestedResource> =>
  APP_PERMISSIONS_OF_TYPE.filter((entry) => entry.permissions.every(({ name, level }) => satisfiesPermission(grantedPermissions, name, level))).map(
    ({ provider, resourceType }) => ({ provider, resourceType }),
  );

/** Lists `"<permission>:<requiredLevel>"` entries required by `requested` that are absent or under-privileged in `grantedPermissions`. */
export const missingGitHubAppPermissions = ({
  requested,
  granted,
}: {
  readonly requested: ReadonlyArray<RequestedResource>;
  readonly granted: Readonly<Record<string, string>>;
}): ReadonlyArray<string> => {
  const asked = githubAppCredentialFor({ requested });
  if (asked.status === "refused") return [];
  const missing: Array<string> = [];
  for (const name of APP_PERMISSION_ORDER) {
    const maybeRequired = Option.fromUndefinedOr(asked.permissions[name]);
    if (Option.isSome(maybeRequired) && !satisfiesPermission(granted, name, maybeRequired.value)) {
      missing.push(`${name}:${maybeRequired.value}`);
    }
  }
  return missing;
};
