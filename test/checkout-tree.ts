import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { makeFunctionReference } from "convex/server";
import type { TestConvex } from "convex-test";
import type { GitHostConnectionHooks } from "jive-abstract-resource-provider-git-host";
import type schema from "../src/component/schema";
import type { FakeGitHub } from "./fake-github";

type Read = GitHostConnectionHooks["checkoutTree"];
type Request = Parameters<Read>[0];
type Answer = Awaited<ReturnType<Read>>;
interface Grant {
  resourceType: string;
  instance: string;
  permission: string;
  immutableId: string;
}
interface Fixture {
  github: FakeGitHub;
  t: TestConvex<typeof schema>;
  request: Request;
  grant: (grants: Grant[]) => Promise<unknown>;
  repository: Grant;
}

const action = makeFunctionReference<"action", Request, Answer>("connection:checkoutTree");
const git = "/repos/acme/site/git/";
const branch = "release/next";
const tip = "a".repeat(40);
const pinned = "b".repeat(40);
const client = "c".repeat(40);
const library = "d".repeat(40);
const widget = "e".repeat(40);
const emptyTree = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const config = [
  '# Indexed at the default branch tip',
  '[submodule "frontend"]', '  path = vendor/client', '  url = https://github.com/Child/Lib.git',
  '[submodule "lib"]', '  path = "vendor/new name" ; second pin', '  url = git@github.com:child/lib.git',
  '[submodule "widget"]', '  path = widget', '  url = "ssh://git@github.com/Other/Tool.git"', '',
].join("\r\n");

// Construct the Git object bytes in index order independently of the connector and its Effect codecs.
const hash = (type: "blob" | "tree", bytes: Buffer) =>
  createHash("sha1").update(type + " " + bytes.length + "\0").update(bytes).digest("hex");
const treeId = (entries: Array<{ mode: string; path: string; sha: string }>) => hash("tree", Buffer.concat(
  entries.flatMap(({ mode, path, sha }) => [Buffer.from(Number(mode) + " " + path + "\0"), Buffer.from(sha, "hex")]),
));
const link = (path: string, sha: string) => ({ type: "commit", mode: "160000", path, sha });

function objects(github: FakeGitHub, contents: string | null = config, mode = "100644") {
  github.repositories[0]!.default_branch = branch;
  const bytes = Buffer.from(contents ?? "");
  const blob = {
    sha: hash("blob", bytes), size: bytes.length, encoding: "base64",
    content: bytes.toString("base64").replace(/.{60}/g, "$&\n"),
  };
  const vendor = [link("client", client), link("new name", library)];
  const root = [
    ...(contents === null ? [] : [{ path: ".gitmodules", type: "blob", mode, size: blob.size, sha: blob.sha }]),
    { path: "README", type: "blob", mode: "100644", size: 0, sha: hash("blob", Buffer.alloc(0)) },
    { path: "vendor", type: "tree", mode: "040000", sha: treeId(vendor) },
    link("widget", widget),
  ];
  const tree = {
    sha: treeId(root), truncated: false,
    tree: [...root.slice(0, -1), ...vendor.map(file => ({ ...file, path: "vendor/" + file.path })), root.at(-1)!],
  };
  const head = { ref: "refs/heads/" + branch, object: { type: "commit", sha: tip } };
  const commit = { sha: tip, tree: { sha: tree.sha } };
  const paths = {
    head: git + "ref/heads/" + branch, commit: git + "commits/" + tip,
    tree: git + "trees/" + tree.sha + "?recursive=1", blob: git + "blobs/" + blob.sha,
  };
  const replies = new Map<string, object>([
    [paths.head, head], [paths.commit, commit], [paths.tree, tree], [paths.blob, blob],
    [git + "commits/" + pinned, { sha: pinned, tree: { sha: emptyTree } }],
    [git + "trees/" + emptyTree + "?recursive=1", { sha: emptyTree, truncated: false, tree: [] }],
  ]);
  const serve = (url: URL) => {
    const body = replies.get(url.pathname + url.search);
    return body === undefined ? new Response(null, { status: 404 }) : Response.json(body);
  };
  github.gitDataRequest = serve;
  return { paths, replies, serve, head, commit, tree, blob };
}

const requests = (github: FakeGitHub) => github.seen.filter(({ path }) => path.startsWith(git)).map(({ path, query }) => path + query);

/** Run against the installed component action in the paired git-host connection suite. */
export function checkoutTreeCases(fixture: () => Fixture) {
  const read = (overrides: Partial<Request> = {}) => {
    const { t, request } = fixture();
    return t.action(action, { ...request, ...overrides });
  };
  const prepare = async (contents: string | null = config, mode?: string) => {
    const { github, grant, repository } = fixture();
    await grant([repository]);
    return { github, ...objects(github, contents, mode) };
  };

  test("resolves the default branch once and reads only the indexed root .gitmodules for nested and repeated pins", async () => {
    const { github, paths } = await prepare();
    expect(await read()).toEqual({
      status: "complete", commit: tip, gitlinks: [
        { id: "child/lib", commit: client }, { id: "child/lib", commit: library }, { id: "other/tool", commit: widget },
      ],
    });
    expect(requests(github)).toEqual([paths.head, paths.commit, paths.tree, paths.blob]);
    expect(github.seen.every(({ method, path }) =>
      method === "GET" && (path === "/user" || path === "/repos/acme/site" || path.startsWith(git)))).toBe(true);
  });

  test("an explicit commit reads that exact tree without consulting the branch or another commit's mappings", async () => {
    const { github } = await prepare();
    expect(await read({ commit: pinned })).toEqual({ status: "complete", commit: pinned, gitlinks: [] });
    expect(requests(github)).toEqual([git + "commits/" + pinned, git + "trees/" + emptyTree + "?recursive=1"]);
    github.seen = [];
    for (const commit of ["", "HEAD", "a".repeat(39), "0".repeat(40), "../main"]) {
      expect(await read({ commit })).toEqual({ status: "missing" });
    }
    expect(github.seen).toEqual([]);
  });

  test("requires the selected connection, caller and current repository read before any host request", async () => {
    const { github, grant, repository, request } = fixture();
    const denied = { status: "authorizationRequired" };
    expect(await read()).toEqual(denied);
    await grant([{ ...repository, permission: "administer" }]);
    expect(await read()).toEqual(denied);
    await grant([{ ...repository, immutableId: "1001" }]);
    expect(await read()).toEqual(denied);
    await grant([repository]);
    expect(await read({ connection: "unknown" })).toEqual(denied);
    expect(await read({ caller: { ...request.caller, holder: "account:other" } })).toEqual(denied);
    expect(await read({ caller: { ...request.caller, organization: "other" } })).toEqual(denied);
    expect(await read({ id: "elsewhere/site" })).toEqual(denied);
    expect(github.seen).toEqual([]);
  });

  test("requires both immutable IDs, the same connected account and its present repository scope", async () => {
    const { github } = await prepare();
    expect(await read({ pin: { repositoryImmutableId: "1000", ownerImmutableId: "85" } })).toEqual({ status: "missing" });
    github.repositories[0]!.id = 1001;
    expect(await read()).toEqual({ status: "missing" });
    github.repositories[0]!.id = 1000;
    github.accountRequest = () => Response.json({ id: 43 }, { headers: { "X-OAuth-Scopes": "repo" } });
    expect(await read()).toEqual({ status: "accountMismatch" });
    github.accountRequest = () => Response.json({ id: 42 }, { headers: { "X-OAuth-Scopes": "read:org" } });
    expect(await read()).toEqual({ status: "authorizationRequired" });
    expect(requests(github)).toEqual([]);
  });

  test("revocation while listing the tree stops the blob request", async () => {
    const { github, paths, serve } = await prepare();
    github.gitDataRequest = async url => {
      if (url.pathname + url.search === paths.tree) await fixture().grant([]);
      return serve(url);
    };
    expect(await read()).toEqual({ status: "authorizationRequired" });
    expect(requests(github)).toEqual([paths.head, paths.commit, paths.tree]);
  });

  test("a repository replaced during the final blob read cannot release any gitlinks", async () => {
    const { github, paths, serve } = await prepare();
    github.gitDataRequest = url => {
      if (url.pathname === paths.blob) github.repositories[0]!.id += 1;
      return serve(url);
    };
    expect(await read()).toEqual({ status: "missing" });
    expect(requests(github)).toContain(paths.blob);
  });

  test.each([
    { name: "missing ref", part: "head", code: 404, status: "missing" },
    { name: "inaccessible commit", part: "commit", code: 403, status: "authorizationRequired" },
    { name: "redirected listing", part: "tree", code: 307, status: "refused" },
    { name: "inaccessible blob", part: "blob", code: 404, status: "missing" },
    { name: "host outage", part: "blob", code: 503, status: "refused" },
  ] as const)("withholds the tree for $name", async ({ part, code, status }) => {
    const { github, paths, serve } = await prepare();
    github.gitDataRequest = url => url.pathname + url.search === paths[part]
      ? new Response("private upstream detail", { status: code, headers: { Location: github.address + "/unexpected" } })
      : serve(url);
    const answer = await read();
    expect(answer.status).toBe(status);
    expect(answer).not.toHaveProperty("gitlinks");
    expect(JSON.stringify(answer)).not.toContain("private upstream detail");
    expect(github.requests("GET")).not.toContain("/unexpected");
  });

  test.each([
    { name: "missing .gitmodules", contents: null },
    { name: "symlink .gitmodules", contents: config, mode: "120000" },
    { name: "unmapped gitlink", contents: config.replace("vendor/client", "vendor/absent") },
    { name: "duplicate path", contents: config.replace("vendor/new name", "vendor/client") },
    { name: "repeated URL", contents: config + "url = https://github.com/extra/repo\n" },
    { name: "repeated section", contents: config.replace('"lib"', '"frontend"') },
    { name: "foreign host", contents: config.replace("https://github.com", "https://github.com.attacker.invalid") },
    { name: "checkout credential", contents: config.replace("https://", "https://private:secret@") },
    { name: "include", contents: config + "[include]\npath = elsewhere\n" },
    { name: "relative remote", contents: config.replace("https://github.com/Child", "../Child") },
  ])("rejects $name even when Git hashes match", async ({ contents, mode }) => {
    const { github } = await prepare(contents, mode);
    const answer = await read();
    expect(answer.status).toBe("refused");
    expect(answer).not.toHaveProperty("gitlinks");
    expect(JSON.stringify(answer)).not.toContain("secret");
    expect(github.seen.every(({ path }) => path === "/user" || path.startsWith("/repos/acme/site"))).toBe(true);
  });

  test("does not trust a complete flag, a claimed object ID or a decoded blob without checking the bytes", async () => {
    const { paths, replies, tree, blob, head, commit } = await prepare();
    for (const { path, body } of [
      { path: paths.head, body: { ...head, ref: "refs/heads/other" } },
      { path: paths.head, body: { ...head, object: { type: "tag", sha: tip } } },
      { path: paths.commit, body: { ...commit, sha: pinned } },
      { path: paths.commit, body: { ...commit, url: "https://elsewhere.invalid/repos/acme/site" } },
      { path: paths.tree, body: { ...tree, truncated: true } },
      { path: paths.tree, body: { ...tree, truncated: undefined } },
      { path: paths.tree, body: { ...tree, sha: emptyTree } },
      { path: paths.tree, body: { ...tree, tree: tree.tree.filter(entry => entry.path !== "vendor/client") } },
      { path: paths.tree, body: { ...tree, tree: tree.tree.concat(tree.tree[0]!) } },
      { path: paths.tree, body: { ...tree, tree: tree.tree.map(file => file.path === "widget" ? { ...file, sha: client } : file) } },
      { path: paths.blob, body: { ...blob, sha: tip } },
      { path: paths.blob, body: { ...blob, truncated: true } },
      { path: paths.blob, body: { ...blob, size: blob.size - 1 } },
      { path: paths.blob, body: { ...blob, content: Buffer.from(config.replace("Child", "Other")).toString("base64") } },
    ]) {
      const original = replies.get(path)!;
      replies.set(path, body);
      expect((await read()).status).toBe("refused");
      replies.set(path, original);
    }
  });
}
