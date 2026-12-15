import type { ResourceTypeRef } from "jive-abstract-connector";
import { gitHost } from "jive-abstract-resource-provider-git-host";
import { staticSiteHost } from "jive-abstract-resource-provider-static-site-host";
import { EXPIRING_TOKEN_SCOPE } from "../../oauth-app";

/**
 * Which GitHub OAuth scopes a sign-in asks for, from the resource types a person checked, and what the credential can
 * then do, in words for that person. Scopes are GitHub's classic OAuth app scopes
 * (https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/scopes-for-oauth-apps#available-scopes).
 */

export const registrationScopes = ["write:public_key", "write:ssh_signing_key"] as const;
export type Scope = "repo" | "read:org" | typeof registrationScopes[number];

/** In the order a request names them, so one set of resource types always asks for the same text. */
const SCOPE_ORDER: ReadonlyArray<Scope> = ["repo", "read:org", ...registrationScopes];

export type RequestedResource = ResourceTypeRef;

/**
 * The narrowest scopes under which every function of the type works:
 * - organization: listing the account's organizations needs `read:org`; reading one needs no scope.
 * - repository: creating a private repository, its rulesets, a private archive, its check runs, a commit and a workflow
 *   dispatch need `repo`, and `public_repo` would refuse every private one.
 * - site: GitHub Pages and the Git Data calls that publish need `repo`.
 */
const SCOPES_OF_TYPE: ReadonlyArray<{ readonly provider: string; readonly resourceType: string; readonly scopes: ReadonlyArray<Scope> }> = [
  { provider: gitHost.kind, resourceType: "organization", scopes: ["read:org"] },
  { provider: gitHost.kind, resourceType: "repository", scopes: ["repo"] },
  { provider: staticSiteHost.kind, resourceType: "site", scopes: ["repo"] },
];

/** What each scope lets the credential do, as GitHub's scope page describes it. */
const CAN_DO: Readonly<Record<Scope, string>> = {
  repo: "use your GitHub account’s permissions to read and change the code, settings and GitHub Pages sites of repositories, public or private, create repositories in your organizations, and manage projects, invitations, team memberships and webhooks",
  "read:org": "see which organizations and teams your GitHub account belongs to and read organization projects",
  "write:public_key": "read and add SSH authentication keys on your GitHub account",
  "write:ssh_signing_key": "read and add SSH signing keys on your GitHub account",
};

/** Every resource type this connector offers, which a sign-in made before resources could be checked covered. */
export const EVERY_RESOURCE_TYPE: ReadonlyArray<RequestedResource> = SCOPES_OF_TYPE.map(({ provider, resourceType }) => ({ provider, resourceType }));

const ordered = (scopes: ReadonlySet<Scope>): ReadonlyArray<Scope> => SCOPE_ORDER.filter((scope) => scopes.has(scope));

export type CredentialRequest =
  | { readonly status: "requested"; readonly scopes: ReadonlyArray<Scope>; readonly warning: string }
  | { readonly status: "refused"; readonly reason: string };

/** The scopes a sign-in asks GitHub for so that the credential covers `requested`, and nothing more. */
export const credentialFor = ({ requested, registerOrganizationSshKey }: {
  readonly requested: ReadonlyArray<RequestedResource>;
  readonly registerOrganizationSshKey?: boolean;
}): CredentialRequest => {
  if (requested.length === 0) return { status: "refused", reason: "no resource is checked" };
  const scopes = new Set<Scope>();
  for (const { provider, resourceType } of requested) {
    const known = SCOPES_OF_TYPE.find((entry) => entry.provider === provider && entry.resourceType === resourceType);
    if (known === undefined) return { status: "refused", reason: `GitHub offers no ${provider} resource type "${resourceType}"` };
    for (const scope of known.scopes) scopes.add(scope);
  }
  if (registerOrganizationSshKey) {
    if (!requested.some((one) => one.provider === gitHost.kind && one.resourceType === gitHost.connectionHooks.ensureOrganizationSshKey.resourceType)) {
      return { status: "refused", reason: "SSH registration requires repositories." };
    }
    for (const scope of registrationScopes) scopes.add(scope);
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
