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
export const USER_CODE = "ABCD-2345";
export const SOURCE_HEAD = "a".repeat(40);
export const SOURCE_COMMIT = "b".repeat(40);
const UPGRADE = { message: "Upgrade to GitHub Pro or make this repository public to enable this feature.", status: "403" };

export interface FakeRuleset {
  readonly id: number;
  readonly enforcement: string;
  readonly bypass_actors?: ReadonlyArray<unknown>;
  readonly rules: ReadonlyArray<{ readonly type: string }>;
}

export interface FakeRepository {
  id: number;
  owner: string;
  name: string;
  visibility: string;
  default_branch: string;
  rulesets: ReadonlyArray<FakeRuleset>;
  classic: { enforce_admins: { enabled: boolean }; allow_force_pushes: { enabled: boolean }; allow_deletions: { enabled: boolean } } | null;
}

/** A check run as a test sets it. Its commit is the ref it is listed under unless it names another. */
export interface FakeCheckRun {
  readonly id: number;
  readonly name: string;
  readonly status: string;
  readonly conclusion: string | null;
  readonly title?: string | null;
  readonly summary?: string | null;
  readonly head_sha?: string;
}

/** A pull request as a test sets it. The head can belong to a different owner's fork or a fork of the same owner. */
export interface FakePullRequest {
  readonly number: number;
  readonly owner: string;
  readonly name: string;
  state: "open" | "closed";
  merged: boolean;
  title: string;
  body: string | null;
  readonly draft: boolean;
  readonly head: string;
  readonly headOwner?: string;
  readonly headRepository?: string;
  readonly base: string;
}

export interface Seen {
  readonly method: string;
  readonly path: string;
  /** The query string, `?` included, or "" for none. */
  readonly query: string;
  readonly authorization: string | null;
  readonly body: string;
}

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
  plans = new Map<string, string | null>([["acme", "team"], ["freebies", "free"], ["quiet", null]]);
  organizationDefaultBranch = "main";
  grantedScope = "read:org,repo";
  expires = true;
  tokens = new Set<string>(["good-token"]);
  refreshTokens = new Set<string>();
  ended: Array<string> = [];
  /** What GitHub answers every authenticated call with, whatever the call and however good its token. */
  everyCall: (() => Response) | undefined;
  userBroken = false;
  deviceResult: "authorization_pending" | "slow_down" | "access_denied" | "expired_token" | "approved" = "authorization_pending";
  deviceVerificationUrl = "https://github.com/login/device";
  private deviceCodeIssued = false;
  rulesetRefusal: { readonly status: number; readonly message: string } | null = null;
  rulesetIgnored = false;
  archiveLocation: ((owner: string, name: string, ref: string) => string) | null = null;
  /** Each ref's check runs, newest first as GitHub lists them, by `owner/name@ref`. A ref with none names no commit. */
  checkRuns = new Map<string, Array<FakeCheckRun>>();
  /** Changes a listed ref's runs once a listing's first page is answered, as runs starting during CI do. */
  afterFirstCheckRunPage: ((runs: Array<FakeCheckRun>) => void) | null = null;
  sourceHead = SOURCE_HEAD;
  changeSourceHeadBeforeWrite = false;
  sourceCommitForbidden = false;
  createRace = false;
  pullRequests: Array<FakePullRequest> = [];
  /** The branches a pull request may be opened from, in every repository. */
  branches = new Set<string>(["main", "fix-links"]);
  /** Opens the asked pull request, then answers 422 as GitHub does to the second of two calls opening it at once. */
  pullRequestRace = false;
  pullRequestWriteReply: ((opened: FakePullRequest) => FakePullRequest) | undefined;
  private next = 1;
  private readonly server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (request) => this.answer(request) });

  get address(): string {
    return `http://127.0.0.1:${this.server.port}`;
  }

  stop(): void {
    this.server.stop(true);
  }

  sourceWritable = true;

  add(repository: Partial<FakeRepository> & { readonly owner: string; readonly name: string }): FakeRepository {
    const added: FakeRepository = { id: 1000 + this.repositories.length, visibility: "public", default_branch: "main", rulesets: [], classic: null, ...repository };
    this.repositories.push(added);
    return added;
  }

  requests(method: string): ReadonlyArray<string> {
    return this.seen.filter((one) => one.method === method).map((one) => one.path);
  }

  private issue(): Response {
    const token = `issued-token-${this.next}`;
    const refresh = `refresh-token-${this.next}`;
    this.next += 1;
    this.tokens.add(token);
    if (this.expires) this.refreshTokens.add(refresh);
    return Response.json({
      access_token: token, token_type: "bearer", scope: this.grantedScope,
      ...(this.expires ? { expires_in: 28800, refresh_token: refresh, refresh_token_expires_in: 15897600 } : {}),
    });
  }

  private json(repository: FakeRepository): Record<string, unknown> {
    return {
      id: repository.id, name: repository.name, full_name: `${repository.owner}/${repository.name}`, private: repository.visibility !== "public", visibility: repository.visibility,
      node_id: "repo-" + repository.id, owner: { id: 84, login: repository.owner, type: "Organization" }, default_branch: repository.default_branch, html_url: `https://github.com/${repository.owner}/${repository.name}`, archived: false, permissions: { push: this.sourceWritable },
    };
  }

  private find(owner: string, name: string): FakeRepository | undefined {
    return this.repositories.find((one) => one.owner.toLowerCase() === owner.toLowerCase() && one.name.toLowerCase() === name.toLowerCase());
  }

  private async answer(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const body = await request.text();
    const authorization = request.headers.get("authorization");
    this.seen.push({ method: request.method, path: url.pathname, query: url.search, authorization, body });
    if (request.method === "POST" && url.pathname === "/login/oauth/access_token") return this.oauth(new URLSearchParams(body));
    if (request.method === "POST" && url.pathname === "/login/device/code") {
      const form = new URLSearchParams(body);
      if (form.get("client_id") !== CLIENT_ID || form.has("client_secret")) return Response.json({ error: "incorrect_client_credentials" }, { status: 400 });
      this.deviceCodeIssued = true;
      return Response.json({ device_code: DEVICE_CODE, user_code: USER_CODE, verification_uri: this.deviceVerificationUrl, expires_in: 900, interval: 5 });
    }
    const parts = url.pathname.slice(1).split("/").map(decodeURIComponent);
    if (request.method === "DELETE" && parts[0] === "applications") {
      if (authorization === null || !authorization.startsWith("Basic ") || parts[1] !== CLIENT_ID || parts[2] !== "token") return Response.json({ message: "Not Found" }, { status: 404 });
      const token = String(JSON.parse(body).access_token);
      if (!this.tokens.delete(token)) return Response.json({ message: "Not Found" }, { status: 404 });
      this.ended.push(token);
      return new Response(null, { status: 204 });
    }
    if (this.everyCall !== undefined) return this.everyCall();
    if (authorization === null || !this.tokens.has(authorization.replace(/^Bearer /, ""))) return Response.json({ message: "Bad credentials", status: "401" }, { status: 401 });
    if (request.method === "POST" && url.pathname === "/graphql") return this.source(JSON.parse(body));
    if (parts[0] === "repos" && parts[1] && parts[2] && this.find(parts[1], parts[2])) {
      if (request.method === "GET" && parts.slice(3).join("/") === "git/ref/heads/main") {
        return Response.json({ object: { sha: this.sourceHead } });
      }
      if (request.method === "POST" && parts.slice(3).join("/") === "actions/workflows/pipeline.yml/dispatches") {
        const args = JSON.parse(body);
        return args.return_run_details === true ? Response.json({ workflow_run_id: 321 }) : new Response(null, { status: 204 });
      }
    }
    return this.api(request.method, parts, body === "" ? {} : JSON.parse(body), url.searchParams);
  }

  private source(body: {
    query: string;
    variables: { repository?: string; branch?: string; input?: { branch: { id: string }; expectedHeadOid: string } };
  }): Response {
    if (body.query.startsWith("query JiveSourceBranch")) {
      const repository = this.repositories.find(({ id }) => "repo-" + id === body.variables.repository);
      if (!repository || body.variables.branch !== "refs/heads/" + repository.default_branch) {
        return Response.json({ data: { node: null } });
      }
      return Response.json({ data: { node: { id: "repo-" + repository.id, ref: {
        id: "branch-" + repository.id, name: repository.default_branch, prefix: "refs/heads/", target: { oid: this.sourceHead },
      } } } });
    }
    const input = body.variables.input;
    if (!body.query.startsWith("mutation JiveSourceCommit") || !input ||
        !this.repositories.some(({ id }) => input.branch.id === "branch-" + id)) {
      return Response.json({ errors: [{ message: "branch missing" }] });
    }
    if (this.changeSourceHeadBeforeWrite) this.sourceHead = "c".repeat(40);
    const error = this.sourceCommitForbidden
      ? { type: "FORBIDDEN", message: "Protected branch rules prevent this commit." }
      : input.expectedHeadOid !== this.sourceHead
        ? { type: "STALE_DATA", message: `Expected branch to point to "${input.expectedHeadOid}" but it did not. Pull and try again.` }
        : undefined;
    if (error) return Response.json({
      data: { createCommitOnBranch: null },
      errors: [{ ...error, path: ["createCommitOnBranch"], locations: [{ line: 2, column: 3 }] }],
    });
    this.sourceHead = SOURCE_COMMIT;
    return Response.json({ data: { createCommitOnBranch: { commit: { oid: SOURCE_COMMIT } } } });
  }

  private oauth(form: URLSearchParams): Response {
    if (form.get("client_id") !== CLIENT_ID) return Response.json({ error: "incorrect_client_credentials" });
    if (form.get("grant_type") === DEVICE_GRANT) {
      if (form.has("client_secret") || !this.deviceCodeIssued || form.get("device_code") !== DEVICE_CODE) return Response.json({ error: "incorrect_device_code" });
      if (this.deviceResult !== "approved") return Response.json({ error: this.deviceResult });
      this.deviceCodeIssued = false;
      return this.issue();
    }
    if (form.get("client_secret") === null) return Response.json({ error: "incorrect_client_credentials" });
    if (form.get("grant_type") === "refresh_token") {
      // Single use, as GitHub's are: the token a refresh token came with stops working with it.
      const used = form.get("refresh_token") ?? "";
      if (!this.refreshTokens.delete(used)) return Response.json({ error: "bad_refresh_token" });
      this.tokens.delete(used.replace("refresh", "issued"));
      return this.issue();
    }
    if (form.get("code") !== CODE || form.get("code_verifier") !== VERIFIER || form.get("redirect_uri") !== REDIRECT) return Response.json({ error: "bad_verification_code" });
    return this.issue();
  }

  private api(method: string, parts: ReadonlyArray<string>, body: any, query: URLSearchParams): Response {
    const notFound = () => Response.json({ message: "Not Found", status: "404" }, { status: 404 });
    const page = (items: ReadonlyArray<unknown>) => {
      const size = Number(query.get("per_page") ?? "30");
      const from = (Number(query.get("page") ?? "1") - 1) * size;
      return Response.json(items.slice(from, from + size));
    };
    if (parts[0] === "user") {
      if (parts[1] === "orgs") return page([...this.plans.keys()].map((login) => ({ login })));
      return this.userBroken ? Response.json({ message: "Server Error" }, { status: 500 }) : Response.json({ id: 42, login: "Person" });
    }
    if (parts[0] === "orgs") {
      const login = [...this.plans.keys()].find((name) => name.toLowerCase() === parts[1]!.toLowerCase());
      if (login === undefined) return notFound();
      const plan = this.plans.get(login);
      if (parts[2] === undefined) return Response.json({ id: 1, login, html_url: `https://github.com/${login}`, ...(plan === null ? {} : { plan: { name: plan } }) });
      const own = this.repositories.filter((one) => one.owner === login);
      if (method === "GET") return page(own.map((one) => this.json(one)));
      if (this.createRace) {
        this.add({ owner: login, name: body.name, visibility: body.visibility });
        return Response.json({ message: "Repository creation failed.", errors: [{ message: "name already exists on this account" }] }, { status: 422 });
      }
      return Response.json(this.json(this.add({ owner: login, name: body.name, visibility: body.visibility, default_branch: this.organizationDefaultBranch })), { status: 201 });
    }
    if (parts[0] === "repositories") {
      const repository = this.numberedAs.get(parts[1]!) ?? this.repositories.find(({ id }) => String(id) === parts[1]);
      if (repository === undefined) return notFound();
      return this.repository(method, repository, parts.slice(2), body, query);
    }
    if (parts[0] !== "repos") return notFound();
    const moved = this.renamed.get(`${parts[1]}/${parts[2]}`);
    if (moved !== undefined) return new Response(null, { status: this.renamedStatus, headers: { location: `${this.address}/repositories/7` } });
    const repository = this.answeredAs.get(`${parts[1]}/${parts[2]}`) ?? this.find(parts[1]!, parts[2]!);
    if (repository === undefined) return notFound();
    return this.repository(method, repository, parts.slice(3), body, query);
  }

  private repository(method: string, repository: FakeRepository, rest: ReadonlyArray<string>, body: any, query: URLSearchParams): Response {
    const free = repository.visibility !== "public" && (this.plans.get(repository.owner) ?? "free") === "free";
    if (rest.length === 0) {
      if (method === "PATCH") Object.assign(repository, body);
      return Response.json(this.json(repository));
    }
    if (rest[0] === "pulls") return this.pulls(method, repository, rest.slice(1), body, query);
    if (rest[0] === "commits" && rest[2] === "check-runs") return this.checkRunPage(repository, rest[1]!, query);
    if (rest[0] === "commits") {
      return rest[1] === this.sourceHead ? Response.json({ sha: this.sourceHead })
        : Response.json({ message: "Not Found" }, { status: 404 });
    }
    if (rest[0] === "tarball") {
      const location = this.archiveLocation ?? ((owner, name, ref) => `https://codeload.github.com/${owner}/${name}/legacy.tar.gz/${ref}?token=ARCHIVE`);
      return new Response(null, { status: 302, headers: { location: location(repository.owner, repository.name, rest[1]!) } });
    }
    if (rest[0] === "rules" || rest[0] === "rulesets" || rest[2] === "protection") {
      if (free) return Response.json(UPGRADE, { status: 403 });
    }
    if (rest[0] === "rules") return Response.json(repository.rulesets.filter((one) => this.listsInactiveRules || one.enforcement === "active").flatMap((one) => one.rules.map(({ type }) => ({ type, ruleset_source_type: "Repository", ruleset_id: one.id }))));
    if (rest[0] === "rulesets" && method === "GET") {
      const ruleset = repository.rulesets.find((one) => String(one.id) === rest[1]);
      return ruleset === undefined ? Response.json({ message: "Not Found" }, { status: 404 }) : Response.json(ruleset);
    }
    if (rest[0] === "rulesets") {
      if (this.rulesetRefusal !== null) return Response.json({ message: this.rulesetRefusal.message }, { status: this.rulesetRefusal.status });
      const added = { id: 100 + repository.rulesets.length, enforcement: body.enforcement, bypass_actors: body.bypass_actors, rules: body.rules, name: body.name, conditions: body.conditions };
      if (!this.rulesetIgnored) repository.rulesets = [...repository.rulesets, added];
      return Response.json(added, { status: 201 });
    }
    if (rest[0] === "branches" && rest[2] === "protection") {
      return repository.classic === null ? Response.json({ message: "Branch not protected", status: "404" }, { status: 404 }) : Response.json(repository.classic);
    }
    if (rest[0] === "branches" && rest[2] === "rename") {
      repository.default_branch = body.new_name;
      return Response.json({ name: body.new_name }, { status: 201 });
    }
    return Response.json({ message: "Not Found" }, { status: 404 });
  }

  private pullJson(pullRequest: FakePullRequest): Record<string, unknown> {
    const repository = this.find(pullRequest.owner, pullRequest.name)!;
    const headOwner = pullRequest.headOwner ?? repository.owner;
    return {
      id: 9000 + pullRequest.number, number: pullRequest.number, state: pullRequest.state, title: pullRequest.title, body: pullRequest.body,
      draft: pullRequest.draft, merged_at: pullRequest.merged ? "2026-12-14T10:00:00Z" : null, locked: false,
      html_url: `https://github.com/${repository.owner}/${repository.name}/pull/${pullRequest.number}`,
      user: { login: "Person", id: 42 },
      head: { label: `${headOwner}:${pullRequest.head}`, ref: pullRequest.head, sha: "e".repeat(40), repo: { full_name: `${headOwner}/${pullRequest.headRepository ?? repository.name}` } },
      base: { label: `${repository.owner}:${pullRequest.base}`, ref: pullRequest.base, sha: "f".repeat(40), repo: this.json(repository) },
    };
  }

  /** GitHub's pulls endpoints: list with `state`, `head` (`owner:branch`) and `base`, open, read and change one. */
  private pulls(method: string, repository: FakeRepository, rest: ReadonlyArray<string>, body: any, query: URLSearchParams): Response {
    const own = this.pullRequests.filter((one) => one.owner === repository.owner && one.name === repository.name);
    const invalid = (message: string) => Response.json({ message: "Validation Failed", errors: [{ resource: "PullRequest", code: "custom", message }], status: "422" }, { status: 422 });
    if (rest.length === 0 && method === "GET") {
      const state = query.get("state") ?? "open";
      const head = query.get("head");
      const base = query.get("base");
      const size = Number(query.get("per_page") ?? "30");
      const from = (Number(query.get("page") ?? "1") - 1) * size;
      const listed = own.filter((one) => (state === "all" || one.state === state)
        && (head === null || `${one.headOwner ?? one.owner}:${one.head}`.toLowerCase() === head.toLowerCase())
        && (base === null || one.base === base));
      return Response.json(listed.slice(from, from + size).map((one) => this.pullJson(one)));
    }
    if (rest.length === 0 && method === "POST") {
      if (!this.branches.has(body.head) || !this.branches.has(body.base)) return invalid(`Field head or base is invalid`);
      const opened = (): FakePullRequest => {
        const added: FakePullRequest = { number: own.length + 1, owner: repository.owner, name: repository.name, state: "open", merged: false, title: body.title, body: body.body === "" ? null : body.body, draft: body.draft, head: body.head, base: body.base };
        this.pullRequests.push(added);
        return added;
      };
      if (own.some((one) => one.state === "open" && one.head === body.head && one.base === body.base
        && (one.headOwner ?? one.owner) === repository.owner && (one.headRepository ?? one.name) === repository.name)) {
        return invalid(`A pull request already exists for ${repository.owner}:${body.head}.`);
      }
      if (this.pullRequestRace) {
        opened();
        return invalid(`A pull request already exists for ${repository.owner}:${body.head}.`);
      }
      const added = opened();
      return Response.json(this.pullJson(this.pullRequestWriteReply?.(added) ?? added), { status: 201 });
    }
    const pullRequest = own.find((one) => String(one.number) === rest[0]);
    if (pullRequest === undefined || rest.length !== 1) return Response.json({ message: "Not Found", status: "404" }, { status: 404 });
    if (method === "PATCH") {
      if (body.state === "open" && pullRequest.merged) return invalid("state cannot be changed. The pull request cannot be reopened.");
      if (body.title !== undefined) pullRequest.title = body.title;
      if (body.body !== undefined) pullRequest.body = body.body;
      if (body.state !== undefined) pullRequest.state = body.state;
    }
    return Response.json(this.pullJson(method === "PATCH" ? this.pullRequestWriteReply?.(pullRequest) ?? pullRequest : pullRequest));
  }

  /** One page of a ref's check runs, each in the shape of a run GitHub listed for jive-sh/jive-connector-github. */
  private checkRunPage(repository: FakeRepository, ref: string, query: URLSearchParams): Response {
    const runs = this.checkRuns.get(`${repository.owner}/${repository.name}@${ref}`);
    if (runs === undefined) {
      return Response.json({ message: `No commit found for SHA: ${ref}`, documentation_url: "https://docs.github.com/rest/checks/runs#list-check-runs-for-a-git-reference", status: "422" }, { status: 422 });
    }
    const size = Math.min(Number(query.get("per_page") ?? "30"), 100);
    const page = Number(query.get("page") ?? "1");
    const answer = Response.json({ total_count: runs.length, check_runs: runs.slice((page - 1) * size, page * size).map((run) => {
      const address = `https://api.github.com/repos/${repository.owner}/${repository.name}/check-runs/${run.id}`;
      const job = `https://github.com/${repository.owner}/${repository.name}/actions/runs/48449956435/job/${run.id}`;
      return {
        id: run.id, name: run.name, node_id: `CR_${run.id}`, head_sha: run.head_sha ?? ref, external_id: "12fbdbbb-84f4-5ead-a106-66d46d01d519",
        url: address, html_url: job, details_url: job, status: run.status, conclusion: run.conclusion,
        started_at: "2026-12-10T01:37:58Z", completed_at: run.status === "completed" ? "2026-12-10T01:38:58Z" : null,
        output: { title: run.title ?? null, summary: run.summary ?? null, text: null, annotations_count: 0, annotations_url: `${address}/annotations` },
        check_suite: { id: 130975699518 },
        app: { id: 15368, slug: "github-actions", node_id: "MDM6QXBwMTUzNjg=", name: "GitHub Actions", owner: { login: "github", id: 9919, type: "Organization" } },
        pull_requests: [],
        deployment: null,
      };
    }) });
    if (page === 1) this.afterFirstCheckRunPage?.(runs);
    return answer;
  }
}
