import { createHash } from "node:crypto";
import { Option, Schema, pipe } from "effect";
import { bodyOf, empty, json, segmentsOf } from "./json";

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
  maybeError: Option.Option<string>;
}

/** A Pages site. What it has none of, GitHub sends as null; `source` is left out instead. */
interface Pages {
  readonly maybeBuildType: Option.Option<"legacy" | "workflow">;
  readonly maybeSource: Option.Option<{ readonly branch: string; readonly path: string }>;
  readonly maybeDomain: Option.Option<string>;
  readonly maybeHttpsEnforced: Option.Option<boolean>;
  readonly maybeHttpsCertificateState: Option.Option<string>;
}

/** The site jive-sh/docs has: served from gh-pages, with no domain of its own. */
export const SERVED: Pages = {
  maybeBuildType: Option.some("legacy"),
  maybeSource: Option.some({ branch: "gh-pages", path: "/" }),
  maybeDomain: Option.none(),
  maybeHttpsEnforced: Option.some(true),
  maybeHttpsCertificateState: Option.none(),
};

interface Asked {
  readonly method: string;
  readonly path: string;
  readonly maybeAuthorization: Option.Option<string>;
  /** The body's text, "" for a request without one. */
  readonly body: string;
}

const Source = Schema.Struct({ branch: Schema.String, path: Schema.String });
const NewSite = Schema.Struct({ build_type: Schema.Literals(["legacy", "workflow"]), source: Source });
/** A null domain clears it, and a missing one leaves it as it is. */
const ChangedSite = Schema.Struct({
  build_type: Schema.OptionFromOptionalKey(Schema.Literals(["legacy", "workflow"])),
  source: Schema.OptionFromOptionalKey(Source),
  cname: Schema.OptionFromOptionalKey(Schema.OptionFromNullOr(Schema.String)),
  https_enforced: Schema.OptionFromOptionalKey(Schema.Boolean),
});
const NewBlob = Schema.Struct({ content: Schema.String, encoding: Schema.Literals(["base64", "utf-8"]) });
export const NewTree = Schema.Struct({
  tree: Schema.Array(
    Schema.Struct({ path: Schema.String, sha: Schema.OptionFromOptionalKey(Schema.String), content: Schema.OptionFromOptionalKey(Schema.String) }),
  ),
});
const NewCommit = Schema.Struct({ tree: Schema.String, parents: Schema.Array(Schema.String), message: Schema.String });
const NewRef = Schema.Struct({ ref: Schema.String, sha: Schema.String });
const MovedRef = Schema.Struct({ sha: Schema.String, force: Schema.Boolean });

/** What follows `prefix` in `text`, or none when it starts otherwise. */
const after = (text: string, prefix: string): Option.Option<string> => (text.startsWith(prefix) ? Option.some(text.slice(prefix.length)) : Option.none());
/** What a map holds for a key the test knows it has. */
const held = <A>(map: ReadonlyMap<string, A>, key: string): A =>
  Option.getOrThrowWith(Option.fromUndefinedOr(map.get(key)), () => new Error(`the fake has no ${key}`));

export class FakeGitHub {
  readonly blobs = new Map<string, Uint8Array>();
  /** Every file of a tree by its path: GitHub's nested trees, flattened as `recursive=1` answers them. */
  readonly trees = new Map<string, ReadonlyMap<string, string>>();
  readonly commits = new Map<string, Commit>();
  readonly refs = new Map<string, string>();
  readonly requests: Array<Asked> = [];
  builds: Array<FakeBuild> = [];
  maybePages: Option.Option<Pages> = Option.some(SERVED);
  /** Called as a request arrives, before it is answered: how a test makes something else happen meanwhile. */
  onRequest: (request: Asked) => void = () => {};
  /** Answers given instead of the API's own, in order, to requests the test names. */
  intercept: (request: Asked) => Option.Option<Response> = () => Option.none();
  token = "gho_connection";
  identity = { id: 42, name: "docs", owner: { id: 1001, login: "jive-sh" }, default_branch: "main" };
  private readonly server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (request) => this.handle(request) });

  get url(): string {
    return this.server.url.origin;
  }

  stop(): void {
    this.server.stop(true).catch(() => {});
  }

  /** The commit a branch the test made is at. */
  head(branch: string): string {
    return held(this.refs, branch);
  }

  /** The commit a branch the test made is at, with its parents, tree and message. */
  headCommit(branch: string): Commit {
    return held(this.commits, this.head(branch));
  }

  treeOf(branch: string): ReadonlyMap<string, string> {
    return held(this.trees, this.headCommit(branch).tree);
  }

  /** Puts files on a branch as one commit, as someone pushing would. */
  push(input: { readonly branch: string; readonly files: Readonly<Record<string, string | Uint8Array>> }): string {
    const files = new Map(
      Object.entries(input.files).map(([path, value]) => {
        const bytes = typeof value === "string" ? new TextEncoder().encode(value) : value;
        const sha = gitBlobSha(bytes);
        this.blobs.set(sha, bytes);
        return [path, sha] as const;
      }),
    );
    const commit = this.addCommit({
      tree: this.addTree(files),
      parents: Option.toArray(Option.fromUndefinedOr(this.refs.get(input.branch))),
      message: "pushed",
    });
    this.refs.set(input.branch, commit);
    return commit;
  }

  /** The same, and GitHub's build of the commit as it is now. */
  pushBuilt(input: { readonly branch: string; readonly files: Readonly<Record<string, string | Uint8Array>>; readonly build: string }): string {
    const commit = this.push(input);
    this.builds.unshift({ status: input.build, commit, maybeError: input.build === "errored" ? Option.some("Page build failed.") : Option.none() });
    return commit;
  }

  /** The files a branch holds, by path, as text. */
  filesOf(branch: string): Record<string, string> {
    return Object.fromEntries([...this.treeOf(branch)].map(([path, sha]) => [path, new TextDecoder().decode(held(this.blobs, sha))]));
  }

  private addTree(files: ReadonlyMap<string, string>): string {
    const sha = sha1(JSON.stringify([...files].sort(([left], [right]) => (left < right ? -1 : 1))));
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
    return held(this.commits, commit).parents.some((parent) => this.descends(parent, ancestor));
  }

  private async handle(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname.slice(1);
    const asked = { method: request.method, path, maybeAuthorization: Option.fromNullOr(request.headers.get("authorization")), body: await request.text() };
    this.requests.push(asked);
    this.onRequest(asked);
    const maybeIntercepted = this.intercept(asked);
    if (Option.isSome(maybeIntercepted)) return maybeIntercepted.value;
    if (!Option.contains(asked.maybeAuthorization, `Bearer ${this.token}`)) return json({ message: "Bad credentials" }, 401);
    if (path === "repositories/42" || path === `repositories/${this.identity.id}`) return json(this.identity);
    if (path === "orgs/jive-sh/repos") {
      return json([
        { name: "docs", owner: { login: "jive-sh" }, has_pages: Option.isSome(this.maybePages) },
        { name: "jive", owner: { login: "jive-sh" }, has_pages: false },
      ]);
    }
    const segments = segmentsOf(path);
    if (segments.is(0, "repositories") && segments.is(1, "42")) return this.handleSite(asked, segments.after(2).text);
    if (!segments.is(0, "repos") || `${segments.at(1)}/${segments.at(2)}`.toLowerCase() !== "jive-sh/docs") return json({ message: "Not Found" }, 404);
    return this.handleSite(asked, segments.after(3).text);
  }

  private handleSite({ method, body }: Asked, rest: string): Response {
    if (rest === "" && method === "GET") return json({ ...this.identity, full_name: `${this.identity.owner.login}/${this.identity.name}` });
    if (rest === "pages") return this.handlePages(method, body);
    const maybeBlobRead = method === "GET" ? after(rest, "git/blobs/") : Option.none();
    if (Option.isSome(maybeBlobRead)) {
      return Option.match(Option.fromUndefinedOr(this.blobs.get(maybeBlobRead.value)), {
        onNone: () => json({ message: "Not Found" }, 404),
        // GitHub wraps a blob's base64 at 60 characters a line.
        onSome: (bytes) =>
          json({
            sha: maybeBlobRead.value,
            size: bytes.byteLength,
            encoding: "base64",
            content: `${Option.getOrElse(
              Option.fromNullOr(
                Buffer.from(bytes)
                  .toString("base64")
                  .match(/.{1,60}/g),
              ),
              () => [],
            ).join("\n")}\n`,
          }),
      });
    }
    if (rest === "pages/builds") {
      return json(
        this.builds.map(({ status, commit, maybeError }) => ({
          url: "",
          pusher: Option.none(),
          duration: 0,
          created_at: "",
          updated_at: "",
          status,
          commit,
          error: { message: maybeError },
        })),
      );
    }
    const maybeRefRead = after(rest, "git/ref/heads/");
    if (Option.isSome(maybeRefRead)) {
      const branch = maybeRefRead.value;
      return this.refs.has(branch)
        ? json({ ref: `refs/heads/${branch}`, object: { sha: this.head(branch), type: "commit" } })
        : json({ message: "Not Found" }, 404);
    }
    const maybeCommitRead = after(rest, "git/commits/");
    if (Option.isSome(maybeCommitRead)) return json({ sha: maybeCommitRead.value, tree: { sha: held(this.commits, maybeCommitRead.value).tree } });
    const maybeTreeRead = after(rest, "git/trees/");
    if (Option.isSome(maybeTreeRead)) {
      return json({
        sha: maybeTreeRead.value,
        truncated: false,
        tree: [...held(this.trees, maybeTreeRead.value)].map(([file, sha]) => ({ path: file, type: "blob", mode: "100644", sha })),
      });
    }
    if (rest === "git/blobs") {
      const { content, encoding } = bodyOf(NewBlob, body);
      const bytes = new Uint8Array(Buffer.from(content, encoding));
      const sha = gitBlobSha(bytes);
      this.blobs.set(sha, bytes);
      return json({ sha }, 201);
    }
    if (rest === "git/trees") return this.handleTree(body);
    if (rest === "git/commits") return json({ sha: this.addCommit(bodyOf(NewCommit, body)) }, 201);
    if (rest === "git/refs") {
      const { ref, sha } = bodyOf(NewRef, body);
      const branch = ref.slice("refs/heads/".length);
      if (this.refs.has(branch)) return json({ message: "Reference already exists" }, 422);
      this.moved({ branch, commit: sha });
      return json({}, 201);
    }
    const maybeRefWrite = method === "PATCH" ? after(rest, "git/refs/heads/") : Option.none();
    if (Option.isSome(maybeRefWrite)) {
      const branch = maybeRefWrite.value;
      const { sha, force } = bodyOf(MovedRef, body);
      if (!force && !this.descends(sha, this.head(branch))) return json({ message: "Update is not a fast forward" }, 422);
      this.moved({ branch, commit: sha });
      return json({});
    }
    return json({ message: `the fake has no ${method} ${rest}` }, 404);
  }

  private handleTree(body: string): Response {
    const files = new Map<string, string>();
    for (const { path, sha: maybeSha, content: maybeContent } of bodyOf(NewTree, body).tree) {
      if (Option.isSome(maybeSha) === Option.isSome(maybeContent)) return json({ message: "one of sha and content" }, 422);
      if (Option.isSome(maybeSha) && !this.blobs.has(maybeSha.value)) return json({ message: `tree.sha ${maybeSha.value} is not a valid blob` }, 422);
      const sha = Option.getOrElse(maybeSha, () => {
        const bytes = new TextEncoder().encode(Option.getOrThrow(maybeContent));
        this.blobs.set(gitBlobSha(bytes), bytes);
        return gitBlobSha(bytes);
      });
      files.set(path, sha);
    }
    const tree = this.addTree(files);
    // Its top-level entries, as GitHub answers a new tree: here every file is at the top or in a folder.
    const top = new Map<string, { readonly type: string; readonly sha: string }>();
    for (const [path, sha] of files) {
      const [first = path, ...rest] = path.split("/");
      top.set(first, rest.length === 0 ? { type: "blob", sha } : { type: "tree", sha: sha1(`folder ${first} of ${tree}`) });
    }
    return json({ sha: tree, truncated: false, tree: [...top].map(([path, { type, sha }]) => ({ path, type, sha, mode: "100644" })) }, 201);
  }

  private handlePages(method: string, body: string): Response {
    if (method === "POST") {
      if (Option.isSome(this.maybePages)) return json({ message: "GitHub Pages is already enabled." }, 409);
      const { build_type, source } = bodyOf(NewSite, body);
      if (!this.refs.has(source.branch)) return json({ message: "The gh-pages branch must exist before GitHub Pages can be built." }, 422);
      const made: Pages = {
        maybeBuildType: Option.some(build_type),
        maybeSource: Option.some(source),
        maybeDomain: Option.none(),
        maybeHttpsEnforced: Option.some(true),
        maybeHttpsCertificateState: Option.none(),
      };
      this.maybePages = Option.some(made);
      return json(this.siteAnswer(made), 201);
    }
    if (Option.isNone(this.maybePages)) return json({ message: "Not Found" }, 404);
    const pages = this.maybePages.value;
    if (method === "DELETE") {
      this.maybePages = Option.none();
      return empty(204);
    }
    if (method !== "PUT") return json(this.siteAnswer(pages));
    const changes = bodyOf(ChangedSite, body);
    if (Option.exists(changes.source, (source) => !this.refs.has(source.branch))) {
      return json({ message: "The gh-pages branch must exist before GitHub Pages can be built." }, 422);
    }
    const maybeNextDomain = Option.getOrElse(changes.cname, () => pages.maybeDomain);
    if (
      Option.contains(changes.https_enforced, true) &&
      ((Option.isSome(maybeNextDomain) && !Option.contains(pages.maybeHttpsCertificateState, "approved")) ||
        Option.exists(pages.maybeHttpsCertificateState, (state) => state !== "approved"))
    ) {
      return json({ message: "HTTPS cannot be enforced until the certificate is approved." }, 422);
    }
    this.maybePages = Option.some({
      maybeBuildType: Option.orElse(changes.build_type, () => pages.maybeBuildType),
      maybeSource: Option.orElse(changes.source, () => pages.maybeSource),
      maybeDomain: maybeNextDomain,
      maybeHttpsEnforced: Option.orElse(changes.https_enforced, () => pages.maybeHttpsEnforced),
      maybeHttpsCertificateState: pages.maybeHttpsCertificateState,
    });
    return empty(204);
  }

  private moved(input: { readonly branch: string; readonly commit: string }): void {
    this.refs.set(input.branch, input.commit);
    const isServed = pipe(
      this.maybePages,
      Option.flatMap(({ maybeSource }) => maybeSource),
      Option.exists(({ branch }) => branch === input.branch),
    );
    if (isServed) this.builds.unshift({ status: "building", commit: input.commit, maybeError: Option.none() });
  }

  private siteAnswer({ maybeBuildType, maybeSource, maybeDomain, maybeHttpsEnforced, maybeHttpsCertificateState }: Pages) {
    return {
      url: "",
      status: "built",
      cname: maybeDomain,
      build_type: maybeBuildType,
      public: true,
      html_url: Option.match(maybeDomain, { onNone: () => "https://jive-sh.github.io/docs/", onSome: (domain) => `https://${domain}/` }),
      ...Option.match(maybeSource, { onNone: () => ({}), onSome: (source) => ({ source }) }),
      ...Option.match(maybeHttpsEnforced, { onNone: () => ({}), onSome: (https_enforced) => ({ https_enforced }) }),
      ...Option.match(maybeHttpsCertificateState, { onNone: () => ({}), onSome: (state) => ({ https_certificate: { state } }) }),
    };
  }
}
