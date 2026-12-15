import { Effect, Option, Schema, pipe } from "effect";
import type { SystemCall } from "jive-abstract-connector";
import { gitHost } from "jive-abstract-resource-provider-git-host";
import { authenticatedAccount, GitHubId } from "../../git-host/account";
import { decoded, isMissing, reasonOf, succeeded, unexpected } from "./answers";
import { resourceTypesCoveredBy } from "./credential";
import { GitHubFailure } from "./failure";
import { GITHUB } from "./http/impl";
import { GitHubHttp, type GitHubToken } from "./http/interface";
import { isArchiveRef, isNumericId, isOrganizationName, isRepositoryName, parseRepositoryId, repositoryId } from "./names";
import * as organizations from "./organizations";
import { pages } from "./pages";
import { isProtected, protect } from "./protection";

const WEB = GITHUB.web;
/** Where GitHub sends an archive's download. */
const ARCHIVE_HOST = "codeload.github.com";
/** "For private repositories, these links are temporary and expire after five minutes." */
const ARCHIVE_LINK_MS = 5 * 60 * 1000;
/** How many of a listing's repositories are read at once. */
const LISTED_AT_ONCE = 4;
const RETRY_SECONDS = 5;

/** A repository as GitHub sends it. `internal` is an enterprise's own visibility, which no spec can ask for. */
const GitHubRepository = Schema.Struct({
  /** GitHub's own, and the repository's for good: a rename keeps it, and no later repository gets it. */
  id: GitHubId,
  full_name: Schema.String,
  name: Schema.String,
  owner: Schema.Struct({ login: Schema.String, id: GitHubId }),
  visibility: Schema.String,
  default_branch: Schema.String,
  html_url: Schema.String,
});
type GitHubRepository = typeof GitHubRepository.Type;
const One = Schema.fromJsonString(GitHubRepository);
const Many = Schema.fromJsonString(Schema.Array(GitHubRepository));
const PinnedRepository = Schema.fromJsonString(Schema.Struct({
  ...GitHubRepository.fields,
  permissions: Schema.Struct({ pull: Schema.Boolean }),
}));

export interface Spec {
  readonly organization: string;
  readonly name: string;
  readonly visibility: "public" | "private";
  readonly defaultBranch: string;
}

export interface Changes {
  readonly name?: string;
  readonly visibility?: "public" | "private";
  readonly protected?: true;
}

export interface Repository {
  readonly id: string;
  readonly immutableId: string;
  readonly ownerImmutableId: string;
  readonly organization: string;
  readonly name: string;
  readonly visibility: "public" | "private";
  readonly defaultBranch: string;
  readonly protected: boolean;
  readonly url: string;
}

type Ready = { readonly status: "ready"; readonly resource: Repository };
type Refused = { readonly status: "refused"; readonly reason: string };
type Missing = { readonly status: "missing" };
type InProgress = { readonly status: "inProgress"; readonly retryAfterSeconds: number };
type PersonNeeded = { readonly status: "personNeeded"; readonly reason: string; readonly url: string };

export interface NamedRepository {
  readonly token: GitHubToken;
  readonly id: string;
}

const refused = (reason: string): Refused => ({ status: "refused", reason });

/** Everything that isn't public is private to a caller: nothing treats an internal repository as open. */
const visibilityOf = (repository: GitHubRepository): "public" | "private" => repository.visibility === "public" ? "public" : "private";

const immutableIdOf = (repository: GitHubRepository): string => String(repository.id);

const branchOf = (token: GitHubToken, repository: GitHubRepository) => ({
  token,
  repository: { owner: repository.owner.login, name: repository.name },
  branch: repository.default_branch,
});

function project({ repository, protected: protectedBranch }: { repository: GitHubRepository; protected: boolean }): Repository {
  return {
    id: repositoryId({ owner: repository.owner.login, name: repository.name }),
    immutableId: immutableIdOf(repository),
    ownerImmutableId: String(repository.owner.id),
    organization: repository.owner.login,
    name: repository.name,
    visibility: visibilityOf(repository),
    defaultBranch: repository.default_branch,
    protected: protectedBranch,
    url: repository.html_url,
  };
}

function* resourceOf(token: GitHubToken, repository: GitHubRepository): Effect.fn.Return<Repository, GitHubFailure, GitHubHttp> {
  return project({ repository, protected: yield* isProtected(branchOf(token, repository)) });
}

/** Only the requested name can match. A redirect never authorizes a read at its destination. */
function* read({ token, id, operation }: NamedRepository & {
  readonly operation: "get" | "create" | "update" | "remove";
}): Effect.fn.Return<Option.Option<GitHubRepository>, GitHubFailure, GitHubHttp> {
  const maybeName = parseRepositoryId(id);
  if (Option.isNone(maybeName)) return Option.none();
  const repository = maybeName.value;
  const doing = "reading the repository";
  const http = yield* GitHubHttp;
  const answer = yield* http.api({ token, method: "GET", path: ["repos", repository.owner, repository.name] });
  if (isMissing(answer)) {
    if (operation !== "get" || answer.status === 404) return Option.none();
    // Only GitHub's permanent move to a numbered repository confirms the old name is gone.
    const prefix = http.apiUrl(["repositories"]) + "/";
    if (answer.status === 301 && answer.location?.startsWith(prefix) && isNumericId(answer.location.slice(prefix.length))) {
      return Option.none();
    }
    return yield* new GitHubFailure({ message: `GitHub could not confirm the repository name (HTTP ${answer.status})` });
  }
  if (!succeeded(answer)) return yield* unexpected({ answer, doing });
  const body = yield* decoded({ schema: One, answer, doing });
  return body.full_name.toLowerCase() === repositoryId(repository) ? Option.some(body) : Option.none();
}

/** The repository with its default branch protected, or why GitHub won't. */
function* finished(token: GitHubToken, repository: GitHubRepository): Effect.fn.Return<Ready | Refused, GitHubFailure, GitHubHttp> {
  const outcome = yield* protect(branchOf(token, repository));
  if (outcome.status === "refused") return outcome;
  return { status: "ready", resource: yield* resourceOf(token, repository) };
}

/** Gives the first commit's branch the name the spec asks for. The organization's own setting names it. */
function* nameDefaultBranch(token: GitHubToken, repository: GitHubRepository, branch: string): Effect.fn.Return<Option.Option<Refused>, GitHubFailure, GitHubHttp> {
  if (repository.default_branch === branch) return Option.none();
  const http = yield* GitHubHttp;
  const answer = yield* http.api({
    token,
    method: "POST",
    path: ["repos", repository.owner.login, repository.name, "branches", repository.default_branch, "rename"],
    body: { new_name: branch },
  });
  return succeeded(answer) ? Option.none() : Option.some(refused(`GitHub refused to name the default branch ${branch}: ${reasonOf(answer)}`));
}

/**
 * Creates the repository with its default branch protected. One that already exists is never overwritten: it is
 * answered when it is what the spec asks for, after finishing the protection a call that stopped halfway left undone.
 */
export function* create({ token, spec }: { readonly token: GitHubToken; readonly spec: Spec }): Effect.fn.Return<Ready | Refused | InProgress, GitHubFailure, GitHubHttp> {
  if (!isOrganizationName(spec.organization) || !isRepositoryName(spec.name)) return refused(`"${spec.organization}/${spec.name}" isn't a name GitHub gives a repository`);
  if (!isArchiveRef(spec.defaultBranch)) return refused(`"${spec.defaultBranch}" isn't a name for a default branch`);
  const target = { token, id: `${spec.organization}/${spec.name}`, operation: "create" as const };
  const maybeExisting = yield* read(target);
  if (Option.isSome(maybeExisting)) {
    const existing = maybeExisting.value;
    if (visibilityOf(existing) !== spec.visibility) return refused(`${existing.full_name} exists and is ${existing.visibility}, not ${spec.visibility}`);
    if (existing.default_branch !== spec.defaultBranch) return refused(`${existing.full_name} exists and its default branch is ${existing.default_branch}, not ${spec.defaultBranch}`);
    return yield* finished(token, existing);
  }

  const maybeOrganization = yield* organizations.found({ token, id: spec.organization });
  if (Option.isNone(maybeOrganization)) return refused(`GitHub has no organization ${spec.organization} that the connected account can see`);
  // Asked before anything is created, because the sign-in can't delete what it created.
  if (spec.visibility === "private" && (maybeOrganization.value.plan ?? "free") === "free") {
    return refused(`GitHub's free plan doesn't protect a private repository's branches, and ${spec.organization} is on it or doesn't show its plan. Nothing was created.`);
  }

  const http = yield* GitHubHttp;
  const answer = yield* http.api({
    token,
    method: "POST",
    path: ["orgs", spec.organization, "repos"],
    // A branch can be protected only once it exists, so GitHub makes the first commit.
    body: { name: spec.name, visibility: spec.visibility, auto_init: true },
  });
  if (answer.status === 403 || answer.status === 404) return refused(`GitHub refused to create ${spec.organization}/${spec.name}: ${reasonOf(answer)}`);
  if (answer.status === 422) {
    // Another call may have created it since it was read: the next call answers about that one.
    return Option.isSome(yield* read(target))
      ? { status: "inProgress", retryAfterSeconds: RETRY_SECONDS }
      : refused(`GitHub refused to create ${spec.organization}/${spec.name}: ${reasonOf(answer)}`);
  }
  if (!succeeded(answer)) return yield* unexpected({ answer, doing: "creating the repository" });
  const created = yield* decoded({ schema: One, answer, doing: "creating the repository" });
  const maybeRefused = yield* nameDefaultBranch(token, created, spec.defaultBranch);
  if (Option.isSome(maybeRefused)) return maybeRefused.value;
  return yield* finished(token, { ...created, default_branch: spec.defaultBranch });
}

type RepositoryRead = NamedRepository & Pick<SystemCall<GitHubToken>, "immutableIds" | "currentPins">;

export function* get({ token, id, immutableIds, currentPins }: RepositoryRead): Effect.fn.Return<
  { readonly status: "found"; readonly resource: Repository } | Missing, GitHubFailure, GitHubHttp
> {
  if (immutableIds === null) {
    const maybeRepository = yield* read({ token, id, operation: "get" });
    return Option.isNone(maybeRepository) ? { status: "missing" } : { status: "found", resource: yield* resourceOf(token, maybeRepository.value) };
  }

  // The call names no pin of its own. Never probe several repositories to decide which grant to use.
  const immutableId = immutableIds[0];
  const type = gitHost.resourceTypes.repository;
  const named = type.id.parse(id);
  if (!named || immutableIds.length !== 1 || !immutableId || !isNumericId(immutableId) ||
      !Number.isSafeInteger(Number(immutableId)) || !currentPins) {
    return yield* new GitHubFailure({ message: "Reading a pinned repository requires one verifiable immutable ID grant" });
  }
  const http = yield* GitHubHttp;
  const base = http.apiUrl([]);
  const denied = new GitHubFailure({ message: "The pinned repository read could not be authorized" });
  if (base !== GITHUB.api + "/" && !/^http:\/\/127\.0\.0\.1:[0-9]+\/$/.test(base)) return yield* denied;
  const account = yield* authenticatedAccount(token);
  if (account.status !== "connected" || !resourceTypesCoveredBy(account.scopes).some(
    (one) => one.provider === gitHost.kind && one.resourceType === "repository",
  )) return yield* denied;
  const authorize = Effect.gen(function* () {
    const current = yield* Effect.tryPromise({
      try: () => currentPins({ permission: type.requires.get, immutableId, accountId: account.accountId }),
      catch: () => denied,
    });
    if (!current) return yield* denied;
  });

  const lookup = Effect.gen(function* (): Effect.fn.Return<Option.Option<GitHubRepository>, GitHubFailure> {
    yield* authorize;
    const answer = yield* http.api({ token, method: "GET", path: ["repositories", immutableId] });
    yield* authorize;
    if (answer.status === 404) return Option.none();
    if (answer.status !== 200) {
      return yield* new GitHubFailure({ message: `GitHub could not confirm the pinned repository (HTTP ${answer.status})` });
    }
    const repo = yield* decoded({ schema: PinnedRepository, answer, doing: "reading the pinned repository" });
    if (!repo.permissions.pull) return yield* denied;
    if (immutableIdOf(repo) !== immutableId || type.id.parse(repo.full_name)?.id !== named.id ||
        type.id.ofParts({ organization: repo.owner.login, name: repo.name })?.id !== named.id ||
        !repo.html_url.startsWith(WEB + "/") || type.id.parse(repo.html_url.slice(WEB.length + 1))?.id !== named.id) {
      return Option.none();
    }
    return Option.some(repo);
  });
  const maybeBefore = yield* lookup;
  if (Option.isNone(maybeBefore)) return { status: "missing" };
  const branch = maybeBefore.value.default_branch;
  if (!branch || branch === "." || branch === "..") return yield* new GitHubFailure({ message: "Invalid default branch" });
  const protectedBranch = yield* isProtected({ token, immutableId, branch, authorize });
  // A transfer, rename or default branch change during the protection reads invalidates the projection.
  const maybeAfter = yield* lookup;
  if (Option.isNone(maybeAfter) || maybeAfter.value.owner.id !== maybeBefore.value.owner.id) return { status: "missing" };
  if (maybeAfter.value.default_branch !== branch) return yield* new GitHubFailure({ message: "The default branch changed during the read" });
  return { status: "found", resource: project({ repository: maybeAfter.value, protected: protectedBranch }) };
}

export function* list({ token, parent }: { readonly token: GitHubToken; readonly parent: { readonly organization: string } }): Effect.fn.Return<ReadonlyArray<Repository>, GitHubFailure, GitHubHttp> {
  if (!isOrganizationName(parent.organization)) return yield* new GitHubFailure({ message: `"${parent.organization}" isn't a name GitHub gives an organization` });
  const repositories = yield* pages({ token, path: ["orgs", parent.organization, "repos"], schema: Many, doing: `listing ${parent.organization}'s repositories` });
  return yield* Effect.forEach(repositories, (repository) => Effect.gen(() => resourceOf(token, repository)), { concurrency: LISTED_AT_ONCE });
}

/**
 * Changes the repository. Protection comes first and the name last, so a call GitHub refuses halfway leaves the
 * repository under the id it was asked by, and no less protected than it was.
 */
export function* update({ token, id, changes }: NamedRepository & { readonly changes: Changes }): Effect.fn.Return<Ready | Refused | Missing, GitHubFailure, GitHubHttp> {
  const maybeRepository = yield* read({ token, id, operation: "update" });
  if (Option.isNone(maybeRepository)) return { status: "missing" };
  let repository = maybeRepository.value;
  if (changes.name !== undefined && !isRepositoryName(changes.name)) return refused(`"${changes.name}" isn't a name GitHub gives a repository`);
  if (changes.visibility === "private" && visibilityOf(repository) === "public") {
    const maybeOrganization = yield* organizations.found({ token, id: repository.owner.login });
    const plan = pipe(maybeOrganization, Option.match({ onNone: () => null, onSome: (organization) => organization.plan }));
    if ((plan ?? "free") === "free") return refused(`GitHub's free plan doesn't protect a private repository's branches, so making ${repository.full_name} private would end its protection. Nothing was changed.`);
  }
  if (changes.protected === true) {
    const outcome = yield* protect(branchOf(token, repository));
    if (outcome.status === "refused") return outcome;
  }
  for (const change of [
    ...(changes.visibility === undefined || changes.visibility === visibilityOf(repository) ? [] : [{ visibility: changes.visibility }]),
    ...(changes.name === undefined || changes.name === repository.name ? [] : [{ name: changes.name }]),
  ]) {
    const http = yield* GitHubHttp;
    const answer = yield* http.api({ token, method: "PATCH", path: ["repos", repository.owner.login, repository.name], body: change });
    if (answer.status === 403 || answer.status === 422) return refused(`GitHub refused to change ${repository.full_name}: ${reasonOf(answer)}`);
    if (!succeeded(answer)) return yield* unexpected({ answer, doing: "changing the repository" });
    repository = yield* decoded({ schema: One, answer, doing: "changing the repository" });
  }
  return { status: "ready", resource: yield* resourceOf(token, repository) };
}

/** Deleting needs `delete_repo`, which no connection asks for. */
export function* remove(named: NamedRepository): Effect.fn.Return<Missing | PersonNeeded, GitHubFailure, GitHubHttp> {
  const maybeRepository = yield* read({ ...named, operation: "remove" });
  if (Option.isNone(maybeRepository)) return { status: "missing" };
  const { full_name } = maybeRepository.value;
  return { status: "personNeeded", reason: `Jive's sign-in can't delete a repository: delete ${full_name} at the end of its settings page`, url: `${WEB}/${full_name}/settings` };
}

const ArchiveRepository = Schema.fromJsonString(Schema.Struct({
  id: Schema.Number,
  full_name: Schema.String,
  owner: Schema.Struct({ id: Schema.Number }),
  private: Schema.Boolean,
}));
const ArchiveCommit = Schema.fromJsonString(Schema.Struct({ sha: Schema.String }));
const commitSha = /^[0-9a-f]{40}$/;

/**
 * GitHub's archive redirect, never followed. Pinned reads address GitHub by immutable repository ID and return
 * only the redirect for the verified commit in that repository.
 */
export function* archiveLink({ token, id, ref, pin, immutableIds }: NamedRepository & {
  readonly ref: string;
  readonly pin?: { readonly repositoryImmutableId: string; readonly ownerImmutableId: string };
  readonly immutableIds: ReadonlyArray<string> | null;
}): Effect.fn.Return<
  { readonly status: "issued"; readonly url: string; readonly expiresAt: number | null } | Missing,
  GitHubFailure,
  GitHubHttp
> {
  const maybeName = parseRepositoryId(id);
  if (Option.isNone(maybeName)) return { status: "missing" };
  if (!isArchiveRef(ref)) return yield* new GitHubFailure({ message: "The ref must be a branch, tag or whole commit hash of the repository" });
  const { owner, name } = maybeName.value;
  const named = repositoryId({ owner, name });
  const http = yield* GitHubHttp;
  let path = ["repos", owner, name];
  let privateArchive = false;
  if (pin === undefined) {
    if (immutableIds !== null) return yield* new GitHubFailure({ message: "An immutable ID grant requires a repository and owner pin" });
  } else {
    if (!isNumericId(pin.repositoryImmutableId) || !isNumericId(pin.ownerImmutableId) ||
        !immutableIds?.includes(pin.repositoryImmutableId)) {
      return yield* new GitHubFailure({ message: "The archive pin requires an immutable ID grant on this repository" });
    }
    if (!commitSha.test(ref)) return yield* new GitHubFailure({ message: "A pinned archive requires a full commit SHA" });
    path = ["repositories", pin.repositoryImmutableId];
    const found = yield* http.api({ token, method: "GET", path });
    if (isMissing(found)) return { status: "missing" };
    if (!succeeded(found)) return yield* unexpected({ answer: found, doing: "verifying the pinned archive repository" });
    const repository = yield* decoded({ schema: ArchiveRepository, answer: found, doing: "verifying the pinned archive repository" });
    if (String(repository.id) !== pin.repositoryImmutableId || String(repository.owner.id) !== pin.ownerImmutableId ||
        repository.full_name.toLowerCase() !== named) return { status: "missing" };
    privateArchive = repository.private;
    const resolved = yield* http.api({ token, method: "GET", path: [...path, "commits", ref] });
    if (isMissing(resolved) || resolved.status === 422) return { status: "missing" };
    if (!succeeded(resolved)) return yield* unexpected({ answer: resolved, doing: "verifying the pinned archive commit" });
    const { sha } = yield* decoded({ schema: ArchiveCommit, answer: resolved, doing: "verifying the pinned archive commit" });
    if (sha !== ref) return { status: "missing" };
  }

  const askedAt = Date.now();
  const answer = yield* http.api({ token, method: "GET", path: [...path, "tarball", ref] });
  if (answer.status === 404) return { status: "missing" };
  if (answer.status !== 302 || answer.location === null || !URL.canParse(answer.location)) {
    return isMissing(answer) ? { status: "missing" } : yield* unexpected({ answer, doing: "asking for the archive" });
  }
  const url = new URL(answer.location);
  const archiveOf = `/${named}/legacy.tar.gz/`;
  const archivePath = url.pathname.toLowerCase();
  if (url.protocol !== "https:" || url.host !== ARCHIVE_HOST || url.username || url.password || url.hash ||
      !archivePath.startsWith(archiveOf)) return { status: "missing" };
  const ephemeral = url.searchParams.has("token");
  if (pin !== undefined && (archivePath !== archiveOf + ref ||
      (privateArchive && !url.searchParams.get("token")))) return { status: "missing" };
  // Keep the API bearer and refresh token out of even a valid codeload redirect.
  const decodedUrl = decodeURIComponent(url.href);
  if ([token.accessToken, token.refreshToken].some((secret) => secret && decodedUrl.includes(secret))) {
    return yield* new GitHubFailure({ message: "GitHub returned an unsafe archive redirect" });
  }
  return { status: "issued", url: url.href, expiresAt: ephemeral ? askedAt + ARCHIVE_LINK_MS : null };
}
