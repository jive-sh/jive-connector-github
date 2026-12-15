import { Option, Schema, type Effect } from "effect";
import { gitHost, type GitHostConnectionHooks } from "jive-abstract-resource-provider-git-host";
import { decoded } from "../component/github/answers";
import { resourceTypesCoveredBy } from "../component/github/credential";
import { GitHubFailure } from "../component/github/failure";
import { GitHubHttp } from "../component/github/http/interface";
import { isNumericId, parseRepositoryId, repositoryId } from "../component/github/names";
import { connectedAccount, GitHubId, type ConnectedAccount } from "./account";

type Read = GitHostConnectionHooks["commitIdentity"];
export type CommitIdentityRequest = ConnectedAccount & Pick<Parameters<Read>[0], "id" | "pin">;

const Repository = Schema.fromJsonString(Schema.Struct({
  id: GitHubId, full_name: Schema.String, name: Schema.String,
  owner: Schema.Struct({ id: GitHubId, login: Schema.String }),
  default_branch: Schema.optionalKey(Schema.String),
  html_url: Schema.optionalKey(Schema.String),
}));
const PublicProfile = Schema.fromJsonString(Schema.Struct({
  id: GitHubId,
  name: Schema.OptionFromOptionalNullOr(Schema.String),
  email: Schema.OptionFromOptionalNullOr(Schema.String),
}));
const printable = (value: string) =>
  value.length > 0 && value === value.trim() && !/[<>\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value);

export function* pinnedRepository(input: CommitIdentityRequest): Effect.fn.Return<
  | { status: "connected"; scopes: ReadonlyArray<string>; repository: typeof Repository.Type }
  | { status: "missing" } | { status: "authorizationRequired" } | { status: "accountMismatch" }, GitHubFailure, GitHubHttp
> {
  const { token, id, pin } = input;
  const named = parseRepositoryId(id);
  if (Option.isNone(named) || !isNumericId(pin.repositoryImmutableId) || !isNumericId(pin.ownerImmutableId)) return { status: "missing" };
  const account = yield* connectedAccount(input);
  if (account.status !== "connected") return account;
  // A public repository lookup could still succeed after GitHub removed repository access from the token.
  if (!resourceTypesCoveredBy(account.scopes).some((one) => one.provider === gitHost.kind &&
      one.resourceType === gitHost.connectionHooks.commitIdentity.resourceType)) return { status: "authorizationRequired" };
  const http = yield* GitHubHttp;
  if (!(yield* input.current)) return { status: "authorizationRequired" };
  const answer = yield* http.api({ token, method: "GET", path: ["repos", named.value.owner, named.value.name] });
  if (answer.status === 401 || answer.status === 403) return { status: "authorizationRequired" };
  if (answer.status === 404) return { status: "missing" };
  const numbered = http.apiUrl(["repositories"]) + "/";
  if (answer.status === 301 && answer.location?.startsWith(numbered) && isNumericId(answer.location.slice(numbered.length))) {
    return { status: "missing" };
  }
  if (answer.status !== 200) return yield* new GitHubFailure({ message: "GitHub could not confirm the repository." });
  const repo = yield* decoded({ schema: Repository, answer, doing: "checking the repository and owner" });
  const expected = repositoryId(named.value);
  if (String(repo.id) !== pin.repositoryImmutableId || String(repo.owner.id) !== pin.ownerImmutableId ||
      repo.full_name.toLowerCase() !== expected || repositoryId({ owner: repo.owner.login, name: repo.name }) !== expected) {
    return { status: "missing" };
  }
  return { ...account, repository: repo };
}

/** Proposed identity source is the connected account's public profile. Never publish a private address from /user/emails. */
export function* commitIdentity(input: CommitIdentityRequest): Effect.fn.Return<Awaited<ReturnType<Read>>, GitHubFailure, GitHubHttp> {
  const repository = yield* pinnedRepository(input);
  if (repository.status !== "connected") return repository;
  const http = yield* GitHubHttp;
  if (!(yield* input.current)) return { status: "authorizationRequired" };
  const profile = yield* http.api({ token: input.token, method: "GET", path: ["user", input.accountId] });
  if (profile.status === 401 || profile.status === 403) return { status: "authorizationRequired" };
  if (profile.status === 404) return { status: "identityUnavailable" };
  if (profile.status !== 200) return yield* new GitHubFailure({ message: "GitHub could not confirm the public profile." });
  const user = yield* decoded({ schema: PublicProfile, answer: profile, doing: "reading the public GitHub profile" });
  if (String(user.id) !== input.accountId) return { status: "accountMismatch" };
  const { name, email } = user;
  if (Option.isNone(name) || Option.isNone(email) || !printable(name.value) || !printable(email.value) ||
      !/^[^@\s]+@[^@\s]+$/.test(email.value)) return { status: "identityUnavailable" };
  return { status: "found", gitIdentity: { name: name.value, email: email.value } };
}
