import type { Infer } from "convex/values";
import { Effect, Option, Schema } from "effect";
import { reachIncludes, type SystemResolveResult } from "jive-abstract-connector";
import type { gitHost } from "jive-resource-provider-git-host";
import { decoded, isMissing, reasonOf, succeeded, unexpected } from "./answers";
import type { RepositoryPin } from "./checkRuns";
import { gitHubFailure, outsideReach, type GitHubFailure } from "./failure";
import { GitHubHttp, isGitHubAppToken, type GitHubToken } from "./http/interface";
import { isArchiveRef, isNumericId, isOrganizationName, isRepositoryName, parseRepositoryId, repositoryId, type RepositoryName } from "./names";
import * as organizations from "./organizations";
import { getPages, pages } from "./pages";
import { addSigningRuleset, protect, repositoryProtection, requiresSignedCommits, signingRefusal } from "./protection";
import { secretsOf } from "./signIn";

const WEB = "https://github.com";
/** Where GitHub sends an archive's download. */
const ARCHIVE_HOST = "codeload.github.com";
/** "For private repositories, these links are temporary and expire after five minutes." */
const ARCHIVE_LINK_MS = 5 * 60 * 1000;
/** How many of a listing's repositories are read at once. */
const LISTED_AT_ONCE = 4;
const RETRY_SECONDS = 5;

const GitHubId = Schema.Int.check(Schema.isGreaterThan(0));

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
const InstallationRepositoriesPage = Schema.fromJsonString(Schema.Struct({ repositories: Schema.Array(GitHubRepository) }));
const AuthenticatedUser = Schema.fromJsonString(Schema.Struct({ login: Schema.String }));

/** What the git-host provider says a repository is, and what a caller may ask of one. */
type Provided = typeof gitHost.resourceTypes.repository;
type Repository = Infer<Provided["resource"]>;

type Ready = { readonly status: "ready"; readonly resource: Repository };
type Refused = { readonly status: "refused"; readonly reason: string };
type Missing = { readonly status: "missing" };
type InProgress = { readonly status: "inProgress"; readonly retryAfterSeconds: number };
type PersonNeeded = { readonly status: "personNeeded"; readonly reason: string; readonly url: string };

export interface NamedRepository {
  readonly token: GitHubToken;
  readonly id: string;
  readonly reach: ReadonlyArray<string>;
}

const refused = (reason: string): Refused => ({ status: "refused", reason });

/** Everything that isn't public is private to a caller: nothing treats an internal repository as open. */
const visibilityOf = (repository: GitHubRepository): "public" | "private" => (repository.visibility === "public" ? "public" : "private");

/** Whether an organization is on the free plan, as one that doesn't show its plan is taken to be. */
const isFree = (maybePlan: Option.Option<string>): boolean => Option.getOrElse(maybePlan, () => "free") === "free";

const immutableIdOf = (repository: GitHubRepository): string => String(repository.id);

const branchOf = (token: GitHubToken, repository: GitHubRepository) => ({
  token,
  repository: { owner: repository.owner.login, name: repository.name },
  branch: repository.default_branch,
});

function* resourceOf(token: GitHubToken, repository: GitHubRepository): Effect.fn.Return<Repository, GitHubFailure, GitHubHttp> {
  const protection = yield* repositoryProtection(branchOf(token, repository));
  return {
    id: repositoryId({ owner: repository.owner.login, name: repository.name }),
    immutableId: immutableIdOf(repository),
    ownerImmutableId: String(repository.owner.id),
    organization: repository.owner.login,
    name: repository.name,
    visibility: visibilityOf(repository),
    defaultBranch: repository.default_branch,
    ...protection,
    url: repository.html_url,
  };
}

/** The repository of exactly this name. GitHub answers an old name with the renamed repository, which isn't it. */
function* read(token: GitHubToken, repository: RepositoryName): Effect.fn.Return<Option.Option<GitHubRepository>, GitHubFailure, GitHubHttp> {
  const doing = "reading the repository";
  const http = yield* GitHubHttp;
  const answer = yield* http.read({ token, path: ["repos", repository.owner, repository.name], query: {} });
  if (isMissing(answer)) return Option.none();
  if (!succeeded(answer)) return yield* unexpected({ answer, doing });
  const body = yield* decoded({ schema: One, answer, doing });
  return body.full_name.toLowerCase() === repositoryId(repository) ? Option.some(body) : Option.none();
}

/** The repository of this lasting numeric GitHub ID, verifying its owner falls within the connection's reach. */
function* readByNumericId(
  token: GitHubToken,
  numericId: string,
  reach: ReadonlyArray<string>,
): Effect.fn.Return<Option.Option<GitHubRepository>, GitHubFailure, GitHubHttp> {
  const doing = "reading the repository";
  const http = yield* GitHubHttp;
  const answer = yield* http.read({ token, path: ["repositories", numericId], query: {} });
  if (isMissing(answer)) return Option.none();
  if (!succeeded(answer)) return yield* unexpected({ answer, doing });
  const body = yield* decoded({ schema: One, answer, doing });
  if (String(body.id) !== numericId) return Option.none();
  if (!reachIncludes(reach, body.owner.login)) return yield* outsideReach(body.owner.login);
  return Option.some(body);
}

/** Reads a repository by either its lasting numeric ID or `owner/name`, enforcing `reach` on its owner. */
function* readById({ token, id, reach }: NamedRepository): Effect.fn.Return<Option.Option<GitHubRepository>, GitHubFailure, GitHubHttp> {
  if (isNumericId(id)) return yield* readByNumericId(token, id, reach);
  const maybeName = parseRepositoryId(id);
  if (Option.isNone(maybeName)) return Option.none();
  if (!reachIncludes(reach, maybeName.value.owner)) return yield* outsideReach(maybeName.value.owner);
  const maybeRepository = yield* read(token, maybeName.value);
  if (Option.isSome(maybeRepository) && !reachIncludes(reach, maybeRepository.value.owner.login)) {
    return yield* outsideReach(maybeRepository.value.owner.login);
  }
  return maybeRepository;
}

/** A repository an operation is bound to: GitHub's lasting number for it, which every later call is addressed by, and its name now. */
export interface BoundRepository {
  readonly immutableId: string;
  readonly fullName: string;
}

/**
 * The repository `id` names (its lasting number or `owner/name`) within `reach`, or none. A caller addresses every later
 * call by `immutableId` (`/repositories/{id}/…`), so a rename, or another repository given the old name, can't move it.
 */
export function* boundRepository(named: NamedRepository): Effect.fn.Return<Option.Option<BoundRepository>, GitHubFailure, GitHubHttp> {
  const maybeRepository = yield* readById(named);
  return Option.map(maybeRepository, (repository) => ({ immutableId: immutableIdOf(repository), fullName: repository.full_name }));
}

/** Resolves `owner/repo` to its lasting numeric GitHub repository ID. */
export function* resolve({
  token,
  name,
  reach,
}: {
  readonly token: GitHubToken;
  readonly name: string;
  readonly reach: ReadonlyArray<string>;
}): Effect.fn.Return<SystemResolveResult, GitHubFailure, GitHubHttp> {
  const maybeName = parseRepositoryId(name);
  if (Option.isNone(maybeName)) return { status: "not_found" };
  if (!reachIncludes(reach, maybeName.value.owner)) return yield* outsideReach(maybeName.value.owner);
  const maybeRepository = yield* read(token, maybeName.value);
  if (Option.isNone(maybeRepository)) return { status: "not_found" };
  if (!reachIncludes(reach, maybeRepository.value.owner.login)) return yield* outsideReach(maybeRepository.value.owner.login);
  return { status: "resolved", immutableId: immutableIdOf(maybeRepository.value) };
}

/** A retry also finishes any protection left undone after the repository was created. */
function* finished(token: GitHubToken, repository: GitHubRepository, signing: boolean): Effect.fn.Return<Ready | Refused, GitHubFailure, GitHubHttp> {
  const target = branchOf(token, repository);
  const outcome = yield* protect(target);
  if (outcome.status === "refused") return outcome;
  if (signing && !(yield* requiresSignedCommits(target))) {
    const signatures = yield* addSigningRuleset(target);
    if (signatures.status === "refused") return signatures;
  }
  return { status: "ready", resource: yield* resourceOf(token, repository) };
}

/** Gives the first commit's branch the name the spec asks for. The organization's own setting names it. */
function* nameDefaultBranch(
  token: GitHubToken,
  repository: GitHubRepository,
  branch: string,
): Effect.fn.Return<Option.Option<Refused>, GitHubFailure, GitHubHttp> {
  if (repository.default_branch === branch) return Option.none();
  const http = yield* GitHubHttp;
  const answer = yield* http.write({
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
export function* create({
  token,
  spec,
  reach,
}: {
  readonly token: GitHubToken;
  readonly spec: Infer<Provided["spec"]>;
  readonly reach: ReadonlyArray<string>;
}): Effect.fn.Return<Ready | Refused | InProgress, GitHubFailure, GitHubHttp> {
  if (!isOrganizationName(spec.organization) || !isRepositoryName(spec.name))
    return refused(`"${spec.organization}/${spec.name}" isn't a name GitHub gives a repository`);
  if (!isArchiveRef(spec.defaultBranch)) return refused(`"${spec.defaultBranch}" isn't a name for a default branch`);
  if (!reachIncludes(reach, spec.organization)) return yield* outsideReach(spec.organization);
  const signing = Option.getOrElse(Option.fromUndefinedOr(spec.requireSignedCommits), () => true);
  const maybeExisting = yield* read(token, { owner: spec.organization, name: spec.name });
  if (Option.isSome(maybeExisting)) {
    const existing = maybeExisting.value;
    if (visibilityOf(existing) !== spec.visibility) return refused(`${existing.full_name} exists and is ${existing.visibility}, not ${spec.visibility}`);
    if (existing.default_branch !== spec.defaultBranch)
      return refused(`${existing.full_name} exists and its default branch is ${existing.default_branch}, not ${spec.defaultBranch}`);
    return yield* finished(token, existing, signing);
  }

  const maybeOrganization = yield* organizations.found({ token, id: spec.organization, reach });
  if (Option.isNone(maybeOrganization)) return refused(`GitHub has no organization ${spec.organization} that the connected account can see`);
  // Asked before anything is created, because the sign-in can't delete what it created.
  if (spec.visibility === "private" && isFree(maybeOrganization.value.maybePlan)) {
    return refused(
      `GitHub's free plan doesn't protect a private repository's branches, and ${spec.organization} is on it or doesn't show its plan. Nothing was created.`,
    );
  }

  const http = yield* GitHubHttp;
  const answer = yield* http.write({
    token,
    method: "POST",
    path: ["orgs", spec.organization, "repos"],
    // A branch can be protected only once it exists, so GitHub makes the first commit.
    body: { name: spec.name, visibility: spec.visibility, auto_init: true },
  });
  if (answer.status === 403 || answer.status === 404) return refused(`GitHub refused to create ${spec.organization}/${spec.name}: ${reasonOf(answer)}`);
  if (answer.status === 422) {
    // Another call may have created it since it was read: the next call answers about that one.
    return Option.isSome(yield* read(token, { owner: spec.organization, name: spec.name }))
      ? { status: "inProgress", retryAfterSeconds: RETRY_SECONDS }
      : refused(`GitHub refused to create ${spec.organization}/${spec.name}: ${reasonOf(answer)}`);
  }
  if (!succeeded(answer)) return yield* unexpected({ answer, doing: "creating the repository" });
  const created = yield* decoded({ schema: One, answer, doing: "creating the repository" });
  const maybeRefused = yield* nameDefaultBranch(token, created, spec.defaultBranch);
  if (Option.isSome(maybeRefused)) return maybeRefused.value;
  return yield* finished(token, { ...created, default_branch: spec.defaultBranch }, signing);
}

export function* get(
  named: NamedRepository,
): Effect.fn.Return<{ readonly status: "found"; readonly resource: Repository } | Missing, GitHubFailure, GitHubHttp> {
  const maybeRepository = yield* readById(named);
  return Option.isNone(maybeRepository) ? { status: "missing" } : { status: "found", resource: yield* resourceOf(named.token, maybeRepository.value) };
}

/**
 * Lists every repository owned by `owner`, whether `owner` is a GitHub organization or a personal user account.
 * GitHub returns HTTP 404 on `/orgs/{owner}/repos` for personal accounts; for the authenticated user,
 * `/user/repos?affiliation=owner` includes private repositories, whereas `/users/{owner}/repos` returns only public ones.
 */
function* listOwnerRepositories({
  token,
  owner,
  doing,
}: {
  readonly token: GitHubToken;
  readonly owner: string;
  readonly doing: string;
}): Effect.fn.Return<ReadonlyArray<GitHubRepository>, GitHubFailure, GitHubHttp> {
  const maybeOrgRepositories = yield* getPages({
    token,
    path: ["orgs", owner, "repos"],
    query: {},
    schema: Many,
    doing,
  });
  if (Option.isSome(maybeOrgRepositories)) return maybeOrgRepositories.value;
  if (isGitHubAppToken(token)) {
    const http = yield* GitHubHttp;
    const collected: Array<GitHubRepository> = [];
    for (let page = 1; page <= 100; page += 1) {
      const answer = yield* http.read({
        token,
        path: ["installation", "repositories"],
        query: { per_page: "100", page: String(page) },
      });
      if (!succeeded(answer)) return yield* unexpected({ answer, doing });
      const { repositories } = yield* decoded({ schema: InstallationRepositoriesPage, answer, doing });
      collected.push(...repositories);
      if (repositories.length < 100) break;
    }
    return collected.filter((repository) => repository.owner.login.toLowerCase() === owner.toLowerCase());
  }
  const http = yield* GitHubHttp;
  const userAnswer = yield* http.read({ token, path: ["user"], query: {} });
  if (!succeeded(userAnswer)) return yield* unexpected({ answer: userAnswer, doing });
  const authenticated = yield* decoded({ schema: AuthenticatedUser, answer: userAnswer, doing });
  const listed =
    authenticated.login.toLowerCase() === owner.toLowerCase()
      ? yield* pages({
          token,
          path: ["user", "repos"],
          query: { affiliation: "owner" },
          schema: Many,
          doing,
        })
      : yield* pages({
          token,
          path: ["users", owner, "repos"],
          query: { type: "owner" },
          schema: Many,
          doing,
        });
  return listed.filter((repository) => repository.owner.login.toLowerCase() === owner.toLowerCase());
}

export function* list({
  token,
  parent,
  reach,
}: {
  readonly token: GitHubToken;
  readonly parent: { readonly organization: string };
  readonly reach: ReadonlyArray<string>;
}): Effect.fn.Return<ReadonlyArray<Repository>, GitHubFailure, GitHubHttp> {
  if (!isOrganizationName(parent.organization)) return yield* gitHubFailure(`"${parent.organization}" isn't a name GitHub gives an organization`);
  if (!reachIncludes(reach, parent.organization)) return yield* outsideReach(parent.organization);
  const repositories = yield* listOwnerRepositories({
    token,
    owner: parent.organization,
    doing: `listing ${parent.organization}'s repositories`,
  });
  return yield* Effect.forEach(repositories, (repository) => Effect.gen(() => resourceOf(token, repository)), { concurrency: LISTED_AT_ONCE });
}

/**
 * Changes the repository. Protection comes first and the name last, so a call GitHub refuses halfway leaves the
 * repository under the id it was asked by, and no less protected than it was.
 */
export function* update({
  token,
  id,
  reach,
  changes,
}: NamedRepository & { readonly changes: Infer<Provided["changes"]> }): Effect.fn.Return<Ready | Refused | Missing, GitHubFailure, GitHubHttp> {
  const maybeRepository = yield* readById({ token, id, reach });
  if (Option.isNone(maybeRepository)) return { status: "missing" };
  let repository = maybeRepository.value;
  const maybeName = Option.fromUndefinedOr(changes.name);
  const maybeVisibility = Option.fromUndefinedOr(changes.visibility);
  if (Option.isSome(maybeName) && !isRepositoryName(maybeName.value)) return refused(`"${maybeName.value}" isn't a name GitHub gives a repository`);
  if (Option.contains(maybeVisibility, "private") && visibilityOf(repository) === "public") {
    const maybeOrganization = yield* organizations.found({ token, id: repository.owner.login, reach });
    if (isFree(Option.flatMap(maybeOrganization, ({ maybePlan }) => maybePlan)))
      return refused(
        `GitHub's free plan doesn't protect a private repository's branches, so making ${repository.full_name} private would end its protection. Nothing was changed.`,
      );
  }
  const target = branchOf(token, repository);
  const enableSigning = Option.contains(Option.fromUndefinedOr(changes.requireSignedCommits), true) && !(yield* requiresSignedCommits(target));
  if (enableSigning) {
    const maybeRefusal = yield* signingRefusal(target);
    if (Option.isSome(maybeRefusal)) return refused(maybeRefusal.value);
  }
  if (Option.contains(Option.fromUndefinedOr(changes.protected), true)) {
    const outcome = yield* protect(target);
    if (outcome.status === "refused") return outcome;
  }
  if (enableSigning) {
    const outcome = yield* addSigningRuleset(target);
    if (outcome.status === "refused") return outcome;
  }
  const current = { name: repository.name, visibility: visibilityOf(repository) };
  for (const change of [
    ...Option.toArray(maybeVisibility)
      .filter((visibility) => visibility !== current.visibility)
      .map((visibility) => ({ visibility })),
    ...Option.toArray(maybeName)
      .filter((name) => name !== current.name)
      .map((name) => ({ name })),
  ]) {
    const http = yield* GitHubHttp;
    const answer = yield* http.write({ token, method: "PATCH", path: ["repos", repository.owner.login, repository.name], body: change });
    if (answer.status === 403 || answer.status === 422) return refused(`GitHub refused to change ${repository.full_name}: ${reasonOf(answer)}`);
    if (!succeeded(answer)) return yield* unexpected({ answer, doing: "changing the repository" });
    repository = yield* decoded({ schema: One, answer, doing: "changing the repository" });
  }
  return { status: "ready", resource: yield* resourceOf(token, repository) };
}

/** Deleting needs `delete_repo`, which no connection asks for. */
export function* remove(named: NamedRepository): Effect.fn.Return<Missing | PersonNeeded, GitHubFailure, GitHubHttp> {
  const maybeRepository = yield* readById(named);
  if (Option.isNone(maybeRepository)) return { status: "missing" };
  const { full_name } = maybeRepository.value;
  return {
    status: "personNeeded",
    reason: `Jive's sign-in can't delete a repository: delete ${full_name} at the end of its settings page`,
    url: `${WEB}/${full_name}/settings`,
  };
}

const ArchiveRepository = Schema.fromJsonString(
  Schema.Struct({
    id: Schema.Number,
    full_name: Schema.String,
    owner: Schema.Struct({ id: Schema.Number, login: Schema.String }),
    private: Schema.Boolean,
  }),
);
const ArchiveCommit = Schema.fromJsonString(Schema.Struct({ sha: Schema.String }));
const commitSha = /^[0-9a-f]{40}$/;

type ArchiveLink = Infer<Provided["operations"]["archiveLink"]["returns"]>;

/** An archive's address as a caller reads it: null for one that has no end. */
const encodeLink = Schema.encodeSync(
  Schema.Struct({
    status: Schema.Literal("issued"),
    url: Schema.String,
    expiresAt: Schema.OptionFromNullOr(Schema.Number),
  }),
);

/**
 * GitHub's archive redirect, never followed. Accepts either `owner/name` or a lasting numeric repository ID, and when
 * pinned verifies the repository's immutable IDs and exact commit SHA before returning the redirect.
 */
export function* archiveLink({
  token,
  id,
  reach,
  ref,
  maybePin,
}: NamedRepository & {
  readonly ref: string;
  readonly maybePin: Option.Option<RepositoryPin>;
}): Effect.fn.Return<ArchiveLink, GitHubFailure, GitHubHttp> {
  if (!isArchiveRef(ref)) return yield* gitHubFailure("The ref must be a branch, tag or whole commit hash of the repository");
  if (Option.isSome(maybePin)) {
    const pin = maybePin.value;
    if (!isNumericId(pin.repositoryImmutableId) || !isNumericId(pin.ownerImmutableId)) {
      return yield* gitHubFailure("Invalid archive repository pin");
    }
    if (!commitSha.test(ref)) return yield* gitHubFailure("A pinned archive requires a full commit SHA");
  }

  const http = yield* GitHubHttp;
  let path: ReadonlyArray<string>;
  let named: string;
  let privateArchive = false;

  if (isNumericId(id)) {
    if (Option.isSome(maybePin) && maybePin.value.repositoryImmutableId !== id) return { status: "missing" };
    path = ["repositories", id];
    const found = yield* http.read({ token, path, query: {} });
    if (isMissing(found)) return { status: "missing" };
    if (!succeeded(found)) return yield* unexpected({ answer: found, doing: "verifying the archive repository" });
    const repository = yield* decoded({ schema: ArchiveRepository, answer: found, doing: "verifying the archive repository" });
    if (String(repository.id) !== id) return { status: "missing" };
    if (!reachIncludes(reach, repository.owner.login)) return yield* outsideReach(repository.owner.login);
    if (Option.isSome(maybePin) && String(repository.owner.id) !== maybePin.value.ownerImmutableId) return { status: "missing" };
    named = repository.full_name.toLowerCase();
    privateArchive = repository.private;
    if (Option.isSome(maybePin)) {
      const resolved = yield* http.read({ token, path: [...path, "commits", ref], query: {} });
      if (isMissing(resolved) || resolved.status === 422) return { status: "missing" };
      if (!succeeded(resolved)) return yield* unexpected({ answer: resolved, doing: "verifying the pinned archive commit" });
      const { sha } = yield* decoded({ schema: ArchiveCommit, answer: resolved, doing: "verifying the pinned archive commit" });
      if (sha !== ref) return { status: "missing" };
    }
  } else {
    const maybeName = parseRepositoryId(id);
    if (Option.isNone(maybeName)) return { status: "missing" };
    const { owner, name } = maybeName.value;
    if (!reachIncludes(reach, owner)) return yield* outsideReach(owner);
    named = repositoryId({ owner, name });
    if (Option.isNone(maybePin)) {
      path = ["repos", owner, name];
    } else {
      const pin = maybePin.value;
      path = ["repositories", pin.repositoryImmutableId];
      const found = yield* http.read({ token, path, query: {} });
      if (isMissing(found)) return { status: "missing" };
      if (!succeeded(found)) return yield* unexpected({ answer: found, doing: "verifying the pinned archive repository" });
      const repository = yield* decoded({ schema: ArchiveRepository, answer: found, doing: "verifying the pinned archive repository" });
      if (
        String(repository.id) !== pin.repositoryImmutableId ||
        String(repository.owner.id) !== pin.ownerImmutableId ||
        repository.full_name.toLowerCase() !== named
      ) {
        return { status: "missing" };
      }
      if (!reachIncludes(reach, repository.owner.login)) return yield* outsideReach(repository.owner.login);
      privateArchive = repository.private;
      const resolved = yield* http.read({ token, path: [...path, "commits", ref], query: {} });
      if (isMissing(resolved) || resolved.status === 422) return { status: "missing" };
      if (!succeeded(resolved)) return yield* unexpected({ answer: resolved, doing: "verifying the pinned archive commit" });
      const { sha } = yield* decoded({ schema: ArchiveCommit, answer: resolved, doing: "verifying the pinned archive commit" });
      if (sha !== ref) return { status: "missing" };
    }
  }

  const askedAt = Date.now();
  const answer = yield* http.read({ token, path: [...path, "tarball", ref], query: {} });
  if (answer.status === 404) return { status: "missing" };
  const maybeUrl = Option.filter(answer.maybeLocation, (location) => answer.status === 302 && URL.canParse(location));
  if (Option.isNone(maybeUrl)) {
    return isMissing(answer) ? { status: "missing" } : yield* unexpected({ answer, doing: "asking for the archive" });
  }
  const url = new URL(maybeUrl.value);
  const archiveOf = `/${named}/legacy.tar.gz/`;
  const archivePath = url.pathname.toLowerCase();
  if (url.protocol !== "https:" || url.host !== ARCHIVE_HOST || url.username || url.password || url.hash || !archivePath.startsWith(archiveOf))
    return { status: "missing" };
  const ephemeral = url.searchParams.has("token");
  const hasToken = Option.exists(Option.fromNullOr(url.searchParams.get("token")), (downloadToken) => downloadToken !== "");
  if (Option.isSome(maybePin) && (archivePath !== archiveOf + ref || (privateArchive && !hasToken))) return { status: "missing" };
  // Keep the API bearer and refresh token out of even a valid codeload redirect.
  const decodedUrl = decodeURIComponent(url.href);
  if (secretsOf(token).some((secret) => decodedUrl.includes(secret))) {
    return yield* gitHubFailure("GitHub returned an unsafe archive redirect");
  }
  return encodeLink({ status: "issued", url: url.href, expiresAt: ephemeral ? Option.some(askedAt + ARCHIVE_LINK_MS) : Option.none() });
}
