import { Array as Arr, Option } from "effect";
import type { ResourceTypeRef } from "jive-abstract-connector";
import { gitHost } from "jive-resource-provider-git-host";
import { staticSiteHost } from "jive-resource-provider-static-site-host";
import { EXPIRING_TOKEN_SCOPE } from "../../oauth-app";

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
  | { readonly status: "requested"; readonly scopes: ReadonlyArray<Scope>; readonly warning: string }
  | { readonly status: "refused"; readonly reason: string };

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
