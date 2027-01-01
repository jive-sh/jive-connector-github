import { Duration, Effect, Equal, Option, Schema, SchemaIssue, pipe } from "effect";
import { Headers, HttpClient, HttpClientRequest, type HttpClientResponse } from "effect/http";
import { ErrorBody } from "../answers";
import { gitHubFailure, refusedToken, SIGN_IN_REFUSED_STATUS, type GitHubFailure } from "../failure";

/** The repository a site is of. GitHub reads both names ignoring case. */
export interface Repository {
  readonly owner: string;
  readonly name: string;
}

export const repositoryName = ({ owner, name }: Repository): string => `${owner}/${name}`;

export interface PagesSite {
  readonly maybeBuildType: Option.Option<"legacy" | "workflow">;
  readonly maybeSource: Option.Option<{ readonly branch: string; readonly path: string }>;
  readonly maybeDomain: Option.Option<string>;
  readonly maybeHttpsEnforced: Option.Option<boolean>;
  readonly maybeHttpsCertificateState: Option.Option<string>;
  readonly url: string;
}

export interface PagesBuild {
  readonly status: string;
  readonly commit: string;
  readonly maybeError: Option.Option<string>;
}

export interface TreeFile {
  readonly path: string;
  readonly sha: string;
}

/** A file of a new tree: one GitHub already has, by its blob, or text it makes the blob of. */
export type NewTreeFile = { readonly path: string; readonly sha: string } | { readonly path: string; readonly content: string };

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

const PinnedRepositoryIdentity = Schema.Struct({
  id: Schema.Number,
  name: Schema.String,
  full_name: Schema.String,
  owner: Schema.Struct({ id: Schema.Number, login: Schema.String }),
});

const BlobResponse = Schema.Struct({ sha: Schema.String, encoding: Schema.Literal("base64"), content: Schema.String });
/** GitHub wraps a blob's base64 in lines. */
const decodeBlobContent = Schema.decodeUnknownOption(Schema.Uint8ArrayFromBase64);

export interface OwnedRepository extends Repository {
  readonly repositoryId: string;
  readonly ownerId: string;
}

const SiteResponse = Schema.Struct({
  build_type: Schema.OptionFromOptionalNullOr(Schema.Literals(["legacy", "workflow"])),
  source: Schema.OptionFromOptionalNullOr(Schema.Struct({ branch: Schema.String, path: Schema.String })),
  cname: Schema.OptionFromOptionalNullOr(Schema.String),
  html_url: Schema.String,
  https_enforced: Schema.OptionFromOptionalNullOr(Schema.Boolean),
  https_certificate: Schema.OptionFromOptionalNullOr(Schema.Struct({ state: Schema.String })),
});

const BuildResponse = Schema.Struct({
  status: Schema.String,
  commit: Schema.String,
  error: Schema.Struct({ message: Schema.OptionFromNullOr(Schema.String) }),
});

const buildOf = ({ status, commit, error }: typeof BuildResponse.Type): PagesBuild => ({ status, commit, maybeError: error.message });

const RefResponse = Schema.Struct({ object: Sha });
const CommitResponse = Schema.Struct({ tree: Sha });
const TreeResponse = Schema.Struct({
  sha: Schema.String,
  truncated: Schema.Boolean,
  tree: Schema.Array(Schema.Struct({ path: Schema.String, type: Schema.String, sha: Schema.String })),
});
/** A new tree as GitHub answers it: its top-level entries, a folder's as a tree of its own. */
const CreatedTreeResponse = Schema.Struct({
  sha: Schema.String,
  tree: Schema.Array(Schema.Struct({ path: Schema.String, type: Schema.String, sha: Schema.String })),
});
const RepositoriesResponse = Schema.Array(Schema.Struct({ name: Schema.String, owner: Schema.Struct({ login: Schema.String }), has_pages: Schema.Boolean }));

const REPOSITORIES_PAGE = 100;
/** How many of a site's builds GitHub lists at most in one answer. */
const BUILDS_PAGE = 100;

/** A change of a site's domain as GitHub takes it: null for none. */
const encodeDomain = Schema.encodeSync(Schema.Struct({ cname: Schema.OptionFromNullOr(Schema.String) }));

/** One answer of GitHub's, its body read once. */
interface Answer {
  readonly status: number;
  readonly text: string;
}

/** GitHub's own reason, which names the missing permission or scope when that is the cause. */
const reasonOf = ({ text }: Answer): string =>
  Option.match(Schema.decodeUnknownOption(ErrorBody)(text), { onNone: () => "no reason given", onSome: ({ message }) => message });

/** How long to wait before asking again, or none when the answer isn't a throttle (https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api). */
function throttleWait(response: HttpClientResponse.HttpClientResponse, answer: Answer): Option.Option<Duration.Duration> {
  if (answer.status !== 403 && answer.status !== 429) return Option.none();
  const numberIn = (header: string) => pipe(Headers.get(response.headers, header), Option.map(Number), Option.filter(Number.isFinite));
  const maybeRetryAfter = Option.filter(numberIn("retry-after"), (seconds) => seconds > 0);
  if (Option.isSome(maybeRetryAfter)) return Option.some(Duration.seconds(maybeRetryAfter.value));
  if (Option.contains(Headers.get(response.headers, "x-ratelimit-remaining"), "0")) {
    return Option.some(
      Option.match(numberIn("x-ratelimit-reset"), {
        onNone: () => DEFAULT_THROTTLE_WAIT,
        onSome: (reset) => Duration.millis(Math.max(reset * 1000 - Date.now(), 1000)),
      }),
    );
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
    private readonly input: { readonly apiUrl: string; readonly accessToken: string; readonly maybeOwnedRepository: Option.Option<OwnedRepository> },
  ) {}

  /** The site, or none when the repository has no GitHub Pages site (or the account can't see the repository). */
  *site(repository: Repository): Effect.fn.Return<Option.Option<PagesSite>, GitHubFailure> {
    const path = this.path(repository, "pages");
    const answer = yield* this.send(HttpClientRequest.get(path));
    if (answer.status === 404) return Option.none();
    const site = yield* this.decode({ answer, path, schema: SiteResponse, expected: 200 });
    return Option.some({
      maybeBuildType: site.build_type,
      maybeSource: site.source,
      maybeDomain: site.cname,
      maybeHttpsEnforced: site.https_enforced,
      maybeHttpsCertificateState: Option.map(site.https_certificate, ({ state }) => state),
      url: site.html_url,
    });
  }

  /** Makes the repository's site, served from `branch` at `path`. */
  *createSite(input: { readonly repository: Repository; readonly branch: string; readonly path: string }): Effect.fn.Return<void, GitHubFailure> {
    const path = this.path(input.repository, "pages");
    const answer = yield* this.send(this.withBody(HttpClientRequest.post(path), { build_type: "legacy", source: { branch: input.branch, path: input.path } }));
    // 409: the site exists, which is what was asked for; the caller reads it back.
    if (answer.status !== 201 && answer.status !== 409) return yield* this.refusal({ answer, what: `POST ${path}` });
  }

  /** Updates GitHub Pages settings in one PUT request, sending only the fields being changed or preserved. */
  *updateSite(input: {
    readonly repository: Repository;
    readonly maybeSource: Option.Option<{ readonly branch: string; readonly path: string }>;
    readonly maybeDomainChange: Option.Option<Option.Option<string>>;
    readonly maybeHttpsEnforced: Option.Option<boolean>;
  }): Effect.fn.Return<void, GitHubFailure> {
    const body = {
      ...Option.match(input.maybeDomainChange, {
        onNone: () => ({}),
        onSome: (maybeDomain) => encodeDomain({ cname: maybeDomain }),
      }),
      ...Option.match(input.maybeSource, {
        onNone: () => ({}),
        onSome: ({ branch, path }) => ({ build_type: "legacy" as const, source: { branch, path } }),
      }),
      ...Option.match(input.maybeHttpsEnforced, {
        onNone: () => ({}),
        onSome: (httpsEnforced) => ({ https_enforced: httpsEnforced }),
      }),
    };
    yield* this.changeSite(input.repository, body);
  }

  private *changeSite(repository: Repository, body: unknown): Effect.fn.Return<void, GitHubFailure> {
    const path = this.path(repository, "pages");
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
    const builds = yield* this.decode({ answer, path, schema: Schema.Array(BuildResponse), expected: 200 });
    return builds.map(buildOf);
  }

  /**
   * Reads `GET /repos/{owner}/{name}` without following redirects (so a renamed repository answers none) and returns
   * GitHub's lasting numeric IDs for the repository and its owner.
   */
  *repositoryByName(repository: Repository): Effect.fn.Return<Option.Option<OwnedRepository>, GitHubFailure> {
    const path = `repos/${encodeURIComponent(repository.owner)}/${encodeURIComponent(repository.name)}`;
    const answer = yield* this.send(HttpClientRequest.get(path));
    if (answer.status === 404 || (answer.status >= 300 && answer.status < 400)) return Option.none();
    const found = yield* this.decode({ answer, path, schema: PinnedRepositoryIdentity, expected: 200 });
    if (found.full_name.toLowerCase() !== repositoryName(repository).toLowerCase()) return Option.none();
    return Option.some({
      owner: found.owner.login.toLowerCase(),
      name: found.name.toLowerCase(),
      repositoryId: String(found.id),
      ownerId: String(found.owner.id),
    });
  }

  /**
   * Reads `GET /repositories/{id}` and returns the repository's current owner, name, and lasting numeric IDs, or none
   * when GitHub has no repository with that ID.
   */
  *repositoryById(repositoryId: string): Effect.fn.Return<Option.Option<OwnedRepository>, GitHubFailure> {
    const path = `repositories/${encodeURIComponent(repositoryId)}`;
    const answer = yield* this.send(HttpClientRequest.get(path));
    if (answer.status === 404 || (answer.status >= 300 && answer.status < 400)) return Option.none();
    const found = yield* this.decode({ answer, path, schema: RepositoryIdentity, expected: 200 });
    if (String(found.id) !== repositoryId) return Option.none();
    return Option.some({
      owner: found.owner.login.toLowerCase(),
      name: found.name.toLowerCase(),
      repositoryId: String(found.id),
      ownerId: String(found.owner.id),
    });
  }

  /**
   * This account's API, addressing only `owned` and checking before every request that GitHub's repository and owner
   * still have those numbers, so a repository moved or recreated meanwhile is never written.
   */
  pinnedTo(owned: OwnedRepository): GitHub {
    return new GitHub(this.client, { ...this.input, maybeOwnedRepository: Option.some(owned) });
  }

  /** The commit a branch is at, or none when there is no such branch. */
  *branchHead(input: { readonly repository: Repository; readonly branch: string }): Effect.fn.Return<Option.Option<string>, GitHubFailure> {
    const path = this.path(input.repository, `git/ref/heads/${input.branch}`);
    const answer = yield* this.send(HttpClientRequest.get(path));
    if (answer.status === 404) return Option.none();
    const { object } = yield* this.decode({ answer, path, schema: RefResponse, expected: 200 });
    return Option.some(object.sha);
  }

  *commitTree(input: { readonly repository: Repository; readonly commit: string }): Effect.fn.Return<string, GitHubFailure> {
    const path = this.path(input.repository, `git/commits/${input.commit}`);
    const { tree } = yield* this.decode({ answer: yield* this.send(HttpClientRequest.get(path)), path, schema: CommitResponse, expected: 200 });
    return tree.sha;
  }

  /** Every file of a tree; `complete` is false when GitHub shortened the list, as it does past 100,000 entries or 7 MB. */
  *treeFiles(input: {
    readonly repository: Repository;
    readonly tree: string;
  }): Effect.fn.Return<{ readonly files: ReadonlyArray<TreeFile>; readonly complete: boolean }, GitHubFailure> {
    const path = this.path(input.repository, `git/trees/${input.tree}?recursive=1`);
    const tree = yield* this.decode({ answer: yield* this.send(HttpClientRequest.get(path)), path, schema: TreeResponse, expected: 200 });
    return { files: tree.tree.filter(({ type }) => type === "blob").map(({ path: file, sha }) => ({ path: file, sha })), complete: !tree.truncated };
  }

  *createBlob(input: { readonly repository: Repository; readonly base64: string }): Effect.fn.Return<string, GitHubFailure> {
    const path = this.path(input.repository, "git/blobs");
    const answer = yield* this.send(this.withBody(HttpClientRequest.post(path), { content: input.base64, encoding: "base64" }));
    return (yield* this.decode({ answer, path, schema: Sha, expected: 201 })).sha;
  }

  /** A blob's bytes, or none when the repository has no such blob. */
  *blob(input: { readonly repository: Repository; readonly sha: string }): Effect.fn.Return<Option.Option<Uint8Array>, GitHubFailure> {
    const path = this.path(input.repository, `git/blobs/${input.sha}`);
    const answer = yield* this.send(HttpClientRequest.get(path));
    if (answer.status === 404 || answer.status === 422) return Option.none();
    const found = yield* this.decode({ answer, path, schema: BlobResponse, expected: 200 });
    const maybeBytes = decodeBlobContent(found.content.replaceAll("\n", ""));
    if (found.sha !== input.sha || Option.isNone(maybeBytes)) return yield* gitHubFailure(`GitHub's answer to ${path} isn't the blob asked for`);
    return maybeBytes;
  }

  /** A tree of exactly `files`: no `base_tree`, so a file left out isn't in it. */
  *createTree(input: { readonly repository: Repository; readonly files: ReadonlyArray<NewTreeFile> }): Effect.fn.Return<string, GitHubFailure> {
    const made = yield* this.createTreeOf(input);
    if (made.status === "refused") return yield* gitHubFailure(`GitHub refused the tree: ${made.reason}`);
    return made.tree.sha;
  }

  /**
   * A tree of exactly `files`, with the blob GitHub answers for each top-level file; `refused` when GitHub refuses
   * the tree (HTTP 422), as it does a file whose `sha` is no blob it has.
   */
  *createTreeOf(input: {
    readonly repository: Repository;
    readonly files: ReadonlyArray<NewTreeFile>;
  }): Effect.fn.Return<
    | { readonly status: "made"; readonly tree: { readonly sha: string; readonly files: ReadonlyArray<TreeFile> } }
    | { readonly status: "refused"; readonly reason: string },
    GitHubFailure
  > {
    const path = this.path(input.repository, "git/trees");
    const tree = input.files.map((file) => ({ mode: "100644", type: "blob", ...file }));
    const answer = yield* this.send(this.withBody(HttpClientRequest.post(path), { tree }));
    if (answer.status === 422) return { status: "refused", reason: reasonOf(answer) };
    const made = yield* this.decode({ answer, path, schema: CreatedTreeResponse, expected: 201 });
    const files = made.tree.filter(({ type }) => type === "blob").map(({ path: file, sha }) => ({ path: file, sha }));
    return { status: "made", tree: { sha: made.sha, files } };
  }

  *createCommit(input: {
    readonly repository: Repository;
    readonly message: string;
    readonly tree: string;
    readonly maybeParent: Option.Option<string>;
  }): Effect.fn.Return<string, GitHubFailure> {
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
  *moveBranch(input: {
    readonly repository: Repository;
    readonly branch: string;
    readonly commit: string;
    readonly maybeFrom: Option.Option<string>;
  }): Effect.fn.Return<boolean, GitHubFailure> {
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
      if (!Equal.equals(maybeNow, input.maybeFrom)) return false;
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
      const repositories = yield* this.decode({ answer, path, schema: RepositoriesResponse, expected: 200 });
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
  private path({ owner, name }: Repository, rest: string): string {
    const target = Option.getOrElse(this.input.maybeOwnedRepository, () => ({ owner, name }));
    return `repos/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.name)}/${rest}`;
  }

  private withBody(request: HttpClientRequest.HttpClientRequest, body: unknown): HttpClientRequest.HttpClientRequest {
    return HttpClientRequest.bodyJsonUnsafe(request, body);
  }

  /** Sends one request, waiting out GitHub's throttling a few times. Any other answer is the caller's to read. */
  private *send(request: HttpClientRequest.HttpClientRequest): Effect.fn.Return<Answer, GitHubFailure> {
    const what = `${request.method} ${request.url}`;
    for (let retries = 0; ; retries += 1) {
      const { maybeOwnedRepository } = this.input;
      if (Option.isSome(maybeOwnedRepository)) yield* this.verifyOwner(maybeOwnedRepository.value);
      const { response, answer } = yield* this.request(request);
      const maybeWait = throttleWait(response, answer);
      if (Option.isNone(maybeWait)) return answer;
      if (retries >= THROTTLED_RETRIES || Duration.toMillis(maybeWait.value) > Duration.toMillis(LONGEST_THROTTLE_WAIT)) {
        return yield* gitHubFailure(
          `GitHub is limiting this account's requests (${what}): ${reasonOf(answer)}; try again in ${Duration.format(maybeWait.value)}`,
        );
      }
      yield* Effect.sleep(maybeWait.value);
    }
  }

  /** Recheck the signed owner and repository before each Pages or Git Data request, including after throttling. */
  private *verifyOwner(owned: OwnedRepository): Effect.fn.Return<void, GitHubFailure> {
    const path = `repositories/${owned.repositoryId}`;
    const { answer } = yield* this.request(HttpClientRequest.get(path));
    const repository = yield* this.decode({ answer, path, schema: RepositoryIdentity, expected: 200 });
    if (
      String(repository.id) !== owned.repositoryId ||
      String(repository.owner.id) !== owned.ownerId ||
      repository.owner.login.toLowerCase() !== owned.owner ||
      repository.name.toLowerCase() !== owned.name
    ) {
      return yield* gitHubFailure("GitHub's repository or owner no longer matches the verified Pages deploy");
    }
  }

  private *request(
    request: HttpClientRequest.HttpClientRequest,
  ): Effect.fn.Return<{ readonly response: HttpClientResponse.HttpClientResponse; readonly answer: Answer }, GitHubFailure> {
    const what = `${request.method} ${request.url}`;
    const authorized = pipe(
      request,
      HttpClientRequest.prependUrl(`${this.input.apiUrl}/`),
      HttpClientRequest.bearerToken(this.input.accessToken),
      HttpClientRequest.setHeaders({
        accept: "application/vnd.github+json",
        "x-github-api-version": GITHUB_API_VERSION,
        "user-agent": "jive-connector-static-site-host-github-pages",
      }),
    );
    const response = yield* pipe(
      this.client.execute(authorized),
      // Only the failure's kind: the HTTP client's own text quotes the request.
      Effect.mapError((error) => gitHubFailure(`GitHub can't be reached (${what}): ${error.reason._tag}`)),
    );
    if (response.status === SIGN_IN_REFUSED_STATUS) return yield* refusedToken(what);
    const text = yield* pipe(
      response.text,
      Effect.mapError(() => gitHubFailure(`GitHub's answer to ${what} ended early`)),
    );
    return { response, answer: { status: response.status, text } };
  }

  private *decode<S extends Schema.Top & { readonly DecodingServices: never }>(input: {
    readonly answer: Answer;
    readonly path: string;
    readonly schema: S;
    readonly expected: 200 | 201;
  }): Effect.fn.Return<S["Type"], GitHubFailure> {
    const { answer, path } = input;
    if (answer.status !== input.expected) return yield* this.refusal({ answer, what: path });
    const maybeBody = Option.liftThrowable((value: string): unknown => JSON.parse(value))(answer.text);
    if (Option.isNone(maybeBody)) return yield* gitHubFailure(`GitHub answered ${path} with a body that isn't JSON`);
    return yield* pipe(
      Schema.decodeUnknownEffect(input.schema)(maybeBody.value),
      Effect.mapError((error) => gitHubFailure(`GitHub's answer to ${path} isn't in the shape this connector reads: ${formatIssue(error.issue)}`)),
    );
  }

  private *refusal(input: { readonly answer: Answer; readonly what: string }): Effect.fn.Return<never, GitHubFailure> {
    return yield* gitHubFailure(`GitHub answered ${input.what} with HTTP ${input.answer.status}: ${reasonOf(input.answer)}`);
  }
}
