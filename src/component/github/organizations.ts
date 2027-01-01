import { Option, Schema, type Effect } from "effect";
import { reachIncludes, type SystemResolveResult } from "jive-abstract-connector";
import { decoded, isMissing, succeeded, unexpected } from "./answers";
import { outsideReach, type GitHubFailure } from "./failure";
import { GitHubHttp, isGitHubAppToken, type GitHubToken } from "./http/interface";
import { isNumericId, isOrganizationName } from "./names";
import { pages } from "./pages";

const WEB = "https://github.com";

const GitHubId = Schema.Int.check(Schema.isGreaterThan(0));
const AccountIdentity = Schema.fromJsonString(Schema.Struct({ id: GitHubId, login: Schema.String }));
const Organization = Schema.fromJsonString(
  Schema.Struct({
    login: Schema.String,
    /** Only in the answer to a member. */
    plan: Schema.OptionFromOptionalKey(Schema.Struct({ name: Schema.String })),
  }),
);
const OrganizationById = Schema.fromJsonString(
  Schema.Struct({
    id: GitHubId,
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
  readonly reach: ReadonlyArray<string>;
}

const organizationOf = (login: string): Organization => ({ id: login.toLowerCase(), name: login, url: `${WEB}/${login}` });

/** The organization and its plan's name by numeric GitHub account ID, checking connection reach. */
function* foundByNumericId({
  token,
  id,
  reach,
}: NamedOrganization): Effect.fn.Return<
  Option.Option<{ readonly organization: Organization; readonly maybePlan: Option.Option<string> }>,
  GitHubFailure,
  GitHubHttp
> {
  const doing = "reading the organization";
  const http = yield* GitHubHttp;
  const orgAnswer = yield* http.read({ token, path: ["organizations", id], query: {} });
  if (succeeded(orgAnswer)) {
    const body = yield* decoded({ schema: OrganizationById, answer: orgAnswer, doing });
    if (String(body.id) !== id) return Option.none();
    if (!reachIncludes(reach, body.login)) return yield* outsideReach(body.login);
    return Option.some({ organization: organizationOf(body.login), maybePlan: Option.map(body.plan, ({ name }) => name) });
  }
  if (!isMissing(orgAnswer)) return yield* unexpected({ answer: orgAnswer, doing });
  const userAnswer = yield* http.read({ token, path: ["user", id], query: {} });
  if (isMissing(userAnswer)) return Option.none();
  if (!succeeded(userAnswer)) return yield* unexpected({ answer: userAnswer, doing });
  const account = yield* decoded({ schema: AccountIdentity, answer: userAnswer, doing });
  if (String(account.id) !== id) return Option.none();
  if (!reachIncludes(reach, account.login)) return yield* outsideReach(account.login);
  return Option.some({ organization: organizationOf(account.login), maybePlan: Option.none() });
}

/** The organization and its plan's name, when GitHub shows this account one; none when there is no such organization. */
export function* found({
  token,
  id,
  reach,
}: NamedOrganization): Effect.fn.Return<
  Option.Option<{ readonly organization: Organization; readonly maybePlan: Option.Option<string> }>,
  GitHubFailure,
  GitHubHttp
> {
  if (isNumericId(id)) return yield* foundByNumericId({ token, id, reach });
  const doing = "reading the organization";
  if (!isOrganizationName(id)) return Option.none();
  if (!reachIncludes(reach, id)) return yield* outsideReach(id);
  const http = yield* GitHubHttp;
  const answer = yield* http.read({ token, path: ["orgs", id], query: {} });
  if (isMissing(answer)) return Option.none();
  if (!succeeded(answer)) return yield* unexpected({ answer, doing });
  const { login, plan } = yield* decoded({ schema: Organization, answer, doing });
  if (login.toLowerCase() !== id.toLowerCase()) return Option.none();
  if (!reachIncludes(reach, login)) return yield* outsideReach(login);
  return Option.some({ organization: organizationOf(login), maybePlan: Option.map(plan, ({ name }) => name) });
}

/** Resolves an organization or personal user login to its lasting numeric GitHub account ID. */
export function* resolve({
  token,
  name,
  reach,
}: {
  readonly token: GitHubToken;
  readonly name: string;
  readonly reach: ReadonlyArray<string>;
}): Effect.fn.Return<SystemResolveResult, GitHubFailure, GitHubHttp> {
  const doing = "resolving the organization";
  if (!isOrganizationName(name)) return { status: "not_found" };
  if (!reachIncludes(reach, name)) return yield* outsideReach(name);
  const http = yield* GitHubHttp;
  const orgAnswer = yield* http.read({ token, path: ["orgs", name], query: {} });
  if (succeeded(orgAnswer)) {
    const account = yield* decoded({ schema: AccountIdentity, answer: orgAnswer, doing });
    if (account.login.toLowerCase() !== name.toLowerCase()) return { status: "not_found" };
    if (!reachIncludes(reach, account.login)) return yield* outsideReach(account.login);
    return { status: "resolved", immutableId: String(account.id) };
  }
  if (!isMissing(orgAnswer)) return yield* unexpected({ answer: orgAnswer, doing });
  const userAnswer = yield* http.read({ token, path: ["users", name], query: {} });
  if (isMissing(userAnswer)) return { status: "not_found" };
  if (!succeeded(userAnswer)) return yield* unexpected({ answer: userAnswer, doing });
  const account = yield* decoded({ schema: AccountIdentity, answer: userAnswer, doing });
  if (account.login.toLowerCase() !== name.toLowerCase()) return { status: "not_found" };
  if (!reachIncludes(reach, account.login)) return yield* outsideReach(account.login);
  return { status: "resolved", immutableId: String(account.id) };
}

/** GitHub creates an organization only in a browser, as the person who will own it. */
export function* create({
  token,
  spec,
  reach,
}: {
  readonly token: GitHubToken;
  readonly spec: { readonly name: string };
  readonly reach: ReadonlyArray<string>;
}): Effect.fn.Return<
  | { readonly status: "ready"; readonly resource: Organization }
  | { readonly status: "personNeeded"; readonly reason: string; readonly url: string }
  | { readonly status: "refused"; readonly reason: string },
  GitHubFailure,
  GitHubHttp
> {
  if (!isOrganizationName(spec.name)) return { status: "refused", reason: `"${spec.name}" isn't a name GitHub gives an organization` };
  const maybeFound = yield* found({ token, id: spec.name, reach });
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

export function* list({
  token,
  reach,
}: {
  readonly token: GitHubToken;
  readonly reach: ReadonlyArray<string>;
}): Effect.fn.Return<ReadonlyArray<Organization>, GitHubFailure, GitHubHttp> {
  if (isGitHubAppToken(token)) {
    if (token.ownerType !== "Organization" || !reachIncludes(reach, token.owner)) return [];
    const maybeOrg = yield* found({ token, id: token.owner, reach });
    return Option.match(maybeOrg, { onNone: () => [], onSome: ({ organization }) => [organization] });
  }
  const memberships = yield* pages({ token, path: ["user", "orgs"], query: {}, schema: Memberships, doing: "listing the organizations" });
  return memberships.filter(({ login }) => reachIncludes(reach, login)).map(({ login }) => organizationOf(login));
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
