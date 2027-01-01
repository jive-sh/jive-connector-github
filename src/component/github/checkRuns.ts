import type { Infer } from "convex/values";
import { Option, Schema, type Effect } from "effect";
import { reachIncludes } from "jive-abstract-connector";
import type { gitHost } from "jive-resource-provider-git-host";
import { decoded, isMissing, succeeded, unexpected } from "./answers";
import { gitHubFailure, outsideReach, type GitHubFailure } from "./failure";
import { GitHubHttp, type GitHubToken } from "./http/interface";
import { isArchiveRef, isNumericId, parseRepositoryId, repositoryId, type RepositoryName } from "./names";
import { MOST_PAGES, PER_PAGE } from "./pages";

/** GitHub's own numbers for a repository and its owner, which a pinned read names. */
export interface RepositoryPin {
  readonly repositoryImmutableId: string;
  readonly ownerImmutableId: string;
}

type CheckRuns = Infer<typeof gitHost.resourceTypes.repository.operations.checkRuns.returns>;

/** A check run as the git-host provider answers it: what GitHub gives none of is null. */
const encodeRun = Schema.encodeSync(
  Schema.Struct({
    name: Schema.String,
    status: Schema.String,
    conclusion: Schema.OptionFromNullOr(Schema.String),
    title: Schema.OptionFromNullOr(Schema.String),
    summary: Schema.OptionFromNullOr(Schema.String),
  }),
);

/**
 * One page of GitHub's check runs of a ref. GitHub counts `total_count` again for each page, so it, each run's `id` and
 * the commit each run is of (`head_sha`) are what show that the pages are of one listing that didn't change.
 */
const CheckRunPage = Schema.fromJsonString(
  Schema.Struct({
    total_count: Schema.Number,
    check_runs: Schema.Array(
      Schema.Struct({
        id: Schema.Number,
        head_sha: Schema.String,
        name: Schema.String,
        status: Schema.String,
        conclusion: Schema.OptionFromNullOr(Schema.String),
        output: Schema.Struct({ title: Schema.OptionFromNullOr(Schema.String), summary: Schema.OptionFromNullOr(Schema.String) }),
      }),
    ),
  }),
);

/** The repository a numeric ID or pin numbers, as `GET /repositories/{id}` answers it, wherever it is now. */
const NumberedRepository = Schema.fromJsonString(
  Schema.Struct({
    id: Schema.Number,
    name: Schema.String,
    owner: Schema.Struct({ id: Schema.Number, login: Schema.String }),
  }),
);

/**
 * Every check run GitHub lists for `ref` at the repository's owner and name, page by page. GitHub's `Link` header names
 * the next page by the repository's number, which follows a moved repository to its new owner, so each page is asked
 * for at this owner and name instead, and a redirect there answers missing. The first page's total says how many pages
 * there are. The pages are of one listing only when they hold that many runs, none twice, all of one commit. Otherwise
 * the runs changed while they were read, as when a run starts or a branch moves, and the read fails rather than answer
 * part of them.
 */
function* listed({
  token,
  repository,
  ref,
}: {
  readonly token: GitHubToken;
  readonly repository: RepositoryName;
  readonly ref: string;
}): Effect.fn.Return<CheckRuns, GitHubFailure, GitHubHttp> {
  const doing = `reading the check runs of ${ref}`;
  const changed = gitHubFailure(`${doing}: they changed while they were read, so read them again`);
  const http = yield* GitHubHttp;
  const runs: Array<ReturnType<typeof encodeRun>> = [];
  const ids = new Set<number>();
  const commits = new Set<string>();
  let total = 0;
  let pages = 1;
  for (let page = 1; page <= pages; page += 1) {
    const answer = yield* http.read({
      token,
      path: ["repos", repository.owner, repository.name, "commits", ref, "check-runs"],
      query: { per_page: String(PER_PAGE), page: String(page) },
    });
    // GitHub answers 422 for a ref that names no commit of the repository.
    if (isMissing(answer) || answer.status === 422) return { status: "missing" };
    if (!succeeded(answer)) return yield* unexpected({ answer, doing });
    const read = yield* decoded({ schema: CheckRunPage, answer, doing });
    if (page === 1) {
      total = read.total_count;
      if (total > PER_PAGE * MOST_PAGES) return yield* gitHubFailure(`${doing}: there are more than ${PER_PAGE * MOST_PAGES}`);
      pages = Math.ceil(total / PER_PAGE);
    }
    for (const run of read.check_runs) {
      if (ids.has(run.id)) return yield* changed;
      ids.add(run.id);
      commits.add(run.head_sha);
      runs.push(encodeRun({ name: run.name, status: run.status, conclusion: run.conclusion, title: run.output.title, summary: run.output.summary }));
    }
  }
  if (runs.length !== total || commits.size > 1) return yield* changed;
  return { status: "found", runs };
}

/**
 * Every check run of `ref` in the repository `id` names (either `owner/name` or a lasting numeric repository ID).
 * Enforces `reachIncludes(reach, owner)` before reading check runs, and verifies `maybePin` when given.
 */
export function* checkRuns({
  token,
  id,
  reach,
  ref,
  maybePin,
}: {
  readonly token: GitHubToken;
  readonly id: string;
  readonly reach: ReadonlyArray<string>;
  readonly ref: string;
  readonly maybePin: Option.Option<RepositoryPin>;
}): Effect.fn.Return<CheckRuns, GitHubFailure, GitHubHttp> {
  if (!isArchiveRef(ref)) return yield* gitHubFailure("The ref must be a branch, tag or whole commit hash of the repository");
  if (Option.isSome(maybePin) && (!isNumericId(maybePin.value.repositoryImmutableId) || !isNumericId(maybePin.value.ownerImmutableId))) {
    return yield* gitHubFailure("Invalid check runs repository pin");
  }

  const http = yield* GitHubHttp;
  if (isNumericId(id)) {
    if (Option.isSome(maybePin) && maybePin.value.repositoryImmutableId !== id) return { status: "missing" };
    const doing = "verifying the repository";
    const numbered = yield* http.read({ token, path: ["repositories", id], query: {} });
    if (isMissing(numbered)) return { status: "missing" };
    if (!succeeded(numbered)) return yield* unexpected({ answer: numbered, doing });
    const current = yield* decoded({ schema: NumberedRepository, answer: numbered, doing });
    if (String(current.id) !== id) return { status: "missing" };
    if (!reachIncludes(reach, current.owner.login)) return yield* outsideReach(current.owner.login);
    if (Option.isSome(maybePin) && String(current.owner.id) !== maybePin.value.ownerImmutableId) return { status: "missing" };
    return yield* listed({ token, repository: { owner: current.owner.login, name: current.name }, ref });
  }

  const maybeName = parseRepositoryId(id);
  if (Option.isNone(maybeName)) return { status: "missing" };
  const repository = maybeName.value;
  if (!reachIncludes(reach, repository.owner)) return yield* outsideReach(repository.owner);
  if (Option.isNone(maybePin)) return yield* listed({ token, repository, ref });

  const pin = maybePin.value;
  const doing = "verifying the pinned repository";
  const numbered = yield* http.read({ token, path: ["repositories", pin.repositoryImmutableId], query: {} });
  if (isMissing(numbered)) return { status: "missing" };
  if (!succeeded(numbered)) return yield* unexpected({ answer: numbered, doing });
  const current = yield* decoded({ schema: NumberedRepository, answer: numbered, doing });
  if (
    String(current.id) !== pin.repositoryImmutableId ||
    String(current.owner.id) !== pin.ownerImmutableId ||
    repositoryId({ owner: current.owner.login, name: current.name }) !== repositoryId(repository)
  ) {
    return { status: "missing" };
  }
  if (!reachIncludes(reach, current.owner.login)) return yield* outsideReach(current.owner.login);
  return yield* listed({ token, repository, ref });
}
