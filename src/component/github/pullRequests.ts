import type { Infer } from "convex/values";
import { Array as Arr, Option, Record, Schema, pipe, type Effect } from "effect";
import { reachIncludes, type SystemResolveResult } from "jive-abstract-connector";
import type { gitHost } from "jive-resource-provider-git-host";
import { decoded, isMissing, reasonOf, succeeded, unexpected } from "./answers";
import { gitHubFailure, outsideReach, type GitHubFailure } from "./failure";
import { GitHubHttp, type GitHubToken } from "./http/interface";
import { hasControlCharacter, isArchiveRef, isNumericId, isObjectId, isOrganizationName, isRepositoryName, repositoryId, type RepositoryName } from "./names";
import { pages, PER_PAGE } from "./pages";

const NUMBER = /^[1-9][0-9]{0,9}$/;
/** GitHub caps GET /pulls/{pull_number}/files at 3,000 files (30 pages of 100). */
const MOST_PULL_REQUEST_FILES = 3000;
const MOST_FILE_PAGES = 30;
/** GitHub caps issue and pull request comment bodies at 65,536 characters. */
const LONGEST_COMMENT = 65_536;
const LONGEST_COMMIT_TITLE = 256;

const GitHubId = Schema.Int.check(Schema.isGreaterThan(0));

/**
 * A pull request as GitHub sends it. `head.repo` is null once the repository its branch was in is deleted, and names
 * another repository for a pull request from a fork. `user` is null if the author's account was deleted.
 */
const GitHubPullRequest = Schema.Struct({
  number: Schema.Int.check(Schema.isGreaterThan(0)),
  state: Schema.Literals(["open", "closed"]),
  title: Schema.String,
  body: Schema.OptionFromNullOr(Schema.String),
  draft: Schema.Boolean,
  merged_at: Schema.OptionFromNullOr(Schema.String),
  html_url: Schema.String,
  user: Schema.OptionFromNullOr(Schema.Struct({ login: Schema.String })),
  labels: Schema.Array(Schema.Struct({ name: Schema.String })),
  changed_files: Schema.OptionFromOptionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  head: Schema.Struct({
    ref: Schema.String,
    label: Schema.String,
    sha: Schema.String,
    repo: Schema.OptionFromNullOr(Schema.Struct({ full_name: Schema.String })),
  }),
  base: Schema.Struct({
    ref: Schema.String,
    repo: Schema.Struct({
      id: Schema.OptionFromOptionalKey(GitHubId),
      full_name: Schema.String,
      name: Schema.String,
      owner: Schema.Struct({ login: Schema.String }),
    }),
  }),
});
type GitHubPullRequest = typeof GitHubPullRequest.Type;
const One = Schema.fromJsonString(GitHubPullRequest);
const Many = Schema.fromJsonString(Schema.Array(GitHubPullRequest));

const NumberedRepository = Schema.fromJsonString(
  Schema.Struct({
    id: GitHubId,
    name: Schema.String,
    owner: Schema.Struct({ login: Schema.String }),
  }),
);

const FileStatus = Schema.Literals(["added", "removed", "modified", "renamed", "copied", "changed", "unchanged"]);
const GitHubPullRequestFile = Schema.Struct({
  filename: Schema.String,
  status: FileStatus,
  additions: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  deletions: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  changes: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  patch: Schema.OptionFromOptionalNullOr(Schema.String),
  previous_filename: Schema.OptionFromOptionalNullOr(Schema.String),
});
const ManyFiles = Schema.fromJsonString(Schema.Array(GitHubPullRequestFile));
const GitHubComment = Schema.fromJsonString(Schema.Struct({ id: Schema.Int.check(Schema.isGreaterThan(0)), html_url: Schema.String }));
const GitHubMerge = Schema.fromJsonString(Schema.Struct({ sha: Schema.String, merged: Schema.Boolean }));

/** What the git-host provider says a pull request is, and what a caller may ask of one. */
type Provided = typeof gitHost.resourceTypes.pullRequest;
type PullRequest = Infer<Provided["resource"]>;
type FilesAnswer = Infer<Provided["operations"]["files"]["returns"]>;
type CommentAnswer = Infer<Provided["operations"]["comment"]["returns"]>;
type MergeAnswer = Infer<Provided["operations"]["merge"]["returns"]>;
type MergeMethod = "merge" | "squash" | "rebase";

/** Nullable fields as a caller reads them: null for none. */
const encodePullRequestNullable = Schema.encodeSync(
  Schema.Struct({
    body: Schema.OptionFromNullOr(Schema.String),
    author: Schema.OptionFromNullOr(Schema.String),
  }),
);
const encodeFileNullable = Schema.encodeSync(
  Schema.Struct({
    patch: Schema.OptionFromNullOr(Schema.String),
    previousPath: Schema.OptionFromNullOr(Schema.String),
  }),
);

export interface NamedPullRequest {
  readonly token: GitHubToken;
  readonly id: string;
  readonly reach: ReadonlyArray<string>;
}

type Ready = { readonly status: "ready"; readonly resource: PullRequest };
type Found = { readonly status: "found"; readonly resource: PullRequest };
type Refused = { readonly status: "refused"; readonly reason: string };
type Missing = { readonly status: "missing" };

const refused = (reason: string): Refused => ({ status: "refused", reason });

/** The repository and number an id names: `owner/name/number`. */
interface PullRequestName {
  readonly repository: RepositoryName;
  readonly number: string;
}

/** Opaque immutable pull request ID: `<repoNumericId>/<number>`. */
interface OpaquePullRequestId {
  readonly repositoryId: string;
  readonly number: string;
}

const parsePullRequestId = (id: string): Option.Option<PullRequestName> => {
  const parts = id.split("/");
  return pipe(
    Option.all({ owner: Arr.get(parts, 0), name: Arr.get(parts, 1), number: Arr.get(parts, 2) }),
    Option.filter(({ owner, name, number }) => parts.length === 3 && isOrganizationName(owner) && isRepositoryName(name) && NUMBER.test(number)),
    Option.map(({ owner, name, number }) => ({ repository: { owner, name }, number })),
  );
};

const parseOpaquePullRequestId = (id: string): Option.Option<OpaquePullRequestId> => {
  const parts = id.split("/");
  return pipe(
    Option.all({ repositoryId: Arr.get(parts, 0), number: Arr.get(parts, 1) }),
    Option.filter(({ repositoryId: repoId, number }) => parts.length === 2 && isNumericId(repoId) && NUMBER.test(number)),
  );
};

/** Resolves either `owner/name/number` or `<repoNumericId>/<number>`, enforcing `reach` on the repository owner. */
function* resolveTarget({ token, id, reach }: NamedPullRequest): Effect.fn.Return<Option.Option<PullRequestName>, GitHubFailure, GitHubHttp> {
  const maybeName = parsePullRequestId(id);
  if (Option.isSome(maybeName)) {
    if (!reachIncludes(reach, maybeName.value.repository.owner)) return yield* outsideReach(maybeName.value.repository.owner);
    return maybeName;
  }
  const maybeOpaque = parseOpaquePullRequestId(id);
  if (Option.isNone(maybeOpaque)) return Option.none();
  const { repositoryId: repoId, number } = maybeOpaque.value;
  const doing = "reading the pull request's repository";
  const http = yield* GitHubHttp;
  const answer = yield* http.read({ token, path: ["repositories", repoId], query: {} });
  if (isMissing(answer)) return Option.none();
  if (!succeeded(answer)) return yield* unexpected({ answer, doing });
  const repo = yield* decoded({ schema: NumberedRepository, answer, doing });
  if (String(repo.id) !== repoId) return Option.none();
  if (!reachIncludes(reach, repo.owner.login)) return yield* outsideReach(repo.owner.login);
  return Option.some({ repository: { owner: repo.owner.login, name: repo.name }, number });
}

/** Whether the pull request's branch is in the repository of this full name. One whose repository is deleted is in none. */
const isFrom = (fullName: string, pullRequest: GitHubPullRequest): boolean =>
  Option.exists(pullRequest.head.repo, ({ full_name }) => full_name.toLowerCase() === fullName.toLowerCase());

const resourceOf = (pullRequest: GitHubPullRequest): PullRequest => {
  const repository = { owner: pullRequest.base.repo.owner.login, name: pullRequest.base.repo.name };
  return {
    id: `${repositoryId(repository)}/${pullRequest.number}`,
    organization: repository.owner,
    repository: repository.name,
    number: pullRequest.number,
    title: pullRequest.title,
    ...encodePullRequestNullable({ body: pullRequest.body, author: Option.map(pullRequest.user, ({ login }) => login) }),
    state: Option.isSome(pullRequest.merged_at) ? "merged" : pullRequest.state,
    draft: pullRequest.draft,
    // A fork's branch is named with its owner, as GitHub's `label` does, so it is never read as this repository's.
    head: isFrom(pullRequest.base.repo.full_name, pullRequest) ? pullRequest.head.ref : pullRequest.head.label,
    headCommit: pullRequest.head.sha,
    base: pullRequest.base.ref,
    labels: pullRequest.labels.map(({ name }) => name),
    url: pullRequest.html_url,
  };
};

/** Whether GitHub answered with a pull request of the repository it was asked about, which a renamed one's isn't. */
const isOf = (repository: RepositoryName, pullRequest: GitHubPullRequest): boolean => {
  const expected = repositoryId(repository);
  const base = pullRequest.base.repo;
  return base.full_name.toLowerCase() === expected && repositoryId({ owner: base.owner.login, name: base.name }) === expected;
};

const hasHead = (repository: RepositoryName, branch: string, pullRequest: GitHubPullRequest): boolean =>
  isFrom(repositoryId(repository), pullRequest) && pullRequest.head.ref === branch;

/** The repository's open pull requests, only those from its branch `maybeHead` and into `maybeBase` where there is one. */
function* openOf({
  token,
  repository,
  maybeHead,
  maybeBase,
}: {
  readonly token: GitHubToken;
  readonly repository: RepositoryName;
  readonly maybeHead: Option.Option<string>;
  readonly maybeBase: Option.Option<string>;
}): Effect.fn.Return<ReadonlyArray<GitHubPullRequest>, GitHubFailure, GitHubHttp> {
  const listed = yield* pages({
    token,
    path: ["repos", repository.owner, repository.name, "pulls"],
    query: {
      state: "open",
      // GitHub filters a branch by its owner and name: `head` is a branch of this repository.
      ...Option.match(maybeHead, { onNone: () => ({}), onSome: (branch) => ({ head: `${repository.owner}:${branch}` }) }),
      ...Option.match(maybeBase, { onNone: () => ({}), onSome: (branch) => ({ base: branch }) }),
    },
    schema: Many,
    doing: `listing ${repository.owner}/${repository.name}'s pull requests`,
  });
  return listed.filter(
    (pullRequest) =>
      isOf(repository, pullRequest) &&
      pullRequest.state === "open" &&
      (Option.isNone(maybeHead) || hasHead(repository, maybeHead.value, pullRequest)) &&
      (Option.isNone(maybeBase) || pullRequest.base.ref === maybeBase.value),
  );
}

/** The pull request of exactly this repository and number. A renamed repository's old name is redirected, which isn't it. */
function* read(token: GitHubToken, { repository, number }: PullRequestName): Effect.fn.Return<Option.Option<GitHubPullRequest>, GitHubFailure, GitHubHttp> {
  const doing = "reading the pull request";
  const http = yield* GitHubHttp;
  const answer = yield* http.read({ token, path: ["repos", repository.owner, repository.name, "pulls", number], query: {} });
  if (isMissing(answer)) return Option.none();
  if (!succeeded(answer)) return yield* unexpected({ answer, doing });
  const body = yield* decoded({ schema: One, answer, doing });
  return isOf(repository, body) && String(body.number) === number ? Option.some(body) : Option.none();
}

/** Resolves `owner/repo/number` to `<repoNumericId>/<number>`. */
export function* resolve({
  token,
  name,
  reach,
}: {
  readonly token: GitHubToken;
  readonly name: string;
  readonly reach: ReadonlyArray<string>;
}): Effect.fn.Return<SystemResolveResult, GitHubFailure, GitHubHttp> {
  const maybeName = parsePullRequestId(name);
  if (Option.isNone(maybeName)) return { status: "not_found" };
  if (!reachIncludes(reach, maybeName.value.repository.owner)) return yield* outsideReach(maybeName.value.repository.owner);
  const maybePullRequest = yield* read(token, maybeName.value);
  if (Option.isNone(maybePullRequest)) return { status: "not_found" };
  const pullRequest = maybePullRequest.value;
  if (!reachIncludes(reach, pullRequest.base.repo.owner.login)) return yield* outsideReach(pullRequest.base.repo.owner.login);
  if (Option.isNone(pullRequest.base.repo.id)) {
    return yield* gitHubFailure("reading the pull request: GitHub's answer isn't in the shape its API documents");
  }
  return { status: "resolved", immutableId: `${pullRequest.base.repo.id.value}/${pullRequest.number}` };
}

/**
 * Opens a pull request from the branch `head` into `base`. One already open between them is answered as it is: it is
 * never changed or opened twice.
 */
export function* create({
  token,
  spec,
  reach,
}: {
  readonly token: GitHubToken;
  readonly spec: Infer<Provided["spec"]>;
  readonly reach: ReadonlyArray<string>;
}): Effect.fn.Return<Ready | Refused, GitHubFailure, GitHubHttp> {
  const repository = { owner: spec.organization, name: spec.repository };
  if (!isOrganizationName(spec.organization) || !isRepositoryName(spec.repository))
    return refused(`"${spec.organization}/${spec.repository}" isn't a name GitHub gives a repository`);
  if (!reachIncludes(reach, spec.organization)) return yield* outsideReach(spec.organization);
  for (const branch of [spec.head, spec.base]) {
    if (!isArchiveRef(branch)) return refused(`"${branch}" isn't a branch of ${spec.organization}/${spec.repository}`);
  }
  if (spec.title.trim() === "") return refused("a pull request needs a title");
  const existing = () => openOf({ token, repository, maybeHead: Option.some(spec.head), maybeBase: Option.some(spec.base) });
  const maybeAlready = Arr.head(yield* existing());
  if (Option.isSome(maybeAlready)) return { status: "ready", resource: resourceOf(maybeAlready.value) };

  const http = yield* GitHubHttp;
  const answer = yield* http.write({
    token,
    method: "POST",
    path: ["repos", repository.owner, repository.name, "pulls"],
    body: { title: spec.title, body: spec.body, head: spec.head, base: spec.base, draft: spec.draft },
  });
  if (answer.status === 422) {
    // Another call may have opened it since it was looked for; otherwise GitHub says why not (no commits, no branch).
    const maybeOpened = Arr.head(yield* existing());
    return Option.isSome(maybeOpened)
      ? { status: "ready", resource: resourceOf(maybeOpened.value) }
      : refused(`GitHub refused to open the pull request: ${reasonOf(answer)}`);
  }
  if (answer.status === 403 || isMissing(answer))
    return refused(`GitHub refused to open a pull request in ${spec.organization}/${spec.repository}: ${reasonOf(answer)}`);
  if (!succeeded(answer)) return yield* unexpected({ answer, doing: "opening the pull request" });
  const opened = yield* decoded({ schema: One, answer, doing: "opening the pull request" });
  if (!isOf(repository, opened) || !hasHead(repository, spec.head, opened) || opened.base.ref !== spec.base) {
    return refused("GitHub returned a pull request for a different repository or branch");
  }
  return { status: "ready", resource: resourceOf(opened) };
}

export function* get({ token, id, reach }: NamedPullRequest): Effect.fn.Return<Found | Missing, GitHubFailure, GitHubHttp> {
  const maybeName = yield* resolveTarget({ token, id, reach });
  if (Option.isNone(maybeName)) return { status: "missing" };
  const maybePullRequest = yield* read(token, maybeName.value);
  return Option.isNone(maybePullRequest) ? { status: "missing" } : { status: "found", resource: resourceOf(maybePullRequest.value) };
}

export function* list({
  token,
  parent,
  reach,
}: {
  readonly token: GitHubToken;
  readonly parent: Infer<Provided["parent"]>;
  readonly reach: ReadonlyArray<string>;
}): Effect.fn.Return<ReadonlyArray<PullRequest>, GitHubFailure, GitHubHttp> {
  if (!isOrganizationName(parent.organization) || !isRepositoryName(parent.repository)) {
    return yield* gitHubFailure(`"${parent.organization}/${parent.repository}" isn't a name GitHub gives a repository`);
  }
  if (!reachIncludes(reach, parent.organization)) return yield* outsideReach(parent.organization);
  const maybeHead = Option.fromUndefinedOr(parent.head);
  if (Option.isSome(maybeHead) && !isArchiveRef(maybeHead.value)) return yield* gitHubFailure(`"${maybeHead.value}" isn't a branch name`);
  const listed = yield* openOf({ token, repository: { owner: parent.organization, name: parent.repository }, maybeHead, maybeBase: Option.none() });
  return listed.map(resourceOf);
}

/** Changes the title or description, or closes or reopens it. Nothing here merges. */
export function* update({
  token,
  id,
  reach,
  changes,
}: NamedPullRequest & { readonly changes: Infer<Provided["changes"]> }): Effect.fn.Return<Ready | Refused | Missing, GitHubFailure, GitHubHttp> {
  const maybeName = yield* resolveTarget({ token, id, reach });
  if (Option.isNone(maybeName)) return { status: "missing" };
  const name = maybeName.value;
  const maybePullRequest = yield* read(token, name);
  if (Option.isNone(maybePullRequest)) return { status: "missing" };
  if (Option.exists(Option.fromUndefinedOr(changes.title), (title) => title.trim() === "")) return refused("a pull request needs a title");
  const changed = Record.getSomes({
    body: Option.fromUndefinedOr(changes.body),
    state: Option.fromUndefinedOr(changes.state),
    title: Option.fromUndefinedOr(changes.title),
  });
  if (Record.isEmptyRecord(changed)) return { status: "ready", resource: resourceOf(maybePullRequest.value) };
  const http = yield* GitHubHttp;
  const answer = yield* http.write({
    token,
    method: "PATCH",
    path: ["repos", name.repository.owner, name.repository.name, "pulls", name.number],
    body: changed,
  });
  if (isMissing(answer)) return { status: "missing" };
  // GitHub answers 422 to reopening a merged pull request, or one whose branch is gone.
  if (answer.status === 403 || answer.status === 422) return refused(`GitHub refused to change the pull request: ${reasonOf(answer)}`);
  if (!succeeded(answer)) return yield* unexpected({ answer, doing: "changing the pull request" });
  const updated = yield* decoded({ schema: One, answer, doing: "changing the pull request" });
  if (!isOf(name.repository, updated) || String(updated.number) !== name.number) {
    return refused("GitHub returned a different pull request");
  }
  return { status: "ready", resource: resourceOf(updated) };
}

/** GitHub deletes no pull request, whoever asks. */
export function* remove({ token, id, reach }: NamedPullRequest): Effect.fn.Return<Missing | Refused, GitHubFailure, GitHubHttp> {
  const maybeName = yield* resolveTarget({ token, id, reach });
  if (Option.isNone(maybeName)) return { status: "missing" };
  const maybePullRequest = yield* read(token, maybeName.value);
  if (Option.isNone(maybePullRequest)) return { status: "missing" };
  return refused(`GitHub never deletes a pull request: close ${maybePullRequest.value.html_url} with pullRequests.update and changes { state: "closed" }`);
}

/**
 * Every file changed by the pull request and the head commit it was read at. Verifies the pull request first so a
 * renamed repository or non-PR issue answers missing, refuses listings truncated by GitHub's 3,000-file cap, and
 * refuses when files or the head commit change mid-read.
 */
export function* files({ token, id, reach }: NamedPullRequest): Effect.fn.Return<FilesAnswer, GitHubFailure, GitHubHttp> {
  const maybeName = yield* resolveTarget({ token, id, reach });
  if (Option.isNone(maybeName)) return { status: "missing" };
  const name = maybeName.value;
  const maybePullRequest = yield* read(token, name);
  if (Option.isNone(maybePullRequest)) return { status: "missing" };
  const pullRequest = maybePullRequest.value;
  const doing = "reading the pull request's files";
  if (Option.exists(pullRequest.changed_files, (count) => count > MOST_PULL_REQUEST_FILES)) {
    return yield* gitHubFailure(`${doing}: there are more than ${MOST_PULL_REQUEST_FILES} changed files`);
  }
  const changed = gitHubFailure(`${doing}: they changed while they were read, so read them again`);
  const http = yield* GitHubHttp;
  const listed: Array<Extract<FilesAnswer, { readonly status: "found" }>["files"][number]> = [];
  const seenPaths = new Set<string>();
  let pagesRead = 0;
  for (let page = 1; page <= MOST_FILE_PAGES + 1; page += 1) {
    const answer = yield* http.read({
      token,
      path: ["repos", name.repository.owner, name.repository.name, "pulls", name.number, "files"],
      query: { per_page: String(PER_PAGE), page: String(page) },
    });
    if (isMissing(answer)) return { status: "missing" };
    if (!succeeded(answer)) return yield* unexpected({ answer, doing });
    const batch = yield* decoded({ schema: ManyFiles, answer, doing });
    pagesRead += 1;
    for (const file of batch) {
      if (seenPaths.has(file.filename)) return yield* changed;
      seenPaths.add(file.filename);
      listed.push({
        path: file.filename,
        status: file.status,
        additions: file.additions,
        deletions: file.deletions,
        changes: file.changes,
        ...encodeFileNullable({ patch: file.patch, previousPath: file.previous_filename }),
      });
    }
    if (listed.length > MOST_PULL_REQUEST_FILES) {
      return yield* gitHubFailure(`${doing}: there are more than ${MOST_PULL_REQUEST_FILES} changed files`);
    }
    if (batch.length < PER_PAGE) break;
  }
  if (pagesRead > 1) {
    const maybeAfter = yield* read(token, name);
    if (Option.isNone(maybeAfter)) return { status: "missing" };
    if (maybeAfter.value.head.sha !== pullRequest.head.sha) return yield* changed;
  }
  if (Option.exists(pullRequest.changed_files, (expected) => listed.length !== expected)) return yield* changed;
  return { status: "found", headCommit: pullRequest.head.sha, files: listed };
}

/**
 * Posts a conversation comment on the pull request via GitHub's issue-comments endpoint after verifying the target is
 * an existing pull request (never commenting on a plain GitHub issue or a renamed repository).
 */
export function* comment({ token, id, reach, body }: NamedPullRequest & { readonly body: string }): Effect.fn.Return<CommentAnswer, GitHubFailure, GitHubHttp> {
  if (body.trim() === "") return yield* gitHubFailure("a pull request comment needs a body");
  if (body.length > LONGEST_COMMENT) return yield* gitHubFailure(`a pull request comment is at most ${LONGEST_COMMENT} characters`);
  const maybeName = yield* resolveTarget({ token, id, reach });
  if (Option.isNone(maybeName)) return { status: "missing" };
  const name = maybeName.value;
  const maybePullRequest = yield* read(token, name);
  if (Option.isNone(maybePullRequest)) return { status: "missing" };
  const http = yield* GitHubHttp;
  const answer = yield* http.write({
    token,
    method: "POST",
    path: ["repos", name.repository.owner, name.repository.name, "issues", name.number, "comments"],
    body: { body },
  });
  if (isMissing(answer)) return { status: "missing" };
  if (answer.status === 403 || answer.status === 410 || answer.status === 422) {
    return yield* gitHubFailure(`GitHub refused to comment on the pull request: ${reasonOf(answer)}`);
  }
  if (!succeeded(answer)) return yield* unexpected({ answer, doing: "commenting on the pull request" });
  const created = yield* decoded({ schema: GitHubComment, answer, doing: "commenting on the pull request" });
  return { status: "commented", commentId: String(created.id), url: created.html_url };
}

export interface PullRequestMerge extends NamedPullRequest {
  readonly expectedHeadCommit: string;
  readonly maybeMethod: Option.Option<MergeMethod>;
  readonly maybeCommitTitle: Option.Option<string>;
  readonly maybeCommitMessage: Option.Option<string>;
}

/**
 * Merges the pull request under repository policy only while its head is still `expectedHeadCommit`. Checks the pull
 * request state and head SHA before sending `PUT .../merge` with `sha: expectedHeadCommit`, and maps GitHub's merge
 * refusals (409 head mismatch/conflict, 405/422 branch protection, required checks, merge conflicts, draft/closed, or
 * disallowed merge method) into explicit typed answers.
 */
export function* merge({
  token,
  id,
  reach,
  expectedHeadCommit,
  maybeMethod,
  maybeCommitTitle,
  maybeCommitMessage,
}: PullRequestMerge): Effect.fn.Return<MergeAnswer, GitHubFailure, GitHubHttp> {
  if (!isObjectId(expectedHeadCommit)) return yield* gitHubFailure("expectedHeadCommit must be a 40-character lowercase commit SHA");
  if (Option.exists(maybeCommitTitle, (title) => title.trim() === "" || title.length > LONGEST_COMMIT_TITLE || hasControlCharacter(title))) {
    return yield* gitHubFailure(`commitTitle must be a single non-empty line of at most ${LONGEST_COMMIT_TITLE} characters`);
  }
  const maybeName = yield* resolveTarget({ token, id, reach });
  if (Option.isNone(maybeName)) return { status: "missing" };
  const name = maybeName.value;
  const maybePullRequest = yield* read(token, name);
  if (Option.isNone(maybePullRequest)) return { status: "missing" };
  const pullRequest = maybePullRequest.value;
  if (Option.isSome(pullRequest.merged_at)) return { status: "notMergeable", reason: "The pull request is already merged" };
  if (pullRequest.state !== "open") return { status: "notMergeable", reason: "The pull request is closed" };
  if (pullRequest.draft) return { status: "notMergeable", reason: "The pull request is still a draft" };
  if (pullRequest.head.sha !== expectedHeadCommit) {
    return { status: "conflict", reason: `The pull request head commit is ${pullRequest.head.sha}, not the expected ${expectedHeadCommit}` };
  }
  const http = yield* GitHubHttp;
  const answer = yield* http.write({
    token,
    method: "PUT",
    path: ["repos", name.repository.owner, name.repository.name, "pulls", name.number, "merge"],
    body: {
      sha: expectedHeadCommit,
      ...Record.getSomes({
        merge_method: maybeMethod,
        commit_title: maybeCommitTitle,
        commit_message: maybeCommitMessage,
      }),
    },
  });
  if (isMissing(answer)) return { status: "missing" };
  if (answer.status === 409) return { status: "conflict", reason: reasonOf(answer) };
  if (answer.status === 405 || answer.status === 422) return { status: "notMergeable", reason: reasonOf(answer) };
  if (answer.status === 403) return yield* gitHubFailure(`GitHub refused to merge the pull request: ${reasonOf(answer)}`);
  if (!succeeded(answer)) return yield* unexpected({ answer, doing: "merging the pull request" });
  const result = yield* decoded({ schema: GitHubMerge, answer, doing: "merging the pull request" });
  if (!result.merged || !isObjectId(result.sha)) return yield* gitHubFailure("GitHub did not return a valid merge commit SHA");
  return { status: "merged", commit: result.sha };
}
