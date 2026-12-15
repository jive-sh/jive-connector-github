import { createHash } from "node:crypto";

/**
 * GitHub's REST API as this connector calls it, with git's own semantics: a blob, tree and commit are content-addressed,
 * a branch moves only as a fast-forward unless forced, and a push to the Pages source starts a build. Answers are in the
 * shapes recorded from jive-sh/docs (GET .../pages, .../pages/builds, .../git/*).
 */

const sha1 = (text: Uint8Array | string): string => createHash("sha1").update(text).digest("hex");
export const gitBlobSha = (bytes: Uint8Array): string => sha1(Buffer.concat([Buffer.from(`blob ${bytes.byteLength}\0`), bytes]));

interface Commit {
  readonly tree: string;
  readonly parents: ReadonlyArray<string>;
  readonly message: string;
}

export interface FakeBuild {
  status: string;
  commit: string;
  error: { message: string | null };
}

interface Pages {
  build_type: "legacy" | "workflow" | null;
  source: { branch: string; path: string } | undefined;
  cname: string | null;
}

export class FakeGitHub {
  readonly blobs = new Map<string, Uint8Array>();
  /** Every file of a tree by its path: GitHub's nested trees, flattened as `recursive=1` answers them. */
  readonly trees = new Map<string, ReadonlyMap<string, string>>();
  readonly commits = new Map<string, Commit>();
  readonly refs = new Map<string, string>();
  readonly requests: Array<{ readonly method: string; readonly path: string; readonly authorization: string | null; readonly body: any }> = [];
  builds: Array<FakeBuild> = [];
  pages: Pages | null = { build_type: "legacy", source: { branch: "gh-pages", path: "/" }, cname: null };
  /** Called as a request arrives, before it is answered: how a test makes something else happen meanwhile. */
  onRequest: (request: { readonly method: string; readonly path: string }) => void = () => undefined;
  /** Answers given instead of the API's own, in order, to requests the test names. */
  intercept: (request: { readonly method: string; readonly path: string }) => Response | null = () => null;
  token = "gho_connection";
  identity = { id: 42, name: "docs", owner: { id: 1001, login: "jive-sh" }, default_branch: "main" };
  private readonly server: ReturnType<typeof Bun.serve>;

  constructor() {
    this.server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (request) => this.handle(request) });
  }

  get url(): string {
    return `http://127.0.0.1:${this.server.port}`;
  }

  stop(): void {
    this.server.stop(true);
  }

  /** Puts files on a branch as one commit, as someone pushing would. */
  push(input: { readonly branch: string; readonly files: Readonly<Record<string, string | Uint8Array>>; readonly build?: string }): string {
    const files = new Map(Object.entries(input.files).map(([path, value]) => {
      const bytes = typeof value === "string" ? new TextEncoder().encode(value) : value;
      const sha = gitBlobSha(bytes);
      this.blobs.set(sha, bytes);
      return [path, sha] as const;
    }));
    const parent = this.refs.get(input.branch);
    const commit = this.addCommit({ tree: this.addTree(files), parents: parent === undefined ? [] : [parent], message: "pushed" });
    this.refs.set(input.branch, commit);
    if (input.build !== undefined) this.builds.unshift({ status: input.build, commit, error: { message: input.build === "errored" ? "Page build failed." : null } });
    return commit;
  }

  /** The files a branch holds, by path, as text. */
  filesOf(branch: string): Record<string, string> {
    const commit = this.commits.get(this.refs.get(branch)!)!;
    return Object.fromEntries([...this.trees.get(commit.tree)!].map(([path, sha]) => [path, new TextDecoder().decode(this.blobs.get(sha)!)]));
  }

  private addTree(files: ReadonlyMap<string, string>): string {
    const sha = sha1(JSON.stringify([...files].sort(([left], [right]) => left < right ? -1 : 1)));
    this.trees.set(sha, files);
    return sha;
  }

  private addCommit(commit: Commit): string {
    const sha = sha1(JSON.stringify(commit) + this.commits.size);
    this.commits.set(sha, commit);
    return sha;
  }

  private descends(commit: string, ancestor: string): boolean {
    if (commit === ancestor) return true;
    return this.commits.get(commit)!.parents.some((parent) => this.descends(parent, ancestor));
  }

  private async handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname.slice(1);
    const body: any = request.method === "GET" || request.method === "DELETE" ? null : await request.json();
    this.requests.push({ method: request.method, path, authorization: request.headers.get("authorization"), body });
    this.onRequest({ method: request.method, path });
    const intercepted = this.intercept({ method: request.method, path });
    if (intercepted !== null) return intercepted;
    const json = (status: number, value: unknown) => Response.json(value, { status });
    if (request.headers.get("authorization") !== `Bearer ${this.token}`) return json(401, { message: "Bad credentials" });
    const at = (prefix: string): string | null => path.startsWith(prefix) ? path.slice(prefix.length) : null;
    if (path === "repositories/42") return json(200, this.identity);
    if (path.toLowerCase() === "repos/jive-sh/docs") return json(200, {
      ...this.identity, full_name: `${this.identity.owner.login}/${this.identity.name}`, has_pages: this.pages !== null,
    });
    const numeric = at("repositories/42/");
    if (numeric !== null) return this.handleSite({ method: request.method, rest: numeric, body, json });
    const repository = /^repos\/([^/]+)\/([^/]+)\//.exec(path);
    if (repository === null) {
      if (/^orgs\/jive-sh\/repos$/.test(path)) return json(200, [{ name: "docs", owner: { login: "jive-sh" }, has_pages: this.pages !== null }, { name: "jive", owner: { login: "jive-sh" }, has_pages: false }]);
      return json(404, { message: "Not Found" });
    }
    if (`${repository[1]}/${repository[2]}`.toLowerCase() !== "jive-sh/docs") return json(404, { message: "Not Found" });
    return this.handleSite({ method: request.method, rest: at(repository[0])!, body, json });
  }

  private handleSite({ method, rest, body, json }: { method: string; rest: string; body: any; json: (status: number, value: unknown) => Response }): Response {
    if (rest === "pages") {
      if (method === "POST") {
        if (this.pages !== null) return json(409, { message: "GitHub Pages is already enabled." });
        if (body.build_type === "workflow") {
          if (body.source !== undefined) return json(422, { message: "Unexpected publishing source" });
        } else if (body.build_type !== "legacy" || !this.refs.has(body.source?.branch)) {
          return json(422, { message: "The gh-pages branch must exist before GitHub Pages can be built." });
        }
        this.pages = { build_type: body.build_type, source: body.source, cname: null };
        return json(201, this.siteAnswer());
      }
      if (this.pages === null) return json(404, { message: "Not Found" });
      if (method === "DELETE") { this.pages = null; return new Response(null, { status: 204 }); }
      if (method === "PUT") {
        if (body.source !== undefined) { this.pages.source = body.source; this.pages.build_type = body.build_type; }
        if (body.cname !== undefined) this.pages.cname = body.cname;
        return new Response(null, { status: 204 });
      }
      return json(200, this.siteAnswer());
    }
    if (rest === "pages/builds") return json(200, this.builds.map((build) => ({ url: "", pusher: null, duration: 0, created_at: "", updated_at: "", ...build })));
    const refRead = rest.startsWith("git/ref/heads/") ? rest.slice("git/ref/heads/".length) : null;
    if (refRead !== null) return this.refs.has(refRead) ? json(200, { ref: `refs/heads/${refRead}`, object: { sha: this.refs.get(refRead), type: "commit" } }) : json(404, { message: "Not Found" });
    const commitRead = /^git\/commits\/(.+)$/.exec(rest);
    if (commitRead !== null) return json(200, { sha: commitRead[1], tree: { sha: this.commits.get(commitRead[1]!)!.tree } });
    const treeRead = /^git\/trees\/(.+)$/.exec(rest);
    if (treeRead !== null) return json(200, { sha: treeRead[1], truncated: false, tree: [...this.trees.get(treeRead[1]!)!].map(([file, sha]) => ({ path: file, type: "blob", mode: "100644", sha })) });
    if (rest === "git/blobs") {
      const bytes = new Uint8Array(Buffer.from(body.content, body.encoding === "base64" ? "base64" : "utf8"));
      const sha = gitBlobSha(bytes);
      this.blobs.set(sha, bytes);
      return json(201, { sha });
    }
    if (rest === "git/trees") {
      const files = new Map<string, string>();
      for (const entry of body.tree) {
        if (entry.sha !== undefined && entry.content !== undefined) return json(422, { message: "sha and content" });
        if (entry.content !== undefined) {
          const bytes = new TextEncoder().encode(entry.content);
          const sha = gitBlobSha(bytes);
          this.blobs.set(sha, bytes);
          files.set(entry.path, sha);
        } else {
          if (!this.blobs.has(entry.sha)) return json(422, { message: `tree.sha ${entry.sha} is not a valid blob` });
          files.set(entry.path, entry.sha);
        }
      }
      return json(201, { sha: this.addTree(files) });
    }
    if (rest === "git/commits") return json(201, { sha: this.addCommit({ tree: body.tree, parents: body.parents, message: body.message }) });
    if (rest === "git/refs") {
      const branch = body.ref.slice("refs/heads/".length);
      if (this.refs.has(branch)) return json(422, { message: "Reference already exists" });
      this.moved({ branch, commit: body.sha });
      return json(201, {});
    }
    const refWrite = /^git\/refs\/heads\/(.+)$/.exec(rest);
    if (refWrite !== null && method === "PATCH") {
      const branch = refWrite[1]!;
      if (body.force !== true && !this.descends(body.sha, this.refs.get(branch)!)) return json(422, { message: "Update is not a fast forward" });
      this.moved({ branch, commit: body.sha });
      return json(200, {});
    }
    return json(404, { message: `the fake has no ${method} ${rest}` });
  }

  private moved(input: { readonly branch: string; readonly commit: string }): void {
    this.refs.set(input.branch, input.commit);
    if (this.pages?.source?.branch === input.branch) this.builds.unshift({ status: "building", commit: input.commit, error: { message: null } });
  }

  private siteAnswer(): unknown {
    return {
      url: `${this.url}/repos/${this.identity.owner.login}/${this.identity.name}/pages`,
      status: this.pages!.build_type === "workflow" ? null : "built", cname: this.pages!.cname,
      html_url: this.pages!.cname === null ? "https://jive-sh.github.io/docs/" : `https://${this.pages!.cname}/`,
      build_type: this.pages!.build_type, source: this.pages!.source, public: true,
    };
  }
}

/** Serves one archive, as the server's storage does. */
export function serveArchive(bytes: Uint8Array<ArrayBuffer>): { readonly url: string; readonly authorizations: Array<string | null>; stop(): void } {
  const authorizations: Array<string | null> = [];
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (request) => { authorizations.push(request.headers.get("authorization")); return new Response(bytes); } });
  return { url: `http://127.0.0.1:${server.port}/archive`, authorizations, stop: () => void server.stop(true) };
}
