import { Duration, Effect, Option, Schema, SchemaIssue, pipe } from "effect";
import { HttpClient, HttpClientRequest, type HttpClientResponse } from "effect/http";
import { GitHubFailure } from "../failure";

/** The repository a site is of. GitHub reads both names ignoring case. */
export interface Repository {
  readonly owner: string;
  readonly name: string;
}

export const repositoryName = ({ owner, name }: Repository): string => `${owner}/${name}`;

export interface PagesSite {
  readonly buildType: Option.Option<"legacy" | "workflow">;
  readonly source: Option.Option<{ readonly branch: string; readonly path: string }>;
  readonly domain: Option.Option<string>;
  readonly url: string;
}

export interface PagesBuild {
  readonly status: string;
  readonly commit: string;
  readonly error: Option.Option<string>;
}

export interface TreeFile {
  readonly path: string;
  readonly sha: string;
}

/** A file of a new tree: one GitHub already has, by its blob, or text it makes the blob of. */
export type NewTreeFile =
  | { readonly path: string; readonly sha: string }
  | { readonly path: string; readonly content: string };

/** The REST API version the response shapes below were read from. */
const GITHUB_API_VERSION = "2022-11-28";

/** A request GitHub throttles is asked again this many times, waiting at most this long each time. */
const THROTTLED_RETRIES = 3;
const LONGEST_THROTTLE_WAIT = Duration.seconds(90);
/** What GitHub says to wait when its answer names no time. */
const DEFAULT_THROTTLE_WAIT = Duration.seconds(60);

const formatIssue = SchemaIssue.makeFormatterDefault();

const Sha = Schema.Struct({ sha: Schema.String });
const RepositoryIdentity = Schema.Struct({
  id: Schema.Number,
  name: Schema.String,
  owner: Schema.Struct({ id: Schema.Number, login: Schema.String }),
});

export interface OwnedRepository extends Repository {
  readonly repositoryId: string;
  readonly ownerId: string;
}

const SiteResponse = Schema.Struct({
  build_type: Schema.OptionFromOptionalNullOr(Schema.Literals(["legacy", "workflow"])),
  source: Schema.OptionFromOptionalNullOr(Schema.Struct({ branch: Schema.String, path: Schema.String })),
  cname: Schema.OptionFromOptionalNullOr(Schema.String),
  html_url: Schema.String,
});

const siteOf = (site: typeof SiteResponse.Type): PagesSite =>
  ({ buildType: site.build_type, source: site.source, domain: site.cname, url: site.html_url });

const NamedSite = Schema.Struct({
  ...SiteResponse.fields,
  url: Schema.String,
  cname: Schema.OptionFromNullOr(Schema.NonEmptyString),
});
const RepositoryWithoutPages = Schema.Struct({
  ...RepositoryIdentity.fields,
  full_name: Schema.String,
  has_pages: Schema.Literal(false),
});

const BuildResponse = Schema.Struct({
  status: Schema.String,
  commit: Schema.String,
  error: Schema.Struct({ message: Schema.OptionFromNullOr(Schema.String) }),
});

const buildOf = ({ status, commit, error }: typeof BuildResponse.Type): PagesBuild => ({ status, commit, error: error.message });

const RefResponse = Schema.Struct({ object: Sha });
const CommitResponse = Schema.Struct({ tree: Sha });
const TreeResponse = Schema.Struct({
  sha: Schema.String,
  truncated: Schema.Boolean,
  tree: Schema.Array(Schema.Struct({ path: Schema.String, type: Schema.String, sha: Schema.String })),
});
const RepositoriesResponse = Schema.Array(Schema.Struct({ name: Schema.String, owner: Schema.Struct({ login: Schema.String }), has_pages: Schema.Boolean }));

const REPOSITORIES_PAGE = 100;
/** How many of a site's builds GitHub lists at most in one answer. */
const BUILDS_PAGE = 100;

/** One answer of GitHub's, its body read once. */
interface Answer {
  readonly status: number;
  readonly text: string;
}

/** GitHub's own reason, which names the missing permission or scope when that is the cause. */
function reasonOf({ text }: Answer): string {
  const maybeBody = Option.liftThrowable((value: string): unknown => JSON.parse(value))(text);
  return Option.match(maybeBody, {
    onNone: () => "no reason given",
    onSome: (body) => typeof body === "object" && body !== null && "message" in body && typeof body.message === "string" ? body.message : "no reason given",
  });
}

/** How long to wait before asking again, or none when the answer isn't a throttle (https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api). */
function throttleWait(response: HttpClientResponse.HttpClientResponse, answer: Answer): Option.Option<Duration.Duration> {
  if (answer.status !== 403 && answer.status !== 429) return Option.none();
  const retryAfter = Number(response.headers["retry-after"]);
  if (Number.isFinite(retryAfter) && retryAfter > 0) return Option.some(Duration.seconds(retryAfter));
  if (response.headers["x-ratelimit-remaining"] === "0") {
    const wait = Number(response.headers["x-ratelimit-reset"]) * 1000 - Date.now();
    return Option.some(Duration.millis(Number.isFinite(wait) ? Math.max(wait, 1000) : Duration.toMillis(DEFAULT_THROTTLE_WAIT)));
  }
  return answer.status === 429 || /secondary rate limit|abuse/i.test(reasonOf(answer)) ? Option.some(DEFAULT_THROTTLE_WAIT) : Option.none();
}

/**
 * GitHub's REST API as one account, for one connection's calls. It holds the token and shows it to nobody: failures
 * carry GitHub's own reason and the request's method and path, never a header.
 */
export class GitHub {
  constructor(
    private readonly client: HttpClient.HttpClient,
    private readonly input: { readonly apiUrl: string; readonly accessToken: string; readonly ownedRepository?: OwnedRepository },
  ) {}

  /** The site, or none when the repository has no GitHub Pages site (or the account can't see the repository). */
  *site(repository: Repository): Effect.fn.Return<Option.Option<PagesSite>, GitHubFailure> {
    const path = this.path(repository, "pages");
    const answer = yield* this.send(HttpClientRequest.get(path));
    if (answer.status === 404) return Option.none();
    const site = yield* this.decode({ answer, path, schema: SiteResponse });
    return Option.some(siteOf(site));
  }

  /** A branch can change between inspection and enabling Pages. Workflow mode selects no branch at all. */
  *provisionSite(repository: Repository): Effect.fn.Return<PagesSite, GitHubFailure> {
    const path = this.path(repository, "pages");
    const existing = yield* this.send(HttpClientRequest.get(path));
    if (existing.status !== 404) return yield* this.confirmSite({ path, answer: existing, stage: "existing" });

    // A Pages 404 alone can also mean the account cannot see this repository or site.
    const repoPath = this.path(repository);
    const repo = yield* this.decode({
      path: repoPath, answer: yield* this.send(HttpClientRequest.get(repoPath)), schema: RepositoryWithoutPages,
    });
    if (repo.full_name.toLowerCase() !== repositoryName(repository).toLowerCase() ||
        repo.owner.login.toLowerCase() !== repository.owner.toLowerCase() || repo.name.toLowerCase() !== repository.name.toLowerCase()) {
      return yield* new GitHubFailure({ message: "GitHub returned a different repository for this site" });
    }

    // Retry the whole operation after a failed write so the next attempt starts by reading the site again.
    const { answer } = yield* this.request(this.withBody(HttpClientRequest.post(path), { build_type: "workflow" }));
    if (answer.status !== 409) yield* this.confirmSite({ path, answer, stage: "created" });
    return yield* this.confirmSite({ path, answer: yield* this.send(HttpClientRequest.get(path)), stage: "readback" });
  }

  private *confirmSite({ path, answer, stage }: {
    readonly path: string;
    readonly answer: Answer;
    readonly stage: "existing" | "created" | "readback";
  }): Effect.fn.Return<PagesSite, GitHubFailure> {
    const site = yield* this.decode({ path, answer, schema: NamedSite, expected: stage === "created" ? 201 : 200 });
    if (site.url.toLowerCase() !== `${this.input.apiUrl}/${path}`.toLowerCase() ||
        !URL.canParse(site.html_url) || !/^https?:\/\//i.test(site.html_url) || Option.isNone(site.build_type) ||
        (site.build_type.value === "legacy" && !Option.exists(site.source, (source) => source.branch !== "" && source.path !== ""))) {
      return yield* new GitHubFailure({ message: "GitHub did not confirm the requested Pages site" });
    }
    if (stage !== "existing" && (site.build_type.value !== "workflow" || Option.isSome(site.cname))) {
      return yield* new GitHubFailure({ message: "GitHub did not confirm a workflow site without a custom domain" });
    }
    return siteOf(site);
  }

  /** Makes the repository's site, served from `branch` at `path`. */
  *createSite(input: { readonly repository: Repository; readonly branch: string; readonly path: string }): Effect.fn.Return<void, GitHubFailure> {
    const path = this.path(input.repository, "pages");
    const answer = yield* this.send(this.withBody(HttpClientRequest.post(path), { build_type: "legacy", source: { branch: input.branch, path: input.path } }));
    // 409: the site exists, which is what was asked for; the caller reads it back.
    if (answer.status !== 201 && answer.status !== 409) return yield* this.refusal({ answer, what: `POST ${path}` });
  }

  *changeSite(input: {
    readonly repository: Repository;
    readonly source?: { readonly branch: string; readonly path: string };
    readonly domain?: Option.Option<string>;
  }): Effect.fn.Return<void, GitHubFailure> {
    const path = this.path(input.repository, "pages");
    const body = {
      ...(input.source === undefined ? {} : { build_type: "legacy", source: input.source }),
      ...(input.domain === undefined ? {} : { cname: Option.getOrNull(input.domain) }),
    };
    const answer = yield* this.send(this.withBody(HttpClientRequest.put(path), body));
    if (answer.status !== 204 && answer.status !== 200) return yield* this.refusal({ answer, what: `PUT ${path}` });
  }

  /** False when the repository has no site. */
  *removeSite(repository: Repository): Effect.fn.Return<boolean, GitHubFailure> {
    const path = this.path(repository, "pages");
    const answer = yield* this.send(HttpClientRequest.delete(path));
    if (answer.status === 404) return false;
    if (answer.status !== 204) return yield* this.refusal({ answer, what: `DELETE ${path}` });
    return true;
  }

  *builds(repository: Repository): Effect.fn.Return<ReadonlyArray<PagesBuild>, GitHubFailure> {
    const path = this.path(repository, `pages/builds?per_page=${BUILDS_PAGE}`);
    const answer = yield* this.send(HttpClientRequest.get(path));
    if (answer.status === 404) return [];
    const builds = yield* this.decode({ answer, path, schema: Schema.Array(BuildResponse) });
    return builds.map(buildOf);
  }

  /** The commit a branch is at, or none when there is no such branch. */
  *branchHead(input: { readonly repository: Repository; readonly branch: string }): Effect.fn.Return<Option.Option<string>, GitHubFailure> {
    const path = this.path(input.repository, `git/ref/heads/${input.branch}`);
    const answer = yield* this.send(HttpClientRequest.get(path));
    if (answer.status === 404) return Option.none();
    const { object } = yield* this.decode({ answer, path, schema: RefResponse });
    return Option.some(object.sha);
  }

  *commitTree(input: { readonly repository: Repository; readonly commit: string }): Effect.fn.Return<string, GitHubFailure> {
    const path = this.path(input.repository, `git/commits/${input.commit}`);
    const { tree } = yield* this.decode({ answer: yield* this.send(HttpClientRequest.get(path)), path, schema: CommitResponse });
    return tree.sha;
  }

  /** Every file of a tree; `complete` is false when GitHub shortened the list, as it does past 100,000 entries or 7 MB. */
  *treeFiles(input: { readonly repository: Repository; readonly tree: string }): Effect.fn.Return<{ readonly files: ReadonlyArray<TreeFile>; readonly complete: boolean }, GitHubFailure> {
    const path = this.path(input.repository, `git/trees/${input.tree}?recursive=1`);
    const tree = yield* this.decode({ answer: yield* this.send(HttpClientRequest.get(path)), path, schema: TreeResponse });
    return { files: tree.tree.filter(({ type }) => type === "blob").map(({ path: file, sha }) => ({ path: file, sha })), complete: !tree.truncated };
  }

  *createBlob(input: { readonly repository: Repository; readonly base64: string }): Effect.fn.Return<string, GitHubFailure> {
    const path = this.path(input.repository, "git/blobs");
    const answer = yield* this.send(this.withBody(HttpClientRequest.post(path), { content: input.base64, encoding: "base64" }));
    return (yield* this.decode({ answer, path, schema: Sha, expected: 201 })).sha;
  }

  /** A tree of exactly `files`: no `base_tree`, so a file left out isn't in it. */
  *createTree(input: { readonly repository: Repository; readonly files: ReadonlyArray<NewTreeFile> }): Effect.fn.Return<string, GitHubFailure> {
    const path = this.path(input.repository, "git/trees");
    const tree = input.files.map((file) => ({ mode: "100644", type: "blob", ...file }));
    const answer = yield* this.send(this.withBody(HttpClientRequest.post(path), { tree }));
    return (yield* this.decode({ answer, path, schema: Sha, expected: 201 })).sha;
  }

  *createCommit(input: { readonly repository: Repository; readonly message: string; readonly tree: string; readonly maybeParent: Option.Option<string> }): Effect.fn.Return<string, GitHubFailure> {
    const path = this.path(input.repository, "git/commits");
    const parents = Option.match(input.maybeParent, { onNone: () => [], onSome: (parent) => [parent] });
    const answer = yield* this.send(this.withBody(HttpClientRequest.post(path), { message: input.message, tree: input.tree, parents }));
    return (yield* this.decode({ answer, path, schema: Sha, expected: 201 })).sha;
  }

  /**
   * Points the branch at `commit`, only as a fast-forward: GitHub refuses a commit that doesn't descend from where the
   * branch is now. A branch that doesn't exist yet is made, and refused if it appeared meanwhile. False for either
   * refusal; nothing is overwritten.
   */
  *moveBranch(input: { readonly repository: Repository; readonly branch: string; readonly commit: string; readonly maybeFrom: Option.Option<string> }): Effect.fn.Return<boolean, GitHubFailure> {
    const { repository, branch, commit } = input;
    const request = Option.match(input.maybeFrom, {
      onNone: () => this.withBody(HttpClientRequest.post(this.path(repository, "git/refs")), { ref: `refs/heads/${branch}`, sha: commit }),
      onSome: () => this.withBody(HttpClientRequest.patch(this.path(repository, `git/refs/heads/${branch}`)), { sha: commit, force: false }),
    });
    const answer = yield* this.send(request);
    if (answer.status === 200 || answer.status === 201) return true;
    // GitHub answers 422 to a refused move and to other invalid requests alike, so where the branch is now decides.
    if (answer.status === 409 || answer.status === 422) {
      const maybeNow = yield* this.branchHead({ repository, branch });
      if (Option.getOrNull(maybeNow) !== Option.getOrNull(input.maybeFrom)) return false;
    }
    return yield* this.refusal({ answer, what: `moving ${repositoryName(repository)}'s ${branch}` });
  }

  /** The owner's repositories that have a site, an organization's or a person's. */
  *repositoriesWithSites(owner: string): Effect.fn.Return<ReadonlyArray<Repository>, GitHubFailure> {
    const found: Array<Repository> = [];
    let account = `orgs/${encodeURIComponent(owner)}`;
    for (let page = 1; ; page += 1) {
      let path = `${account}/repos?per_page=${REPOSITORIES_PAGE}&page=${page}`;
      let answer = yield* this.send(HttpClientRequest.get(path));
      if (answer.status === 404 && page === 1) {
        account = `users/${encodeURIComponent(owner)}`;
        path = `${account}/repos?per_page=${REPOSITORIES_PAGE}&page=${page}`;
        answer = yield* this.send(HttpClientRequest.get(path));
      }
      const repositories = yield* this.decode({ answer, path, schema: RepositoriesResponse });
      found.push(...repositories.filter(({ has_pages }) => has_pages).map((repository) => ({ owner: repository.owner.login, name: repository.name })));
      if (repositories.length < REPOSITORIES_PAGE) return found;
    }
  }

  /**
   * A verified repository is addressed by its verified owner and name, never by its numeric ID. GitHub answers a moved
   * repository's old owner and name with a redirect, which this client doesn't follow, while a numeric ID follows the
   * repository to its new owner. So a transfer between `verifyOwner` and a write makes the write fail instead of landing
   * outside the verified owner.
   */
  private path({ owner, name }: Repository, rest?: string): string {
    const target = this.input.ownedRepository ?? { owner, name };
    const base = `repos/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.name)}`;
    return rest === undefined ? base : `${base}/${rest}`;
  }

  private withBody(request: HttpClientRequest.HttpClientRequest, body: unknown): HttpClientRequest.HttpClientRequest {
    return HttpClientRequest.bodyJsonUnsafe(request, body);
  }

  /** Sends one request, waiting out GitHub's throttling a few times. Any other answer is the caller's to read. */
  private *send(request: HttpClientRequest.HttpClientRequest): Effect.fn.Return<Answer, GitHubFailure> {
    const what = `${request.method} ${request.url}`;
    for (let retries = 0; ; retries += 1) {
      const owned = this.input.ownedRepository;
      if (owned !== undefined) yield* this.verifyOwner(owned);
      const { response, answer } = yield* this.request(request);
      const maybeWait = throttleWait(response, answer);
      if (Option.isNone(maybeWait)) return answer;
      if (retries >= THROTTLED_RETRIES || Duration.toMillis(maybeWait.value) > Duration.toMillis(LONGEST_THROTTLE_WAIT)) {
        return yield* new GitHubFailure({ message: `GitHub is limiting this account's requests (${what}): ${reasonOf(answer)}; try again in ${Duration.format(maybeWait.value)}` });
      }
      yield* Effect.sleep(maybeWait.value);
    }
  }

  /** Recheck the signed owner and repository before each Pages or Git Data request, including after throttling. */
  private *verifyOwner(owned: OwnedRepository): Effect.fn.Return<void, GitHubFailure> {
    const path = `repositories/${owned.repositoryId}`;
    const { answer } = yield* this.request(HttpClientRequest.get(path));
    const repository = yield* this.decode({ answer, path, schema: RepositoryIdentity });
    if (String(repository.id) !== owned.repositoryId || String(repository.owner.id) !== owned.ownerId ||
      repository.owner.login.toLowerCase() !== owned.owner || repository.name.toLowerCase() !== owned.name) {
      return yield* new GitHubFailure({ message: "GitHub's repository or owner no longer matches the verified Pages deploy" });
    }
  }

  private *request(request: HttpClientRequest.HttpClientRequest): Effect.fn.Return<{ readonly response: HttpClientResponse.HttpClientResponse; readonly answer: Answer }, GitHubFailure> {
    const what = `${request.method} ${request.url}`;
    const authorized = pipe(
      request,
      HttpClientRequest.prependUrl(`${this.input.apiUrl}/`),
      HttpClientRequest.bearerToken(this.input.accessToken),
      HttpClientRequest.setHeaders({ accept: "application/vnd.github+json", "x-github-api-version": GITHUB_API_VERSION, "user-agent": "jive-connector-static-site-host-github-pages" }),
    );
    const response = yield* pipe(
      this.client.execute(authorized),
      // Only the failure's kind: the HTTP client's own text quotes the request.
      Effect.mapError((error) => new GitHubFailure({ message: `GitHub can't be reached (${what}): ${error.reason._tag}` })),
    );
    const text = yield* pipe(response.text, Effect.mapError(() => new GitHubFailure({ message: `GitHub's answer to ${what} ended early` })));
    return { response, answer: { status: response.status, text } };
  }

  private *decode<S extends Schema.Top & { readonly DecodingServices: never }>(input: {
    readonly answer: Answer;
    readonly path: string;
    readonly schema: S;
    readonly expected?: number;
  }): Effect.fn.Return<S["Type"], GitHubFailure> {
    const { answer, path } = input;
    if (answer.status !== (input.expected ?? 200)) return yield* this.refusal({ answer, what: path });
    const maybeBody = Option.liftThrowable((value: string): unknown => JSON.parse(value))(answer.text);
    if (Option.isNone(maybeBody)) return yield* new GitHubFailure({ message: `GitHub answered ${path} with a body that isn't JSON` });
    return yield* pipe(
      Schema.decodeUnknownEffect(input.schema)(maybeBody.value),
      Effect.mapError((error) => new GitHubFailure({ message: `GitHub's answer to ${path} isn't in the shape this connector reads: ${formatIssue(error.issue)}` })),
    );
  }

  private *refusal(input: { readonly answer: Answer; readonly what: string }): Effect.fn.Return<never, GitHubFailure> {
    return yield* new GitHubFailure({ message: `GitHub answered ${input.what} with HTTP ${input.answer.status}: ${reasonOf(input.answer)}` });
  }
}
