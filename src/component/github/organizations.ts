import { Option, Schema, type Effect } from "effect";
import { decoded, isMissing, succeeded, unexpected } from "./answers";
import type { GitHubFailure } from "./failure";
import { GitHubHttp, isGitHubAppToken, type GitHubToken } from "./http/interface";
import { isOrganizationName } from "./names";
import { pages } from "./pages";

const WEB = "https://github.com";

const Organization = Schema.fromJsonString(
  Schema.Struct({
    login: Schema.String,
    /** Only in the answer to a member. */
    plan: Schema.OptionFromOptionalKey(Schema.Struct({ name: Schema.String })),
  }),
);
const Memberships = Schema.fromJsonString(Schema.Array(Schema.Struct({ login: Schema.String })));

export interface Organization {
  readonly id: string;
  readonly name: string;
  readonly url: string;
}

export interface NamedOrganization {
  readonly token: GitHubToken;
  readonly id: string;
}

const organizationOf = (login: string): Organization => ({ id: login.toLowerCase(), name: login, url: `${WEB}/${login}` });

/** The organization and its plan's name, when GitHub shows this account one; none when there is no such organization. */
export function* found({
  token,
  id,
}: NamedOrganization): Effect.fn.Return<
  Option.Option<{ readonly organization: Organization; readonly maybePlan: Option.Option<string> }>,
  GitHubFailure,
  GitHubHttp
> {
  const doing = "reading the organization";
  if (!isOrganizationName(id)) return Option.none();
  const http = yield* GitHubHttp;
  const answer = yield* http.read({ token, path: ["orgs", id], query: {} });
  if (isMissing(answer)) return Option.none();
  if (!succeeded(answer)) return yield* unexpected({ answer, doing });
  const { login, plan } = yield* decoded({ schema: Organization, answer, doing });
  if (login.toLowerCase() !== id.toLowerCase()) return Option.none();
  return Option.some({ organization: organizationOf(login), maybePlan: Option.map(plan, ({ name }) => name) });
}

/** GitHub creates an organization only in a browser, as the person who will own it. */
export function* create({
  token,
  spec,
}: {
  readonly token: GitHubToken;
  readonly spec: { readonly name: string };
}): Effect.fn.Return<
  | { readonly status: "ready"; readonly resource: Organization }
  | { readonly status: "personNeeded"; readonly reason: string; readonly url: string }
  | { readonly status: "refused"; readonly reason: string },
  GitHubFailure,
  GitHubHttp
> {
  if (!isOrganizationName(spec.name)) return { status: "refused", reason: `"${spec.name}" isn't a name GitHub gives an organization` };
  const maybeFound = yield* found({ token, id: spec.name });
  return Option.isSome(maybeFound)
    ? { status: "ready", resource: maybeFound.value.organization }
    : {
        status: "personNeeded",
        reason: `GitHub creates an organization only in a browser: create ${spec.name} there`,
        url: `${WEB}/account/organizations/new`,
      };
}

export function* get(
  named: NamedOrganization,
): Effect.fn.Return<{ readonly status: "found"; readonly resource: Organization } | { readonly status: "missing" }, GitHubFailure, GitHubHttp> {
  const maybeFound = yield* found(named);
  return Option.isSome(maybeFound) ? { status: "found", resource: maybeFound.value.organization } : { status: "missing" };
}

export function* list({ token }: { readonly token: GitHubToken }): Effect.fn.Return<ReadonlyArray<Organization>, GitHubFailure, GitHubHttp> {
  if (isGitHubAppToken(token)) {
    if (token.ownerType !== "Organization") return [];
    const maybeOrg = yield* found({ token, id: token.owner });
    return Option.match(maybeOrg, { onNone: () => [], onSome: ({ organization }) => [organization] });
  }
  const memberships = yield* pages({ token, path: ["user", "orgs"], query: {}, schema: Memberships, doing: "listing the organizations" });
  return memberships.map(({ login }) => organizationOf(login));
}

/** An organization has nothing to change: `changes` is empty. */
export function* update(
  named: NamedOrganization,
): Effect.fn.Return<{ readonly status: "ready"; readonly resource: Organization } | { readonly status: "missing" }, GitHubFailure, GitHubHttp> {
  const maybeFound = yield* found(named);
  return Option.isSome(maybeFound) ? { status: "ready", resource: maybeFound.value.organization } : { status: "missing" };
}

export function* remove(
  named: NamedOrganization,
): Effect.fn.Return<
  { readonly status: "missing" } | { readonly status: "personNeeded"; readonly reason: string; readonly url: string },
  GitHubFailure,
  GitHubHttp
> {
  const maybeFound = yield* found(named);
  if (Option.isNone(maybeFound)) return { status: "missing" };
  const { name } = maybeFound.value.organization;
  return {
    status: "personNeeded",
    reason: `Jive's sign-in can't delete an organization: delete ${name} in its settings`,
    url: `${WEB}/organizations/${name}/settings/profile`,
  };
}
