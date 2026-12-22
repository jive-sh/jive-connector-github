import { Option, Schema, type Effect } from "effect";
import { decoded, isMissing, reasonOf, succeeded, unexpected } from "./answers";
import { GitHubFailure } from "./failure";
import { GitHubHttp, type GitHubToken } from "./http/interface";
import { isArchiveRef, isOrganizationName, isRepositoryName, repositoryId, type RepositoryName } from "./names";
import { pages } from "./pages";

const NUMBER = /^[1-9][0-9]{0,9}$/;

/**
 * A pull request as GitHub sends it. `head.repo` is null once the repository its branch was in is deleted, and names
 * another repository for a pull request from a fork.
 */
const GitHubPullRequest = Schema.Struct({
  number: Schema.Int.check(Schema.isGreaterThan(0)),
  state: Schema.Literals(["open", "closed"]),
  title: Schema.String,
  body: Schema.NullOr(Schema.String),
  draft: Schema.Boolean,
  merged_at: Schema.NullOr(Schema.String),
  html_url: Schema.String,
  head: Schema.Struct({ ref: Schema.String, label: Schema.String, sha: Schema.String, repo: Schema.NullOr(Schema.Struct({ full_name: Schema.String })) }),
  base: Schema.Struct({ ref: Schema.String, repo: Schema.Struct({ full_name: Schema.String, name: Schema.String, owner: Schema.Struct({ login: Schema.String }) }) }),
});
type GitHubPullRequest = typeof GitHubPullRequest.Type;
const One = Schema.fromJsonString(GitHubPullRequest);
const Many = Schema.fromJsonString(Schema.Array(GitHubPullRequest));

export interface Spec {
  readonly organization: string;
  readonly repository: string;
  readonly head: string;
  readonly base: string;
  readonly title: string;
  readonly body: string;
  readonly draft: boolean;
}

export interface Changes {
  readonly title?: string;
  readonly body?: string;
  readonly state?: "open" | "closed";
}

export interface Parent {
  readonly organization: string;
  readonly repository: string;
  readonly head?: string;
}

export interface PullRequest {
  readonly id: string;
  readonly organization: string;
  readonly repository: string;
  readonly number: number;
  readonly title: string;
  readonly body: string | null;
  readonly state: "open" | "closed" | "merged";
  readonly draft: boolean;
  readonly head: string;
  readonly headCommit: string;
  readonly base: string;
  readonly url: string;
}

export interface NamedPullRequest {
  readonly token: GitHubToken;
  readonly id: string;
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

const parsePullRequestId = (id: string): Option.Option<PullRequestName> => {
  const [owner, name, number, ...rest] = id.split("/");
  if (owner === undefined || name === undefined || number === undefined || rest.length > 0) return Option.none();
  return isOrganizationName(owner) && isRepositoryName(name) && NUMBER.test(number) ? Option.some({ repository: { owner, name }, number }) : Option.none();
};

const resourceOf = (pullRequest: GitHubPullRequest): PullRequest => {
  const repository = { owner: pullRequest.base.repo.owner.login, name: pullRequest.base.repo.name };
  const fromSameRepository = pullRequest.head.repo?.full_name.toLowerCase() === pullRequest.base.repo.full_name.toLowerCase();
  return {
    id: `${repositoryId(repository)}/${pullRequest.number}`,
    organization: repository.owner,
    repository: repository.name,
    number: pullRequest.number,
    title: pullRequest.title,
    body: pullRequest.body,
    state: pullRequest.merged_at !== null ? "merged" : pullRequest.state,
    draft: pullRequest.draft,
    // A fork's branch is named with its owner, as GitHub's `label` does, so it is never read as this repository's.
    head: fromSameRepository ? pullRequest.head.ref : pullRequest.head.label,
    headCommit: pullRequest.head.sha,
    base: pullRequest.base.ref,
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
  pullRequest.head.repo?.full_name.toLowerCase() === repositoryId(repository) && pullRequest.head.ref === branch;

/** The repository's open pull requests, only those from its branch `head` when one is given. */
function* openOf({ token, repository, head, base }: {
  readonly token: GitHubToken;
  readonly repository: RepositoryName;
  readonly head: Option.Option<string>;
  readonly base: Option.Option<string>;
}): Effect.fn.Return<ReadonlyArray<GitHubPullRequest>, GitHubFailure, GitHubHttp> {
  const listed = yield* pages({
    token,
    path: ["repos", repository.owner, repository.name, "pulls"],
    query: {
      state: "open",
      // GitHub filters a branch by its owner and name: `head` is a branch of this repository.
      ...Option.match(head, { onNone: () => ({}), onSome: (branch) => ({ head: `${repository.owner}:${branch}` }) }),
      ...Option.match(base, { onNone: () => ({}), onSome: (branch) => ({ base: branch }) }),
    },
    schema: Many,
    doing: `listing ${repository.owner}/${repository.name}'s pull requests`,
  });
  return listed.filter((pullRequest) => isOf(repository, pullRequest) && pullRequest.state === "open"
    && (Option.isNone(head) || hasHead(repository, head.value, pullRequest))
    && (Option.isNone(base) || pullRequest.base.ref === base.value));
}

/** The pull request of exactly this repository and number. A renamed repository's old name is redirected, which isn't it. */
function* read(token: GitHubToken, { repository, number }: PullRequestName): Effect.fn.Return<Option.Option<GitHubPullRequest>, GitHubFailure, GitHubHttp> {
  const doing = "reading the pull request";
  const http = yield* GitHubHttp;
  const answer = yield* http.api({ token, method: "GET", path: ["repos", repository.owner, repository.name, "pulls", number] });
  if (isMissing(answer)) return Option.none();
  if (!succeeded(answer)) return yield* unexpected({ answer, doing });
  const body = yield* decoded({ schema: One, answer, doing });
  return isOf(repository, body) && String(body.number) === number ? Option.some(body) : Option.none();
}

/**
 * Opens a pull request from the branch `head` into `base`. One already open between them is answered as it is: it is
 * never changed or opened twice.
 */
export function* create({ token, spec }: { readonly token: GitHubToken; readonly spec: Spec }): Effect.fn.Return<Ready | Refused, GitHubFailure, GitHubHttp> {
  const repository = { owner: spec.organization, name: spec.repository };
  if (!isOrganizationName(spec.organization) || !isRepositoryName(spec.repository)) return refused(`"${spec.organization}/${spec.repository}" isn't a name GitHub gives a repository`);
  for (const branch of [spec.head, spec.base]) {
    if (!isArchiveRef(branch)) return refused(`"${branch}" isn't a branch of ${spec.organization}/${spec.repository}`);
  }
  if (spec.title.trim() === "") return refused("a pull request needs a title");
  const existing = () => openOf({ token, repository, head: Option.some(spec.head), base: Option.some(spec.base) });
  const [already] = yield* existing();
  if (already !== undefined) return { status: "ready", resource: resourceOf(already) };

  const http = yield* GitHubHttp;
  const answer = yield* http.api({
    token,
    method: "POST",
    path: ["repos", repository.owner, repository.name, "pulls"],
    body: { title: spec.title, body: spec.body, head: spec.head, base: spec.base, draft: spec.draft },
  });
  if (answer.status === 422) {
    // Another call may have opened it since it was looked for; otherwise GitHub says why not (no commits, no branch).
    const [opened] = yield* existing();
    return opened !== undefined ? { status: "ready", resource: resourceOf(opened) } : refused(`GitHub refused to open the pull request: ${reasonOf(answer)}`);
  }
  if (answer.status === 403 || isMissing(answer)) return refused(`GitHub refused to open a pull request in ${spec.organization}/${spec.repository}: ${reasonOf(answer)}`);
  if (!succeeded(answer)) return yield* unexpected({ answer, doing: "opening the pull request" });
  const opened = yield* decoded({ schema: One, answer, doing: "opening the pull request" });
  if (!isOf(repository, opened) || !hasHead(repository, spec.head, opened) || opened.base.ref !== spec.base) {
    return refused("GitHub returned a pull request for a different repository or branch");
  }
  return { status: "ready", resource: resourceOf(opened) };
}

export function* get({ token, id }: NamedPullRequest): Effect.fn.Return<Found | Missing, GitHubFailure, GitHubHttp> {
  const maybeName = parsePullRequestId(id);
  if (Option.isNone(maybeName)) return { status: "missing" };
  const maybePullRequest = yield* read(token, maybeName.value);
  return Option.isNone(maybePullRequest) ? { status: "missing" } : { status: "found", resource: resourceOf(maybePullRequest.value) };
}

export function* list({ token, parent }: { readonly token: GitHubToken; readonly parent: Parent }): Effect.fn.Return<ReadonlyArray<PullRequest>, GitHubFailure, GitHubHttp> {
  if (!isOrganizationName(parent.organization) || !isRepositoryName(parent.repository)) {
    return yield* new GitHubFailure({ message: `"${parent.organization}/${parent.repository}" isn't a name GitHub gives a repository` });
  }
  if (parent.head !== undefined && !isArchiveRef(parent.head)) return yield* new GitHubFailure({ message: `"${parent.head}" isn't a branch name` });
  const listed = yield* openOf({ token, repository: { owner: parent.organization, name: parent.repository }, head: Option.fromUndefinedOr(parent.head), base: Option.none() });
  return listed.map(resourceOf);
}

/** Changes the title or description, or closes or reopens it. Nothing here merges. */
export function* update({ token, id, changes }: NamedPullRequest & { readonly changes: Changes }): Effect.fn.Return<Ready | Refused | Missing, GitHubFailure, GitHubHttp> {
  const maybeName = parsePullRequestId(id);
  if (Option.isNone(maybeName)) return { status: "missing" };
  const name = maybeName.value;
  const maybePullRequest = yield* read(token, name);
  if (Option.isNone(maybePullRequest)) return { status: "missing" };
  if (changes.title !== undefined && changes.title.trim() === "") return refused("a pull request needs a title");
  if (changes.title === undefined && changes.body === undefined && changes.state === undefined) return { status: "ready", resource: resourceOf(maybePullRequest.value) };
  const http = yield* GitHubHttp;
  const answer = yield* http.api({ token, method: "PATCH", path: ["repos", name.repository.owner, name.repository.name, "pulls", name.number], body: { ...changes } });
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
export function* remove({ token, id }: NamedPullRequest): Effect.fn.Return<Missing | Refused, GitHubFailure, GitHubHttp> {
  const maybeName = parsePullRequestId(id);
  if (Option.isNone(maybeName)) return { status: "missing" };
  const maybePullRequest = yield* read(token, maybeName.value);
  if (Option.isNone(maybePullRequest)) return { status: "missing" };
  return refused(`GitHub never deletes a pull request: close ${maybePullRequest.value.html_url} with pullRequests.update and changes { state: "closed" }`);
}
