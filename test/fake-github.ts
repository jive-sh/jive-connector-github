import { Array as Arr, Option, Record, Result, Schema, pipe } from "effect";
import { Base64Url } from "effect/encoding";
import { OAUTH_CLIENT_SECRET } from "../src/oauth-app";
import { gitBlobSha } from "./fake-github-pages";
import { bodyOf, empty, json, segmentsOf, type Segments } from "./json";

/**
 * GitHub as this connector sees it, served on this machine: every address it calls, answering in the shapes GitHub
 * answered on 2026-11-30 (GET /repos, /orgs, /rules/branches, /rulesets, /tarball, and the free plan's 403) and on
 * 2026-12-10 (GET .../commits/{ref}/check-runs, its 422 for a ref that names no commit, and a renamed repository's 301),
 * and for what nobody may call in a test (creating, protecting, the OAuth exchange, pull requests) in the shapes its API
 * documents.
 */

export const CODE = "one-time-code";
export const VERIFIER = "v".repeat(43);
export const REDIRECT = "http://127.0.0.1:50000/callback";
const CLIENT_ID = "178c6fc778ccc68e1d6a";
const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
export const DEVICE_CODE = "d".repeat(40);
export const SSH_DEVICE_CODE = "ssh-device-code";
export const SSH_TOKEN = "temporary-ssh-key-token";
const SSH_SCOPES = "write:public_key write:ssh_signing_key";
export const USER_CODE = "ABCD-2345";
export const SOURCE_HEAD = "a".repeat(40);
export const SOURCE_COMMIT = "b".repeat(40);
const UPGRADE = { message: "Upgrade to GitHub Pro or make this repository public to enable this feature.", status: "403" };

export interface FakeRuleset extends Omit<typeof NewRuleset.Type, "bypass_actors"> {
  readonly id: number;
  /** None when GitHub hides them from who asks. */
  readonly maybeBypassActors: Option.Option<ReadonlyArray<unknown>>;
}

interface Enabled {
  readonly enabled: boolean;
}

export interface FakePages {
  readonly build_type: "legacy" | "workflow";
  readonly source: { readonly branch: string; readonly path: string };
  readonly maybeDomain: Option.Option<string>;
  readonly maybeHttpsEnforced: Option.Option<boolean>;
  readonly maybeHttpsCertificateState: Option.Option<string>;
}

export interface FakePagesBuild {
  readonly status: string;
  readonly commit: string;
  readonly maybeError: Option.Option<string>;
}

export interface FakeRepository {
  id: number;
  owner: string;
  name: string;
  visibility: string;
  default_branch: string;
  archived: boolean;
  ownerId: number;
  rulesets: ReadonlyArray<FakeRuleset>;
  recentCommits: ReadonlyArray<unknown>;
  maybeCommitsRefusal: Option.Option<{ readonly status: number; readonly message: string }>;
  maybeClassic: Option.Option<{ readonly enforce_admins: Enabled; readonly allow_force_pushes: Enabled; readonly allow_deletions: Enabled }>;
  maybeGhPagesHead: Option.Option<string>;
  maybePages: Option.Option<FakePages>;
  pagesBuilds: Array<FakePagesBuild>;
}

export interface FakeCheckRun {
  readonly id: number;
  readonly name: string;
  readonly status: string;
  readonly maybeConclusion: Option.Option<string>;
  readonly maybeTitle: Option.Option<string>;
  readonly maybeSummary: Option.Option<string>;
  /** Its commit, or none for the ref it is listed under. */
  readonly maybeHeadSha: Option.Option<string>;
}

/** A completed check run, which a test spreads before what differs. */
export const CHECK_RUN: FakeCheckRun = {
  id: 1,
  name: "build",
  status: "completed",
  maybeConclusion: Option.some("success"),
  maybeTitle: Option.none(),
  maybeSummary: Option.none(),
  maybeHeadSha: Option.none(),
};

/** A file changed by a pull request, as a test sets it. */
export interface FakePullRequestFile {
  readonly filename: string;
  readonly status: "added" | "removed" | "modified" | "renamed" | "copied" | "changed" | "unchanged";
  readonly additions: number;
  readonly deletions: number;
  readonly changes: number;
  readonly maybePatch: Option.Option<string>;
  readonly maybePreviousFilename: Option.Option<string>;
}

/** A pull request as a test sets it. The head can belong to a different owner's fork or a fork of the same owner. */
export interface FakePullRequest {
  readonly number: number;
  readonly owner: string;
  readonly name: string;
  state: "open" | "closed";
  merged: boolean;
  title: string;
  maybeBody: Option.Option<string>;
  readonly draft: boolean;
  readonly head: string;
  headSha: string;
  /** None for a branch of the repository itself. */
  readonly maybeHeadOwner: Option.Option<string>;
  readonly maybeHeadRepository: Option.Option<string>;
  readonly base: string;
  readonly maybeAuthor: Option.Option<string>;
  readonly labels: ReadonlyArray<string>;
  files: Array<FakePullRequestFile>;
  /** Overrides `changed_files` in single-PR reads when set, to test truncation or drift. */
  readonly maybeChangedFiles: Option.Option<number>;
}

/** An open pull request of acme/site, which a test spreads before what differs. */
export const PULL_REQUEST: FakePullRequest = {
  number: 1,
  owner: "acme",
  name: "site",
  state: "open",
  merged: false,
  title: "Fix links",
  maybeBody: Option.none(),
  draft: false,
  head: "fix-links",
  headSha: "e".repeat(40),
  maybeHeadOwner: Option.none(),
  maybeHeadRepository: Option.none(),
  base: "main",
  maybeAuthor: Option.some("Person"),
  labels: [],
  files: [],
  maybeChangedFiles: Option.none(),
};

export const MERGE_COMMIT = "9".repeat(40);

export interface FakeInstallation {
  readonly id: number;
  readonly owner: string;
  readonly ownerType: "Organization" | "User";
  permissions: Readonly<Record<string, string>>;
  maybeSuspendedAt: Option.Option<string>;
}

export interface Seen {
  readonly method: string;
  readonly path: string;
  /** The query string, `?` included, or "" for none. */
  readonly query: string;
  readonly maybeAuthorization: Option.Option<string>;
  readonly maybeIfNoneMatch: Option.Option<string>;
  readonly body: string;
}

const NewInstallationToken = Schema.Struct({
  repositories: Schema.OptionFromOptionalKey(Schema.Array(Schema.String)),
  permissions: Schema.OptionFromOptionalKey(Schema.Record(Schema.String, Schema.String)),
});
const NewRepository = Schema.Struct({ name: Schema.String, visibility: Schema.String });
const ChangedRepository = Schema.Struct({ name: Schema.OptionFromOptionalKey(Schema.String), visibility: Schema.OptionFromOptionalKey(Schema.String) });
const NewRuleset = Schema.Struct({
  target: Schema.String,
  enforcement: Schema.String,
  bypass_actors: Schema.Array(Schema.Unknown),
  conditions: Schema.Struct({ ref_name: Schema.Struct({ include: Schema.Array(Schema.String), exclude: Schema.Array(Schema.String) }) }),
  rules: Schema.Array(Schema.Struct({ type: Schema.String })),
});
const NewPullRequest = Schema.Struct({ title: Schema.String, body: Schema.String, head: Schema.String, base: Schema.String, draft: Schema.Boolean });
const PagesSource = Schema.Struct({ branch: Schema.String, path: Schema.String });
const NewPages = Schema.Struct({ build_type: Schema.Literals(["legacy", "workflow"]), source: PagesSource });
const ChangedPages = Schema.Struct({
  build_type: Schema.OptionFromOptionalKey(Schema.Literals(["legacy", "workflow"])),
  source: Schema.OptionFromOptionalKey(PagesSource),
  cname: Schema.OptionFromOptionalKey(Schema.OptionFromNullOr(Schema.String)),
  https_enforced: Schema.OptionFromOptionalKey(Schema.Boolean),
});
const NewRef = Schema.Struct({ ref: Schema.String, sha: Schema.String });
const NewBlob = Schema.Struct({ content: Schema.String, encoding: Schema.Literal("base64") });
const NewTree = Schema.Struct({
  tree: Schema.Array(
    Schema.Struct({ path: Schema.String, sha: Schema.OptionFromOptionalKey(Schema.String), content: Schema.OptionFromOptionalKey(Schema.String) }),
  ),
});
const NewCommit = Schema.Struct({ tree: Schema.String });
const MovedRef = Schema.Struct({ sha: Schema.String, force: Schema.Literal(false) });
/** The commit every new commit is answered as. */
export const COMMIT = "2".repeat(40);
const ChangedPullRequest = Schema.Struct({
  title: Schema.OptionFromOptionalKey(Schema.String),
  body: Schema.OptionFromOptionalKey(Schema.String),
  state: Schema.OptionFromOptionalKey(Schema.Literals(["open", "closed"])),
});
const NewComment = Schema.Struct({ body: Schema.String });
const MergePullRequest = Schema.Struct({
  sha: Schema.OptionFromOptionalKey(Schema.String),
  merge_method: Schema.OptionFromOptionalKey(Schema.Literals(["merge", "squash", "rebase"])),
  commit_title: Schema.OptionFromOptionalKey(Schema.String),
  commit_message: Schema.OptionFromOptionalKey(Schema.String),
});
const Dispatch = Schema.Struct({ return_run_details: Schema.Boolean });
const Ended = Schema.Struct({ access_token: Schema.String });
const NewSshKey = Schema.Struct({ title: Schema.String, key: Schema.String });
const Query = Schema.Struct({ query: Schema.String });
const FindBranch = Schema.Struct({ variables: Schema.Struct({ repository: Schema.String, branch: Schema.String }) });
const MakeCommit = Schema.Struct({
  variables: Schema.Struct({
    input: Schema.Struct({
      branch: Schema.Struct({ id: Schema.String }),
      expectedHeadOid: Schema.String,
      fileChanges: Schema.Struct({
        additions: Schema.OptionFromOptionalKey(Schema.Array(Schema.Struct({ path: Schema.String }))),
        deletions: Schema.OptionFromOptionalKey(Schema.Array(Schema.Struct({ path: Schema.String }))),
      }),
    }),
  }),
});

const notFound = () => json({ message: "Not Found", status: "404" }, 404);

/** The page of `items` a request asks for, 30 at a time unless it says otherwise. */
const pageOf = <A>(items: ReadonlyArray<A>, query: URLSearchParams): ReadonlyArray<A> => {
  const numberOf = (name: string, otherwise: number) => Option.match(Option.fromNullOr(query.get(name)), { onNone: () => otherwise, onSome: Number });
  const size = Math.min(numberOf("per_page", 30), 100);
  const from = (numberOf("page", 1) - 1) * size;
  return items.slice(from, from + size);
};

export class FakeGitHub {
  seen: Array<Seen> = [];
  repositories: Array<FakeRepository> = [];
  /** Old name to the repository it became. */
  renamed = new Map<string, string>();
  /** The redirect an old name answers: 301, as GitHub answered a renamed repository's old name; tests also try 307. */
  renamedStatus: 301 | 307 = 301;
  /** A name GitHub answers with another repository, without a redirect. */
  answeredAs = new Map<string, FakeRepository>();
  /** A number GitHub answers with another repository. */
  numberedAs = new Map<string, FakeRepository>();
  /** Lists rules of rulesets that aren't enforced, which GitHub says it doesn't. */
  listsInactiveRules = false;
  /** Each organization's plan, or none where GitHub doesn't show it. */
  plans = new Map<string, Option.Option<string>>([
    ["acme", Option.some("team")],
    ["freebies", Option.some("free")],
    ["quiet", Option.none()],
  ]);
  /** Numeric GitHub IDs for organizations in `plans`. */
  orgIds = new Map<string, number>([
    ["acme", 84],
    ["freebies", 85],
    ["quiet", 86],
  ]);
  organizationDefaultBranch = "main";
  grantedScope = "read:org,repo";
  expires = true;
  tokens = new Set<string>(["good-token"]);
  refreshTokens = new Set<string>();
  ended: Array<string> = [];
  /** Public key used to cryptographically verify RS256 GitHub App JWTs when set by a test. */
  maybeAppPublicKey: Option.Option<CryptoKey> = Option.none();
  expectedAppId = "4617825";
  lastVerifiedAppJwtIss: Option.Option<string> = Option.none();
  installations: Array<FakeInstallation> = [];
  /** Optional per-installation app ID & slug overrides (e.g., for testing custom GitHub Apps alongside jive-app). */
  installationAppMeta = new Map<number, { readonly appId: string; readonly appSlug: string }>();
  /** What `GET /repos/{owner}/{name}/compare/{before}...{after}` answers as `status`, by `before...after`; any other is 404. */
  compares = new Map<string, string>();
  /** Org events keyed by lowercase org login, plus optional ETag for conditional `If-None-Match` polling. */
  orgEvents = new Map<string, { readonly etag: string; readonly events: ReadonlyArray<unknown> }>();
  /** User received events keyed by lowercase user login, plus optional ETag for conditional `If-None-Match` polling. */
  userReceivedEvents = new Map<string, { readonly etag: string; readonly events: ReadonlyArray<unknown> }>();
  installationTokens = new Map<string, number>();
  installationTokenTtlMs = 3_600_000;
  /** Optional override for the next minted installation token string (e.g., to test connection-token leak guards). */
  maybeNextInstallationToken: Option.Option<string> = Option.none();
  /** Optional HTTP refusal for `POST /app/installations/{id}/access_tokens`. */
  maybeInstallationTokenRefusal: Option.Option<{ readonly status: number; readonly message: string }> = Option.none();
  /** What `DELETE /installation/token` answers instead of ending the token, when a test sets it. */
  maybeRevocationAnswer: Option.Option<() => Response> = Option.none();
  /** What GitHub answers every authenticated call with, whatever the call and however good its token. */
  maybeEveryCall: Option.Option<() => Response> = Option.none();
  userBroken = false;
  userId = 42;
  userLogin = "Person";
  /** Personal accounts other than `userLogin` that GitHub knows about on `/users/{login}/repos`. */
  users = new Set<string>();
  maybeOrgReposRefusal: Option.Option<{ readonly status: number; readonly message: string }> = Option.none();
  userKeys: Array<{ readonly id: number; readonly key: string }> = [];
  userSigningKeys: Array<{ readonly id: number; readonly key: string; readonly title: string }> = [];
  maybeUserKeysRefusal: Option.Option<{ readonly status: number; readonly message: string }> = Option.none();
  maybeUserSigningKeysRefusal: Option.Option<{ readonly status: number; readonly message: string }> = Option.none();
  deviceResult: "authorization_pending" | "slow_down" | "access_denied" | "expired_token" | "approved" = "authorization_pending";
  deviceVerificationUrl = "https://github.com/login/device";
  sshScope = "write:public_key,write:ssh_signing_key";
  sshApprover = { id: 42, login: "Person" };
  sshWriteStatus = 201;
  sshRevokeStatus = 204;
  private sshCodeIssued = false;
  private deviceCodeIssued = false;
  maybeRulesetRefusal: Option.Option<{ readonly status: number; readonly message: string }> = Option.none();
  rulesetIgnored = false;
  /** What GitHub answers every call about a repository but the read of the repository itself with. */
  maybeRepositoryRefusal: Option.Option<{ readonly status: number; readonly message: string }> = Option.none();
  archiveLocation = (owner: string, name: string, ref: string): string => `https://codeload.github.com/${owner}/${name}/legacy.tar.gz/${ref}?token=ARCHIVE`;
  /** Each ref's check runs, newest first as GitHub lists them, by `owner/name@ref`. A ref with none names no commit. */
  checkRuns = new Map<string, Array<FakeCheckRun>>();
  /** Changes a listed ref's runs once a listing's first page is answered, as runs starting during CI do. */
  afterFirstCheckRunPage: (runs: Array<FakeCheckRun>) => void = () => {};
  sourceHead = SOURCE_HEAD;
  /** The files of the default branch at `sourceHead`, which a commit's deletions must name. */
  sourcePaths = new Set<string>(["package.json", "bun.lock", "README.md"]);
  changeSourceHeadBeforeWrite = false;
  sourceCommitForbidden = false;
  createRace = false;
  pullRequests: Array<FakePullRequest> = [];
  /** The branches a pull request may be opened from, in every repository. */
  branches = new Set<string>(["main", "fix-links"]);
  /** Opens the asked pull request, then answers 422 as GitHub does to the second of two calls opening it at once. */
  pullRequestRace = false;
  /** The pull request GitHub answers a write with. */
  pullRequestWriteReply: (written: FakePullRequest) => FakePullRequest = (written) => written;
  /** Plain GitHub issues (not pull requests), so tests verify pullRequests.comment ignores them. */
  issues: Array<{ readonly owner: string; readonly name: string; readonly number: number }> = [];
  pullRequestComments: Array<{ readonly id: number; readonly owner: string; readonly name: string; readonly number: number; readonly body: string }> = [];
  maybeCommentRefusal: Option.Option<{ readonly status: number; readonly message: string }> = Option.none();
  maybeMergeRefusal: Option.Option<{ readonly status: number; readonly message: string }> = Option.none();
  maybeMergeReply: Option.Option<{ readonly sha: string; readonly merged: boolean }> = Option.none();
  changePullRequestHeadBeforeMerge = false;
  afterFirstPullRequestFilesPage: (pullRequest: FakePullRequest) => void = () => {};
  /** Every repository's blobs, trees and commits together, each by its own SHA-1 as git names it (a commit's is `COMMIT`). */
  readonly blobs = new Map<string, Uint8Array>();
  readonly trees = new Map<string, ReadonlyArray<{ readonly path: string; readonly sha: string }>>();
  readonly commits = new Map<string, string>();
  private next = 1;
  private readonly server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (request) => this.answer(request) });

  get address(): string {
    return this.server.url.origin;
  }

  stop(): void {
    this.server.stop(true).catch(() => {});
  }

  sourceWritable = true;

  /** Adds a public repository nothing protects. A test changes what it answers with to have another. */
  add({ owner, name }: { readonly owner: string; readonly name: string }): FakeRepository {
    const added: FakeRepository = {
      id: 1000 + this.repositories.length,
      owner,
      name,
      visibility: "public",
      default_branch: "main",
      archived: false,
      ownerId: Option.getOrElse(Option.fromUndefinedOr(this.orgIds.get(owner.toLowerCase())), () => 84),
      rulesets: [],
      recentCommits: [{ sha: this.sourceHead, commit: { verification: { verified: true, reason: "valid" } } }],
      maybeCommitsRefusal: Option.none(),
      maybeClassic: Option.none(),
      maybeGhPagesHead: Option.none(),
      maybePages: Option.none(),
      pagesBuilds: [],
    };
    this.repositories.push(added);
    return added;
  }

  requests(method: string): ReadonlyArray<string> {
    return this.seen.filter((one) => one.method === method).map((one) => one.path);
  }

  /** The JSON bodies of the requests sent with `method`. */
  bodies(method: string): ReadonlyArray<unknown> {
    return this.seen.filter((one) => one.method === method).map(({ body }): unknown => JSON.parse(body));
  }

  private issue(): Response {
    const token = `issued-token-${this.next}`;
    const refresh = `refresh-token-${this.next}`;
    this.next += 1;
    this.tokens.add(token);
    if (this.expires) this.refreshTokens.add(refresh);
    return json({
      access_token: token,
      token_type: "bearer",
      scope: this.grantedScope,
      ...(this.expires ? { expires_in: 28800, refresh_token: refresh, refresh_token_expires_in: 15897600 } : {}),
    });
  }

  private json(repository: FakeRepository) {
    return {
      id: repository.id,
      name: repository.name,
      full_name: `${repository.owner}/${repository.name}`,
      private: repository.visibility !== "public",
      visibility: repository.visibility,
      node_id: `repo-${repository.id}`,
      owner: { id: repository.ownerId, login: repository.owner, type: "Organization" },
      default_branch: repository.default_branch,
      html_url: `https://github.com/${repository.owner}/${repository.name}`,
      archived: repository.archived,
      permissions: { push: this.sourceWritable },
    };
  }

  private find(owner: string, name: string): Option.Option<FakeRepository> {
    return Arr.findFirst(this.repositories, (one) => one.owner.toLowerCase() === owner.toLowerCase() && one.name.toLowerCase() === name.toLowerCase());
  }

  private async answer(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const body = await request.text();
    const maybeAuthorization = Option.fromNullOr(request.headers.get("authorization"));
    const maybeIfNoneMatch = Option.fromNullOr(request.headers.get("if-none-match"));
    this.seen.push({ method: request.method, path: url.pathname, query: url.search, maybeAuthorization, maybeIfNoneMatch, body });
    if (request.method === "POST" && url.pathname === "/login/oauth/access_token") return this.oauth(new URLSearchParams(body));
    if (request.method === "POST" && url.pathname === "/login/device/code") {
      const form = new URLSearchParams(body);
      if (!form.has("client_id", CLIENT_ID) || form.has("client_secret")) return json({ error: "incorrect_client_credentials" }, 400);
      if (form.has("scope", SSH_SCOPES)) {
        this.sshCodeIssued = true;
        return json({ device_code: SSH_DEVICE_CODE, user_code: USER_CODE, verification_uri: this.deviceVerificationUrl, expires_in: 900, interval: 5 });
      }
      this.deviceCodeIssued = true;
      return json({ device_code: DEVICE_CODE, user_code: USER_CODE, verification_uri: this.deviceVerificationUrl, expires_in: 900, interval: 5 });
    }
    const path = segmentsOf(url.pathname.slice(1));
    if (
      (request.method === "GET" && (path.is(0, "orgs") || path.is(0, "users")) && path.is(2, "installation") && path.count === 3) ||
      (request.method === "GET" && path.is(0, "app") && path.is(1, "installations") && path.count === 3) ||
      (request.method === "POST" && path.is(0, "app") && path.is(1, "installations") && path.is(3, "access_tokens") && path.count === 4)
    ) {
      return await this.appApi(request.method, path, maybeAuthorization, body);
    }
    if (request.method === "DELETE" && path.is(0, "installation") && path.is(1, "token") && path.count === 2) {
      if (Option.isSome(this.maybeRevocationAnswer)) return this.maybeRevocationAnswer.value();
      const maybeBearer = Option.map(
        Option.filter(maybeAuthorization, (sent) => sent.startsWith("Bearer ")),
        (sent) => sent.slice("Bearer ".length),
      );
      if (Option.isNone(maybeBearer) || !this.installationTokens.has(maybeBearer.value)) {
        return json({ message: "Bad credentials", status: "401" }, 401);
      }
      this.installationTokens.delete(maybeBearer.value);
      this.tokens.delete(maybeBearer.value);
      this.ended.push(maybeBearer.value);
      return empty(204);
    }
    if (request.method === "DELETE" && path.is(0, "applications")) {
      if (
        !Option.contains(maybeAuthorization, `Basic ${btoa(`${CLIENT_ID}:${OAUTH_CLIENT_SECRET}`)}`) ||
        !Option.contains(Option.fromNullOr(request.headers.get("accept")), "application/vnd.github+json") ||
        !Option.contains(Option.fromNullOr(request.headers.get("content-type")), "application/json") ||
        !Option.contains(Option.fromNullOr(request.headers.get("user-agent")), "jive-connector") ||
        !path.is(1, CLIENT_ID) ||
        !path.is(2, "token") ||
        path.count !== 3
      )
        return json({ message: "Not Found" }, 404);
      const token = bodyOf(Ended, body).access_token;
      if (token === SSH_TOKEN && this.sshRevokeStatus !== 204) return json({ message: SSH_TOKEN }, this.sshRevokeStatus);
      if (!this.tokens.delete(token)) return json({ message: "Not Found" }, 404);
      this.ended.push(token);
      return empty(204);
    }
    if (Option.isSome(this.maybeEveryCall)) return this.maybeEveryCall.value();
    if (!Option.exists(maybeAuthorization, (sent) => this.tokens.has(sent.replace(/^Bearer /, ""))))
      return json({ message: "Bad credentials", status: "401" }, 401);
    const temporary = Option.contains(maybeAuthorization, `Bearer ${SSH_TOKEN}`);
    if (temporary && request.method === "GET" && url.pathname === "/user") return json(this.sshApprover);
    if (request.method === "POST" && (url.pathname === "/user/keys" || url.pathname === "/user/ssh_signing_keys")) {
      if (!temporary) return json({ message: "Missing SSH key permissions" }, 403);
      if (this.sshWriteStatus !== 201) return json({ message: SSH_TOKEN }, this.sshWriteStatus);
      const entry = { id: this.next++, ...bodyOf(NewSshKey, body) };
      if (url.pathname === "/user/keys") this.userKeys.push(entry);
      else this.userSigningKeys.push(entry);
      return json(entry, 201);
    }
    if (temporary) return json({ message: "Temporary token used outside SSH setup" }, 403);
    if (request.method === "GET" && path.is(0, "installation") && path.is(1, "repositories") && path.count === 2) {
      const bearer = Option.getOrElse(maybeAuthorization, () => "").replace(/^Bearer /, "");
      const maybeInstallationId = Option.fromUndefinedOr(this.installationTokens.get(bearer));
      const maybeInstallation = Option.flatMap(maybeInstallationId, (id) => Arr.findFirst(this.installations, (one) => one.id === id));
      if (Option.isNone(maybeInstallation)) return json({ message: "Resource not accessible by integration" }, 403);
      const owner = maybeInstallation.value.owner.toLowerCase();
      const repos = this.repositories.filter((one) => one.owner.toLowerCase() === owner).map((one) => this.json(one));
      return json({ total_count: repos.length, repositories: pageOf(repos, url.searchParams) });
    }
    if (request.method === "POST" && url.pathname === "/graphql") return this.source(body);
    return this.api(request.method, path, body, url.searchParams, maybeIfNoneMatch);
  }

  private async verifyAppJwt(maybeAuthorization: Option.Option<string>): Promise<Option.Option<string>> {
    if (Option.isNone(maybeAuthorization) || !maybeAuthorization.value.startsWith("Bearer ")) return Option.none();
    const jwt = maybeAuthorization.value.slice("Bearer ".length);
    const parts = jwt.split(".");
    if (parts.length !== 3) return Option.none();
    const maybeParts = Option.all([Arr.get(parts, 0), Arr.get(parts, 1), Arr.get(parts, 2)]);
    if (Option.isNone(maybeParts)) return Option.none();
    const [headerB64, payloadB64, signatureB64] = maybeParts.value;
    const headerDecoded = Base64Url.decode(headerB64);
    const payloadDecoded = Base64Url.decode(payloadB64);
    const signatureDecoded = Base64Url.decode(signatureB64);
    if (Result.isFailure(headerDecoded) || Result.isFailure(payloadDecoded) || Result.isFailure(signatureDecoded)) return Option.none();
    const maybeHeader = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ alg: Schema.Literal("RS256"), typ: Schema.Literal("JWT") })))(
      new TextDecoder().decode(headerDecoded.success),
    );
    const maybePayload = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ iss: Schema.String, iat: Schema.Number, exp: Schema.Number })))(
      new TextDecoder().decode(payloadDecoded.success),
    );
    if (Option.isNone(maybeHeader) || Option.isNone(maybePayload)) return Option.none();
    const nowSeconds = Math.floor(Date.now() / 1000);
    const allowedAppIds = new Set<string>([this.expectedAppId]);
    for (const meta of this.installationAppMeta.values()) {
      allowedAppIds.add(meta.appId);
    }
    if (!allowedAppIds.has(maybePayload.value.iss) || maybePayload.value.exp <= nowSeconds || maybePayload.value.exp - maybePayload.value.iat > 660) {
      return Option.none();
    }
    if (Option.isSome(this.maybeAppPublicKey)) {
      const signingInput = new TextEncoder().encode(`${headerB64}.${payloadB64}`);
      const sigBytes = new Uint8Array(new ArrayBuffer(signatureDecoded.success.byteLength));
      sigBytes.set(signatureDecoded.success);
      const ok = await crypto.subtle.verify({ name: "RSASSA-PKCS1-v1_5" }, this.maybeAppPublicKey.value, sigBytes, signingInput);
      if (!ok) return Option.none();
    }
    this.lastVerifiedAppJwtIss = Option.some(maybePayload.value.iss);
    return Option.some(maybePayload.value.iss);
  }

  private appIdOf(installationId: number): string {
    return Option.match(Option.fromUndefinedOr(this.installationAppMeta.get(installationId)), {
      onNone: () => this.expectedAppId,
      onSome: ({ appId }) => appId,
    });
  }

  private installationBody(inst: FakeInstallation): Readonly<Record<string, unknown>> {
    const maybeMeta = Option.fromUndefinedOr(this.installationAppMeta.get(inst.id));
    return {
      id: inst.id,
      account: { login: inst.owner, type: inst.ownerType },
      permissions: inst.permissions,
      suspended_at: inst.maybeSuspendedAt,
      ...Option.match(maybeMeta, { onNone: () => ({}), onSome: ({ appSlug }) => ({ app_slug: appSlug }) }),
    };
  }

  private async appApi(method: string, path: Segments, maybeAuthorization: Option.Option<string>, body: string): Promise<Response> {
    if (Option.isSome(this.maybeEveryCall)) return this.maybeEveryCall.value();
    const maybeIss = await this.verifyAppJwt(maybeAuthorization);
    if (Option.isNone(maybeIss)) {
      return json({ message: "A JSON web token could not be decoded", status: "401" }, 401);
    }
    const iss = maybeIss.value;
    if (method === "GET" && path.is(0, "app") && path.is(1, "installations") && path.count === 3) {
      const installationId = Number(path.at(2));
      const maybeInstallation = Arr.findFirst(this.installations, (one) => one.id === installationId && this.appIdOf(one.id) === iss);
      if (Option.isNone(maybeInstallation)) return notFound();
      return json(this.installationBody(maybeInstallation.value));
    }
    if (method === "GET" && (path.is(0, "orgs") || path.is(0, "users")) && path.is(2, "installation")) {
      const wantedType = path.is(0, "orgs") ? "Organization" : "User";
      const owner = path.at(1).toLowerCase();
      const maybeInstallation = Arr.findFirst(
        this.installations,
        (one) => one.ownerType === wantedType && one.owner.toLowerCase() === owner && this.appIdOf(one.id) === iss,
      );
      if (Option.isNone(maybeInstallation)) return notFound();
      return json(this.installationBody(maybeInstallation.value));
    }
    if (method === "POST" && path.is(0, "app") && path.is(1, "installations") && path.is(3, "access_tokens")) {
      if (Option.isSome(this.maybeInstallationTokenRefusal)) {
        return json({ message: this.maybeInstallationTokenRefusal.value.message }, this.maybeInstallationTokenRefusal.value.status);
      }
      const installationId = Number(path.at(2));
      const maybeInstallation = Arr.findFirst(this.installations, (one) => one.id === installationId && this.appIdOf(one.id) === iss);
      if (Option.isNone(maybeInstallation)) return notFound();
      const inst = maybeInstallation.value;
      const requested = body.trim().length > 0 ? bodyOf(NewInstallationToken, body) : { repositories: Option.none(), permissions: Option.none() };
      const token = Option.match(this.maybeNextInstallationToken, {
        onNone: () => {
          const issuedToken = `ghs_installation-token-${this.next}`;
          this.next += 1;
          return issuedToken;
        },
        onSome: (forced) => {
          this.maybeNextInstallationToken = Option.none();
          return forced;
        },
      });
      this.tokens.add(token);
      this.installationTokens.set(token, inst.id);
      const expiresAt = new Date(Date.now() + this.installationTokenTtlMs).toISOString();
      const permissions = Option.getOrElse(requested.permissions, () => inst.permissions);
      return json({ token, expires_at: expiresAt, permissions }, 201);
    }
    return notFound();
  }

  private source(body: string): Response {
    if (bodyOf(Query, body).query.startsWith("query JiveSourceBranch")) {
      const asked = bodyOf(FindBranch, body).variables;
      const maybeNode = pipe(
        Arr.findFirst(this.repositories, ({ id }) => `repo-${id}` === asked.repository),
        Option.filter((repository) => asked.branch === `refs/heads/${repository.default_branch}`),
        Option.map((repository) => ({
          id: `repo-${repository.id}`,
          ref: {
            id: `branch-${repository.id}`,
            name: repository.default_branch,
            prefix: "refs/heads/",
            target: { oid: this.sourceHead },
          },
        })),
      );
      return json({ data: { node: maybeNode } });
    }
    const { input } = bodyOf(MakeCommit, body).variables;
    if (!this.repositories.some(({ id }) => input.branch.id === `branch-${id}`)) return json({ errors: [{ message: "branch missing" }] });
    if (this.changeSourceHeadBeforeWrite) this.sourceHead = "c".repeat(40);
    const refused = (type: string, message: string) =>
      json({
        data: { createCommitOnBranch: Option.none() },
        errors: [{ type, message, path: ["createCommitOnBranch"], locations: [{ line: 2, column: 3 }] }],
      });
    if (this.sourceCommitForbidden) return refused("FORBIDDEN", "Protected branch rules prevent this commit.");
    if (input.expectedHeadOid !== this.sourceHead)
      return refused("STALE_DATA", `Expected branch to point to "${input.expectedHeadOid}" but it did not. Pull and try again.`);
    const deleted = Option.getOrElse(input.fileChanges.deletions, () => []).map(({ path }) => path);
    // GitHub's docs: a deletion's path "is required to exist", or the commit is aborted with an error. Its words are from
    // a reported answer (refined-github#7312), which shows no error type, so this one has none.
    if (deleted.some((path) => !this.sourcePaths.has(path)))
      return json({
        data: { createCommitOnBranch: Option.none() },
        errors: [
          {
            message: `A path was requested for deletion which does not exist as of commit oid \`${this.sourceHead}\``,
            path: ["createCommitOnBranch"],
            locations: [{ line: 2, column: 3 }],
          },
        ],
      });
    for (const path of deleted) this.sourcePaths.delete(path);
    for (const { path } of Option.getOrElse(input.fileChanges.additions, () => [])) this.sourcePaths.add(path);
    this.sourceHead = SOURCE_COMMIT;
    return json({ data: { createCommitOnBranch: { commit: { oid: SOURCE_COMMIT } } } });
  }

  private oauth(form: URLSearchParams): Response {
    if (!form.has("client_id", CLIENT_ID)) return json({ error: "incorrect_client_credentials" });
    if (form.has("grant_type", DEVICE_GRANT)) {
      if (this.sshCodeIssued && form.has("device_code", SSH_DEVICE_CODE) && !form.has("client_secret")) {
        if (this.deviceResult === "slow_down") return json({ error: "slow_down", interval: 10 });
        if (this.deviceResult !== "approved") return json({ error: this.deviceResult });
        this.sshCodeIssued = false;
        this.tokens.add(SSH_TOKEN);
        return json({ access_token: SSH_TOKEN, token_type: "bearer", scope: this.sshScope });
      }
      if (form.has("client_secret") || !this.deviceCodeIssued || !form.has("device_code", DEVICE_CODE)) return json({ error: "incorrect_device_code" });
      if (this.deviceResult !== "approved") return json({ error: this.deviceResult });
      this.deviceCodeIssued = false;
      return this.issue();
    }
    if (!form.has("client_secret")) return json({ error: "incorrect_client_credentials" });
    if (form.has("grant_type", "refresh_token")) {
      // Single use, as GitHub's are: the token a refresh token came with stops working with it.
      const maybeUsed = Option.filter(Option.fromNullOr(form.get("refresh_token")), (used) => this.refreshTokens.delete(used));
      if (Option.isNone(maybeUsed)) return json({ error: "bad_refresh_token" });
      this.tokens.delete(maybeUsed.value.replace("refresh", "issued"));
      return this.issue();
    }
    if (!form.has("code", CODE) || !form.has("code_verifier", VERIFIER) || !form.has("redirect_uri", REDIRECT)) return json({ error: "bad_verification_code" });
    return this.issue();
  }

  private api(method: string, path: Segments, body: string, query: URLSearchParams, maybeIfNoneMatch: Option.Option<string>): Response {
    if (path.is(0, "user")) {
      if (path.count === 2 && method === "GET" && /^[1-9][0-9]*$/.test(path.at(1))) {
        const numericId = path.at(1);
        if (numericId === String(this.userId)) return json({ id: this.userId, login: this.userLogin });
        const maybeOrg = Arr.findFirst([...this.orgIds], ([, id]) => String(id) === numericId);
        if (Option.isSome(maybeOrg)) {
          const [login, id] = maybeOrg.value;
          return json({ id, login });
        }
        return notFound();
      }
      if (path.is(1, "orgs"))
        return json(
          pageOf(
            [...this.plans.keys()].map((login) => ({ login })),
            query,
          ),
        );
      if (path.is(1, "repos") && method === "GET") {
        const owned = query.has("affiliation", "owner")
          ? this.repositories.filter((one) => one.owner.toLowerCase() === this.userLogin.toLowerCase())
          : this.repositories;
        return json(
          pageOf(
            owned.map((one) => this.json(one)),
            query,
          ),
        );
      }
      return this.userBroken ? json({ message: "Server Error" }, 500) : json({ id: this.userId, login: this.userLogin });
    }
    if (path.is(0, "users") && method === "GET") {
      if (path.count === 2) {
        const target = path.at(1).toLowerCase();
        if (target === this.userLogin.toLowerCase()) return json({ id: this.userId, login: this.userLogin });
        const maybeKnown = Arr.findFirst([...this.users], (login) => login.toLowerCase() === target);
        if (Option.isSome(maybeKnown)) return json({ id: 99, login: maybeKnown.value });
        return notFound();
      }
      if (path.is(2, "repos")) {
        const target = path.at(1).toLowerCase();
        const isKnownUser = target === this.userLogin.toLowerCase() || [...this.users].some((login) => login.toLowerCase() === target);
        if (!isKnownUser) return notFound();
        return json(
          pageOf(
            this.repositories.filter((one) => one.owner.toLowerCase() === target && one.visibility === "public").map((one) => this.json(one)),
            query,
          ),
        );
      }
      if (path.is(2, "received_events")) {
        const target = path.at(1).toLowerCase();
        const maybeFeed = Option.fromUndefinedOr(this.userReceivedEvents.get(target));
        if (Option.isNone(maybeFeed)) return notFound();
        const feed = maybeFeed.value;
        if (Option.contains(maybeIfNoneMatch, feed.etag)) return empty(304, { etag: feed.etag });
        return new Response(JSON.stringify(pageOf(feed.events, query)), {
          status: 200,
          headers: { "content-type": "application/json", etag: feed.etag },
        });
      }
      if (path.at(1).toLowerCase() !== this.userLogin.toLowerCase()) return notFound();
      if (path.is(2, "keys")) {
        if (Option.isSome(this.maybeUserKeysRefusal)) {
          return json({ message: this.maybeUserKeysRefusal.value.message }, this.maybeUserKeysRefusal.value.status);
        }
        return json(pageOf(this.userKeys, query));
      }
      if (path.is(2, "ssh_signing_keys")) {
        if (Option.isSome(this.maybeUserSigningKeysRefusal)) {
          return json({ message: this.maybeUserSigningKeysRefusal.value.message }, this.maybeUserSigningKeysRefusal.value.status);
        }
        return json(pageOf(this.userSigningKeys, query));
      }
      return notFound();
    }
    if (path.is(0, "organizations") && path.count === 2 && method === "GET") {
      const maybeOrg = Arr.findFirst([...this.orgIds], ([, id]) => String(id) === path.at(1));
      if (Option.isNone(maybeOrg)) return notFound();
      const [login, id] = maybeOrg.value;
      const maybePlan = Option.flatten(Option.fromUndefinedOr(this.plans.get(login)));
      return json({ id, login, html_url: `https://github.com/${login}`, ...Record.getSomes({ plan: Option.map(maybePlan, (name) => ({ name })) }) });
    }
    if (path.is(0, "orgs")) {
      if (path.is(2, "events") && method === "GET") {
        const target = path.at(1).toLowerCase();
        const maybeFeed = Option.fromUndefinedOr(this.orgEvents.get(target));
        if (Option.isNone(maybeFeed)) return notFound();
        const feed = maybeFeed.value;
        if (Option.contains(maybeIfNoneMatch, feed.etag)) return empty(304, { etag: feed.etag });
        return new Response(JSON.stringify(pageOf(feed.events, query)), {
          status: 200,
          headers: { "content-type": "application/json", etag: feed.etag },
        });
      }
      if (path.is(2, "repos") && method === "GET" && Option.isSome(this.maybeOrgReposRefusal)) {
        return json({ message: this.maybeOrgReposRefusal.value.message }, this.maybeOrgReposRefusal.value.status);
      }
      const maybeOrganization = Arr.findFirst([...this.plans], ([login]) => login.toLowerCase() === path.at(1).toLowerCase());
      if (Option.isNone(maybeOrganization)) return notFound();
      const [login, maybePlan] = maybeOrganization.value;
      if (path.count === 2) {
        const id = Option.getOrElse(Option.fromUndefinedOr(this.orgIds.get(login)), () => 1);
        return json({ id, login, html_url: `https://github.com/${login}`, ...Record.getSomes({ plan: Option.map(maybePlan, (name) => ({ name })) }) });
      }
      if (method === "GET")
        return json(
          pageOf(
            this.repositories.filter((one) => one.owner === login).map((one) => this.json(one)),
            query,
          ),
        );
      const { name, visibility } = bodyOf(NewRepository, body);
      const created = Object.assign(this.add({ owner: login, name }), { visibility });
      if (this.createRace) return json({ message: "Repository creation failed.", errors: [{ message: "name already exists on this account" }] }, 422);
      created.default_branch = this.organizationDefaultBranch;
      return json(this.json(created), 201);
    }
    if (path.is(0, "repositories")) {
      const maybeRepository = Option.orElse(Option.fromUndefinedOr(this.numberedAs.get(path.at(1))), () =>
        Arr.findFirst(this.repositories, ({ id }) => path.is(1, String(id))),
      );
      return Option.match(maybeRepository, { onNone: notFound, onSome: (repository) => this.repository(method, repository, path.after(2), body, query) });
    }
    if (!path.is(0, "repos")) return notFound();
    const named = `${path.at(1)}/${path.at(2)}`;
    if (this.renamed.has(named)) return empty(this.renamedStatus, { location: `${this.address}/repositories/7` });
    const maybeRepository = Option.orElse(Option.fromUndefinedOr(this.answeredAs.get(named)), () => this.find(path.at(1), path.at(2)));
    return Option.match(maybeRepository, { onNone: notFound, onSome: (repository) => this.repository(method, repository, path.after(3), body, query) });
  }

  private repository(method: string, repository: FakeRepository, path: Segments, body: string, query: URLSearchParams): Response {
    const rest = path.text;
    if (path.count === 0) {
      if (method === "PATCH") Object.assign(repository, Record.getSomes(bodyOf(ChangedRepository, body)));
      return json(this.json(repository));
    }
    if (Option.isSome(this.maybeRepositoryRefusal))
      return json({ message: this.maybeRepositoryRefusal.value.message }, this.maybeRepositoryRefusal.value.status);
    if (method === "GET" && rest === "git/ref/heads/main") return json({ object: { sha: this.sourceHead } });
    if (method === "GET" && path.is(0, "compare") && path.count === 2) {
      return Option.match(Option.fromUndefinedOr(this.compares.get(path.at(1))), { onNone: notFound, onSome: (status) => json({ status }) });
    }
    if (method === "GET" && rest === "git/ref/heads/gh-pages") {
      return Option.match(repository.maybeGhPagesHead, {
        onNone: notFound,
        onSome: (sha) => json({ ref: "refs/heads/gh-pages", object: { sha, type: "commit" } }),
      });
    }
    if (method === "POST" && rest === "git/blobs") {
      const { content } = bodyOf(NewBlob, body);
      const bytes = new Uint8Array(Buffer.from(content, "base64"));
      const sha = gitBlobSha(bytes);
      this.blobs.set(sha, bytes);
      return json({ sha }, 201);
    }
    if (method === "GET" && path.is(0, "git") && path.is(1, "blobs") && path.count === 3) {
      return Option.match(Option.fromUndefinedOr(this.blobs.get(path.at(2))), {
        onNone: notFound,
        onSome: (bytes) => json({ sha: path.at(2), size: bytes.byteLength, encoding: "base64", content: Buffer.from(bytes).toString("base64") }),
      });
    }
    if (method === "POST" && rest === "git/trees") return this.tree(body);
    if (method === "GET" && path.is(0, "git") && path.is(1, "trees") && path.count === 3) {
      return Option.match(Option.fromUndefinedOr(this.trees.get(path.at(2))), {
        onNone: notFound,
        onSome: (files) => json({ sha: path.at(2), truncated: false, tree: files.map((file) => ({ ...file, type: "blob", mode: "100644" })) }),
      });
    }
    if (method === "POST" && rest === "git/commits") {
      // Every commit is answered as the same one, so a test reads the revision without knowing the tree.
      this.commits.set(COMMIT, bodyOf(NewCommit, body).tree);
      return json({ sha: COMMIT }, 201);
    }
    if (method === "GET" && path.is(0, "git") && path.is(1, "commits") && path.count === 3) {
      return Option.match(Option.fromUndefinedOr(this.commits.get(path.at(2))), {
        onNone: notFound,
        onSome: (tree) => json({ sha: path.at(2), tree: { sha: tree } }),
      });
    }
    if (method === "PATCH" && rest === "git/refs/heads/gh-pages") {
      if (Option.isNone(repository.maybeGhPagesHead)) return json({ message: "Reference does not exist" }, 422);
      repository.maybeGhPagesHead = Option.some(bodyOf(MovedRef, body).sha);
      return json({});
    }
    if (method === "POST" && rest === "git/refs") {
      const { ref, sha } = bodyOf(NewRef, body);
      if (ref !== "refs/heads/gh-pages") return json({ message: "Unsupported ref" }, 422);
      if (Option.isSome(repository.maybeGhPagesHead)) return json({ message: "Reference already exists" }, 422);
      repository.maybeGhPagesHead = Option.some(sha);
      return json({}, 201);
    }
    if (rest === "pages") return this.pages(method, repository, body);
    if (method === "GET" && rest === "pages/builds") {
      return Option.isNone(repository.maybePages)
        ? notFound()
        : json(repository.pagesBuilds.map(({ status, commit, maybeError }) => ({ status, commit, error: { message: maybeError } })));
    }
    if (method === "POST" && rest === "actions/workflows/pipeline.yml/dispatches") {
      return bodyOf(Dispatch, body).return_run_details ? json({ workflow_run_id: 321 }) : empty(204);
    }
    if (path.is(0, "pulls")) return this.pulls(method, repository, path, body, query);
    if (path.is(0, "issues") && path.is(2, "comments") && path.count === 3 && method === "POST") {
      return this.issueComment(repository, path.at(1), body);
    }
    if (method === "GET" && rest === "commits") {
      if (Option.isSome(repository.maybeCommitsRefusal)) {
        const { status, message } = repository.maybeCommitsRefusal.value;
        return json({ message }, status);
      }
      if (query.has("sha") && !query.has("sha", repository.default_branch)) return json({ message: "No commit found for SHA" }, 422);
      return json(pageOf(repository.recentCommits, query));
    }
    if (path.is(0, "commits") && path.is(2, "check-runs")) return this.checkRunPage(repository, path.at(1), query);
    if (path.is(0, "commits")) return path.is(1, this.sourceHead) ? json({ sha: this.sourceHead }) : json({ message: "Not Found" }, 404);
    if (path.is(0, "tarball")) return empty(302, { location: this.archiveLocation(repository.owner, repository.name, path.at(1)) });
    const isFree =
      repository.visibility !== "public" && Option.getOrElse(Option.flatten(Option.fromUndefinedOr(this.plans.get(repository.owner))), () => "free") === "free";
    if (isFree && (path.is(0, "rules") || path.is(0, "rulesets") || path.is(2, "protection"))) return json(UPGRADE, 403);
    if (path.is(0, "rules") && path.is(1, "branches")) {
      const rules = repository.rulesets
        .filter((one) => this.listsInactiveRules || one.enforcement === "active")
        .flatMap((one) => one.rules.map(({ type }) => ({ type, ruleset_source_type: "Repository", ruleset_id: one.id })));
      return json(pageOf(rules, query));
    }
    if (path.is(0, "rulesets") && method === "GET") {
      const maybeRuleset = Arr.findFirst(repository.rulesets, (one) => path.is(1, String(one.id)));
      return Option.match(maybeRuleset, {
        onNone: () => json({ message: "Not Found" }, 404),
        onSome: ({ maybeBypassActors, ...ruleset }) => json({ ...ruleset, ...Record.getSomes({ bypass_actors: maybeBypassActors }) }),
      });
    }
    if (path.is(0, "rulesets")) {
      if (Option.isSome(this.maybeRulesetRefusal)) return json({ message: this.maybeRulesetRefusal.value.message }, this.maybeRulesetRefusal.value.status);
      const { bypass_actors, ...ruleset } = bodyOf(NewRuleset, body);
      const added = { id: 100 + repository.rulesets.length, ...ruleset, maybeBypassActors: Option.some(bypass_actors) };
      if (!this.rulesetIgnored) repository.rulesets = [...repository.rulesets, added];
      return json({ id: added.id, ...ruleset, bypass_actors }, 201);
    }
    if (path.is(0, "branches") && path.is(2, "protection")) {
      return Option.match(repository.maybeClassic, {
        onNone: () => json({ message: "Branch not protected", status: "404" }, 404),
        onSome: (classic) => json(classic),
      });
    }
    if (path.is(0, "branches") && path.is(2, "rename")) {
      const { new_name } = bodyOf(Schema.Struct({ new_name: Schema.String }), body);
      repository.default_branch = new_name;
      return json({ name: new_name }, 201);
    }
    return json({ message: "Not Found" }, 404);
  }

  private pagesAnswer(repository: FakeRepository, pages: FakePages) {
    return {
      url: "",
      status: "built",
      cname: pages.maybeDomain,
      build_type: pages.build_type,
      source: pages.source,
      public: true,
      html_url: Option.match(pages.maybeDomain, {
        onNone: () => `https://${repository.owner}.github.io/${repository.name}/`,
        onSome: (domain) => `https://${domain}/`,
      }),
      ...Option.match(pages.maybeHttpsEnforced, { onNone: () => ({}), onSome: (https_enforced) => ({ https_enforced }) }),
      ...Option.match(pages.maybeHttpsCertificateState, { onNone: () => ({}), onSome: (state) => ({ https_certificate: { state } }) }),
    };
  }

  /** A tree of the files asked for, as git makes it: a blob it lacks is refused, and text given is made a blob. */
  private tree(body: string): Response {
    const files: Array<{ readonly path: string; readonly sha: string }> = [];
    for (const { path, sha: maybeSha, content: maybeContent } of bodyOf(NewTree, body).tree) {
      if (Option.isSome(maybeSha) && !this.blobs.has(maybeSha.value)) return json({ message: `tree.sha ${maybeSha.value} is not a valid blob` }, 422);
      const sha = Option.getOrElse(maybeSha, () => {
        const bytes = new TextEncoder().encode(Option.getOrElse(maybeContent, () => ""));
        this.blobs.set(gitBlobSha(bytes), bytes);
        return gitBlobSha(bytes);
      });
      files.push({ path, sha });
    }
    const tree = gitBlobSha(new TextEncoder().encode(JSON.stringify(files)));
    this.trees.set(tree, files);
    return json({ sha: tree, truncated: false, tree: files.map((file) => ({ ...file, type: "blob", mode: "100644" })) }, 201);
  }

  private pages(method: string, repository: FakeRepository, body: string): Response {
    if (method === "POST") {
      if (Option.isSome(repository.maybePages)) return json({ message: "GitHub Pages is already enabled." }, 409);
      const { build_type, source } = bodyOf(NewPages, body);
      if (source.branch === "gh-pages" && Option.isNone(repository.maybeGhPagesHead)) {
        return json({ message: "The gh-pages branch must exist before GitHub Pages can be built." }, 422);
      }
      const made: FakePages = {
        build_type,
        source,
        maybeDomain: Option.none(),
        maybeHttpsEnforced: Option.some(true),
        maybeHttpsCertificateState: Option.none(),
      };
      repository.maybePages = Option.some(made);
      return json(this.pagesAnswer(repository, made), 201);
    }
    if (Option.isNone(repository.maybePages)) return notFound();
    const current = repository.maybePages.value;
    if (method === "GET") return json(this.pagesAnswer(repository, current));
    if (method === "DELETE") {
      repository.maybePages = Option.none();
      return empty(204);
    }
    if (method === "PUT") {
      const changes = bodyOf(ChangedPages, body);
      if (Option.exists(changes.source, (source) => source.branch === "gh-pages") && Option.isNone(repository.maybeGhPagesHead)) {
        return json({ message: "The gh-pages branch must exist before GitHub Pages can be built." }, 422);
      }
      const maybeNextDomain = Option.getOrElse(changes.cname, () => current.maybeDomain);
      if (
        Option.contains(changes.https_enforced, true) &&
        ((Option.isSome(maybeNextDomain) && !Option.contains(current.maybeHttpsCertificateState, "approved")) ||
          Option.exists(current.maybeHttpsCertificateState, (state) => state !== "approved"))
      ) {
        return json({ message: "HTTPS cannot be enforced until the certificate is approved." }, 422);
      }
      repository.maybePages = Option.some({
        build_type: Option.getOrElse(changes.build_type, () => current.build_type),
        source: Option.getOrElse(changes.source, () => current.source),
        maybeDomain: maybeNextDomain,
        maybeHttpsEnforced: Option.orElse(changes.https_enforced, () => current.maybeHttpsEnforced),
        maybeHttpsCertificateState: current.maybeHttpsCertificateState,
      });
      return empty(204);
    }
    return notFound();
  }

  private pullJson(pullRequest: FakePullRequest, repository: FakeRepository, includeSingleDetails: boolean) {
    const headOwner = Option.getOrElse(pullRequest.maybeHeadOwner, () => repository.owner);
    const headRepository = Option.getOrElse(pullRequest.maybeHeadRepository, () => repository.name);
    return {
      id: 9000 + pullRequest.number,
      number: pullRequest.number,
      state: pullRequest.state,
      title: pullRequest.title,
      body: pullRequest.maybeBody,
      draft: pullRequest.draft,
      merged_at: pullRequest.merged ? Option.some("2026-12-14T10:00:00Z") : Option.none(),
      locked: false,
      html_url: `https://github.com/${repository.owner}/${repository.name}/pull/${pullRequest.number}`,
      user: Option.map(pullRequest.maybeAuthor, (login) => ({ login, id: 42 })),
      labels: pullRequest.labels.map((name, index) => ({ id: index + 1, name })),
      ...(includeSingleDetails ? { changed_files: Option.getOrElse(pullRequest.maybeChangedFiles, () => pullRequest.files.length) } : {}),
      head: {
        label: `${headOwner}:${pullRequest.head}`,
        ref: pullRequest.head,
        sha: pullRequest.headSha,
        repo: { full_name: `${headOwner}/${headRepository}` },
      },
      base: { label: `${repository.owner}:${pullRequest.base}`, ref: pullRequest.base, sha: "f".repeat(40), repo: this.json(repository) },
    };
  }

  private issueComment(repository: FakeRepository, numberText: string, body: string): Response {
    if (Option.isSome(this.maybeCommentRefusal)) {
      return json({ message: this.maybeCommentRefusal.value.message }, this.maybeCommentRefusal.value.status);
    }
    const exists =
      this.pullRequests.some((one) => one.owner === repository.owner && one.name === repository.name && String(one.number) === numberText) ||
      this.issues.some((one) => one.owner === repository.owner && one.name === repository.name && String(one.number) === numberText);
    if (!exists) return notFound();
    const { body: text } = bodyOf(NewComment, body);
    const id = 7000 + this.pullRequestComments.length + 1;
    const number = Number(numberText);
    this.pullRequestComments.push({ id, owner: repository.owner, name: repository.name, number, body: text });
    return json({ id, body: text, html_url: `https://github.com/${repository.owner}/${repository.name}/pull/${number}#issuecomment-${id}` }, 201);
  }

  /** GitHub's pulls endpoints: list with `state`, `head` (`owner:branch`) and `base`, open, read, change, files and merge. */
  private pulls(method: string, repository: FakeRepository, path: Segments, body: string, query: URLSearchParams): Response {
    const own = this.pullRequests.filter((one) => one.owner === repository.owner && one.name === repository.name);
    const headOwnerOf = (one: FakePullRequest) => Option.getOrElse(one.maybeHeadOwner, () => one.owner);
    const headRepositoryOf = (one: FakePullRequest) => Option.getOrElse(one.maybeHeadRepository, () => one.name);
    const invalid = (message: string) =>
      json({ message: "Validation Failed", errors: [{ resource: "PullRequest", code: "custom", message }], status: "422" }, 422);
    if (path.count === 1 && method === "GET") {
      const asks = (name: string, matches: (value: string) => boolean) =>
        Option.match(Option.fromNullOr(query.get(name)), { onNone: () => true, onSome: matches });
      const listed = own.filter(
        (one) =>
          asks("state", (state) => state === "all" || one.state === state) &&
          asks("head", (head) => `${headOwnerOf(one)}:${one.head}`.toLowerCase() === head.toLowerCase()) &&
          asks("base", (base) => one.base === base),
      );
      return json(pageOf(listed, query).map((one) => this.pullJson(one, repository, false)));
    }
    if (path.count === 1 && method === "POST") {
      const { title, body: text, head, base, draft } = bodyOf(NewPullRequest, body);
      if (!this.branches.has(head) || !this.branches.has(base)) return invalid(`Field head or base is invalid`);
      if (
        own.some(
          (one) =>
            one.state === "open" &&
            one.head === head &&
            one.base === base &&
            headOwnerOf(one) === repository.owner &&
            headRepositoryOf(one) === repository.name,
        )
      ) {
        return invalid(`A pull request already exists for ${repository.owner}:${head}.`);
      }
      const added: FakePullRequest = {
        ...PULL_REQUEST,
        number: own.length + 1,
        owner: repository.owner,
        name: repository.name,
        title,
        maybeBody: Option.filter(Option.some(text), (given) => given !== ""),
        draft,
        head,
        base,
      };
      this.pullRequests.push(added);
      if (this.pullRequestRace) return invalid(`A pull request already exists for ${repository.owner}:${head}.`);
      return json(this.pullJson(this.pullRequestWriteReply(added), repository, true), 201);
    }
    const maybePullRequest = Arr.findFirst(own, (one) => path.is(1, String(one.number)));
    if (Option.isNone(maybePullRequest)) return notFound();
    const pullRequest = maybePullRequest.value;
    if (path.count === 3 && path.is(2, "files") && method === "GET") {
      const answer = json(
        pageOf(pullRequest.files, query).map((file) => ({
          filename: file.filename,
          status: file.status,
          additions: file.additions,
          deletions: file.deletions,
          changes: file.changes,
          ...Record.getSomes({ patch: file.maybePatch, previous_filename: file.maybePreviousFilename }),
        })),
      );
      if (query.has("page", "1")) this.afterFirstPullRequestFilesPage(pullRequest);
      return answer;
    }
    if (path.count === 3 && path.is(2, "merge") && method === "PUT") {
      const asked = bodyOf(MergePullRequest, body);
      if (Option.isSome(this.maybeMergeRefusal)) {
        return json({ message: this.maybeMergeRefusal.value.message }, this.maybeMergeRefusal.value.status);
      }
      if (this.changePullRequestHeadBeforeMerge) {
        pullRequest.headSha = "d".repeat(40);
      }
      if (Option.exists(asked.sha, (sha) => sha !== pullRequest.headSha)) {
        return json({ message: "Head branch was modified. Review and try the merge again." }, 409);
      }
      if (pullRequest.merged || pullRequest.state !== "open" || pullRequest.draft) {
        return json({ message: "Pull Request is not mergeable" }, 405);
      }
      if (Option.isSome(this.maybeMergeReply)) {
        return json({ ...this.maybeMergeReply.value, message: "Pull Request merge result" }, 200);
      }
      pullRequest.state = "closed";
      pullRequest.merged = true;
      return json({ sha: MERGE_COMMIT, merged: true, message: "Pull Request successfully merged" }, 200);
    }
    if (path.count !== 2) return notFound();
    if (method !== "PATCH") return json(this.pullJson(pullRequest, repository, true));
    const changes = bodyOf(ChangedPullRequest, body);
    if (Option.contains(changes.state, "open") && pullRequest.merged) return invalid("state cannot be changed. The pull request cannot be reopened.");
    Object.assign(pullRequest, Record.getSomes({ title: changes.title, state: changes.state }));
    if (Option.isSome(changes.body)) pullRequest.maybeBody = changes.body;
    return json(this.pullJson(this.pullRequestWriteReply(pullRequest), repository, true));
  }

  /** One page of a ref's check runs, each in the shape of a run GitHub listed for jive-sh/jive-connector-github. */
  private checkRunPage(repository: FakeRepository, ref: string, query: URLSearchParams): Response {
    const maybeRuns = Option.fromUndefinedOr(this.checkRuns.get(`${repository.owner}/${repository.name}@${ref}`));
    if (Option.isNone(maybeRuns)) {
      return json(
        {
          message: `No commit found for SHA: ${ref}`,
          documentation_url: "https://docs.github.com/rest/checks/runs#list-check-runs-for-a-git-reference",
          status: "422",
        },
        422,
      );
    }
    const runs = maybeRuns.value;
    const answer = json({
      total_count: runs.length,
      check_runs: pageOf(runs, query).map((run) => {
        const address = `https://api.github.com/repos/${repository.owner}/${repository.name}/check-runs/${run.id}`;
        const job = `https://github.com/${repository.owner}/${repository.name}/actions/runs/48449956435/job/${run.id}`;
        return {
          id: run.id,
          name: run.name,
          node_id: `CR_${run.id}`,
          head_sha: Option.getOrElse(run.maybeHeadSha, () => ref),
          external_id: "12fbdbbb-84f4-5ead-a106-66d46d01d519",
          url: address,
          html_url: job,
          details_url: job,
          status: run.status,
          conclusion: run.maybeConclusion,
          started_at: "2026-12-10T01:37:58Z",
          completed_at: run.status === "completed" ? Option.some("2026-12-10T01:38:58Z") : Option.none(),
          output: { title: run.maybeTitle, summary: run.maybeSummary, text: Option.none(), annotations_count: 0, annotations_url: `${address}/annotations` },
          check_suite: { id: 130975699518 },
          app: {
            id: 15368,
            slug: "github-actions",
            node_id: "MDM6QXBwMTUzNjg=",
            name: "GitHub Actions",
            owner: { login: "github", id: 9919, type: "Organization" },
          },
          pull_requests: [],
          deployment: Option.none(),
        };
      }),
    });
    if (query.has("page", "1")) this.afterFirstCheckRunPage(runs);
    return answer;
  }
}
