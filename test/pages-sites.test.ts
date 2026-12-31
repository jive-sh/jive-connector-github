import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Array as Arr, Effect, Option, Record, Result, Schema } from "effect";
import type { SystemCtx, SystemError } from "jive-abstract-connector";
import { siteFileLimits } from "jive-resource-provider-static-site-host";
import { pathProblem } from "../src/component/github/pages/files";
import { CI_JOB_REFUSED, githubPagesSites } from "../src/component/github/pages/sites";
import { FakeGitHub, gitBlobSha, NewTree, SERVED } from "./fake-github-pages";
import { bodyOf, withoutDomain } from "./json";

/** The site system code against a fake GitHub with git's semantics, through real HTTP. */

let github: FakeGitHub;
const id = "jive-sh/docs";
const site = { "index.html": "<h1>docs</h1>", ".nojekyll": "", "_astro/app.js": "console.log('é')" };
type Files = Readonly<Record<string, string | Uint8Array>>;

beforeEach(() => {
  github = new FakeGitHub();
});
afterEach(() => github.stop());

const sites = () => githubPagesSites(() => ({ api: github.url, web: github.url }));
const token = { accessToken: "gho_connection", maybeRefreshToken: Option.none() };
/** The site's code needs nothing of Convex, so any use of `ctx` fails the test. */
const unused = () => {
  throw new Error("the site's code used Convex");
};
const ALLOW_ADMINISTER_JSON = '{"status":"allowed","immutableIds":null}';
const REFUSE_ADMINISTER_JSON = '{"status":"refused","reason":"no administer grant"}';
function administerQuery(replyJson: string, onAsk: () => void = () => {}): SystemCtx["runQuery"] {
  return async () => {
    onAsk();
    return JSON.parse(replyJson);
  };
}
const call = {
  token,
  maybeImmutableIds: Option.none(),
  connection: "connection",
  parts: { owner: "jive-sh", name: "docs" },
  caller: { holder: "repository:test", organization: "test" },
  ctx: { runQuery: administerQuery(REFUSE_ADMINISTER_JSON), runMutation: unused, runAction: unused },
  id,
};
const withAdminister = { ...call, ctx: { ...call.ctx, runQuery: administerQuery(ALLOW_ADMINISTER_JSON) } };
/** The deploy job of jive-sh/docs, granted `publish` pinned to GitHub's repository 42. */
const pinned = { ...call, maybeImmutableIds: Option.some(["42"]), caller: { ...call.caller, holder: "repository:42" } };
const pinnedWithAdminister = { ...pinned, ctx: { ...call.ctx, runQuery: administerQuery(JSON.stringify({ status: "allowed", immutableIds: ["42"] })) } };
type Call = typeof call | typeof pinned;

const bytesOf = (value: string | Uint8Array): Uint8Array => (typeof value === "string" ? new TextEncoder().encode(value) : value);
const base64Of = (value: string | Uint8Array): string => Buffer.from(bytesOf(value)).toString("base64");
const manifestOf = (files: Files) => Object.entries(files).map(([path, value]) => ({ path, sha: gitBlobSha(bytesOf(value)) }));

/** What a caller reads: the answer, or a failure as the component answers it, a refusal with its reason. */
async function answerOf<A>(effect: Effect.Effect<A, SystemError>) {
  const result = await Effect.runPromise(Effect.result(effect));
  return Result.isSuccess(result)
    ? result.success
    : { status: "refused" as const, reason: result.failure._tag === "SignInExpired" ? result.failure._tag : result.failure.message };
}
const publishedFiles = (as: Call = call) => answerOf(sites().publishedFiles(as));
const stage = (files: Files, as: Call = call) =>
  answerOf(sites().stageFiles({ ...as, files: Object.entries(files).map(([path, value]) => ({ path, contentBase64: base64Of(value) })) }));
const publishManifest = (
  files: ReadonlyArray<{ readonly path: string; readonly sha: string }>,
  /** The head the caller read, none for no branch; none at all to leave `expectedHeadSha` out. */
  maybeExpectedHead: Option.Option<Option.Option<string>> = Option.none(),
  as: Call = call,
) =>
  answerOf(
    sites().publish({
      ...as,
      files: [...files],
      message: "Deploy jive-sh/docs@abc to Production",
      ...Option.match(maybeExpectedHead, { onNone: () => ({}), onSome: (maybeExpectedHeadSha) => withExpectedHead({ expectedHeadSha: maybeExpectedHeadSha }) }),
    }),
  );

/**
 * A deploy job's whole publish, as jive-app-github-pages makes it: reads what the site serves, stages only the files
 * whose blob it doesn't serve, then publishes every file, only while the site still serves what it read.
 */
async function deploy(files: Files, as: Call = call) {
  const served = await publishedFiles(as);
  if (served.status !== "found") return served;
  const known = new Set(served.files.map(({ sha }) => sha));
  const missing = Object.fromEntries(Object.entries(files).filter(([, value]) => !known.has(gitBlobSha(bytesOf(value)))));
  if (Object.keys(missing).length > 0) {
    const staged = await stage(missing, as);
    if (staged.status !== "staged") return staged;
  }
  return publishManifest(manifestOf(files), Option.some(Option.fromNullOr(served.headSha)), as);
}

const withExpectedHead = Schema.encodeSync(Schema.Struct({ expectedHeadSha: Schema.OptionFromNullOr(Schema.String) }));

const writes = () => github.requests.filter(({ method }) => method !== "GET");
const branchMoves = () => writes().filter(({ path }) => path.includes("git/refs"));
/** Every text file's contents given to GitHub inside a tree request. */
const textsGiven = () =>
  writes()
    .filter(({ path }) => path.endsWith("git/trees"))
    .flatMap(({ body }) => bodyOf(NewTree, body).tree)
    .flatMap(({ content }) => Option.toArray(content));

test("refuses every operation but publishing with a pinned grant, and publishing with an invalid pin, before reading GitHub's address", async () => {
  const pages = githubPagesSites(unused);
  const manifest = manifestOf(site);
  const operations = [
    pages.create({ ...pinned, spec: { repository: pinned.parts } }),
    pages.setup({ ...pinned, repository: { provider: "git-host", resourceType: "repository", id } }),
    pages.get(pinned),
    pages.list({ ...pinned, parent: { owner: pinned.parts.owner } }),
    pages.update({ ...pinned, changes: withoutDomain }),
    pages.remove(pinned),
    ...[Option.some([]), Option.some(["not-a-number"])].flatMap((maybeImmutableIds) => [
      pages.publishedFiles({ ...pinned, maybeImmutableIds }),
      pages.stageFiles({ ...pinned, maybeImmutableIds, files: [] }),
      pages.publish({ ...pinned, maybeImmutableIds, files: manifest, message: "Deploy" }),
      pages.publication({ ...pinned, maybeImmutableIds, revision: "a".repeat(40) }),
    ]),
  ];
  for (const operation of operations) {
    expect(await answerOf<unknown>(operation)).toEqual({ status: "refused", reason: expect.stringContaining("immutable ID grant") });
  }
  expect(github.requests).toEqual([]);
});

test("a job that deploys nothing may read a publication's build, and nothing else of publishing, before anything is sent", async () => {
  const job = { ...pinned, caller: { ...pinned.caller, holder: "ci-job:42" } };
  const pages = githubPagesSites(unused);
  for (const operation of [
    pages.publishedFiles(job),
    pages.stageFiles({ ...job, files: [{ path: "index.html", contentBase64: base64Of("x") }] }),
    pages.publish({ ...job, files: manifestOf(site), message: "Deploy" }),
  ]) {
    expect(await answerOf<unknown>(operation)).toEqual({ status: "refused", reason: CI_JOB_REFUSED });
  }
  github.pushBuilt({ branch: "gh-pages", files: site, build: "built" });
  expect(await answerOf(sites().publication({ ...job, revision: github.head("gh-pages") }))).toEqual({ status: "served" });
});

describe("a grant pinned to the repository's ID", () => {
  test("reads, stages and publishes it, and its other branches and Pages settings stay as they were", async () => {
    const main = github.push({ branch: "main", files: { "README.md": "source" } });
    expect(await deploy(site, pinned)).toEqual({ status: "published", revision: github.head("gh-pages") });
    for (const build of github.builds) build.status = "built";
    expect(await answerOf(sites().publication({ ...pinned, revision: github.head("gh-pages") }))).toEqual({ status: "served" });
    expect(github.filesOf("gh-pages")).toEqual(site);
    expect(github.head("main")).toBe(main);
    expect(github.requests.every(({ path }) => path === "repositories/42" || path.startsWith("repos/jive-sh/docs"))).toBe(true);
    expect(writes().every(({ path }) => path.startsWith("repos/jive-sh/docs/git/"))).toBe(true);
    // GitHub's repository and owner IDs are read again before each request after the pin's own check.
    const paths = github.requests.map(({ path }) => path);
    paths.forEach((path, index) => {
      if (path.startsWith("repos/jive-sh/docs/")) expect(Arr.get(paths, index - 1)).toEqual(Option.some("repositories/42"));
    });
  });

  test.each([
    { name: "another repository ID", identity: { id: 43 }, reason: "no longer matches the pinned site grant" },
    { name: "another repository name", identity: { name: "server" }, reason: "no longer matches the pinned site grant" },
  ])("refuses $name before anything is written", async ({ identity, reason }) => {
    github.identity = { ...github.identity, ...identity };
    for (const answer of [await publishedFiles(pinned), await stage(site, pinned), await publishManifest(manifestOf(site), Option.none(), pinned)]) {
      expect(answer).toEqual({ status: "refused", reason: expect.stringContaining(reason) });
    }
    expect(writes()).toEqual([]);
  });

  test("a transfer to another owner before the branch moves stops the publish", async () => {
    const head = github.push({ branch: "gh-pages", files: { "index.html": "old", ".nojekyll": "" } });
    expect(await stage(site, pinned)).toMatchObject({ status: "staged" });
    github.onRequest = ({ path }) => {
      if (path.endsWith("git/commits")) github.identity.owner.id = 2002;
    };
    expect(await publishManifest(manifestOf(site), Option.none(), pinned)).toEqual({ status: "refused", reason: expect.stringContaining("no longer matches") });
    expect(github.head("gh-pages")).toBe(head);
    expect(branchMoves()).toEqual([]);
  });

  test("a redirect GitHub answers a moved repository with is never followed, and gh-pages stays where it was", async () => {
    const head = github.push({ branch: "gh-pages", files: { "index.html": "old", ".nojekyll": "" } });
    expect(await stage(site, pinned)).toMatchObject({ status: "staged" });
    github.intercept = ({ method, path }) =>
      method === "PATCH" && path === "repos/jive-sh/docs/git/refs/heads/gh-pages"
        ? Option.some(
            Response.json({ message: "Moved Permanently" }, { status: 307, headers: { location: `${github.url}/repositories/42/git/refs/heads/gh-pages` } }),
          )
        : Option.none();
    expect(await publishManifest(manifestOf(site), Option.none(), pinned)).toEqual({ status: "refused", reason: expect.stringContaining("HTTP 307") });
    expect(github.head("gh-pages")).toBe(head);
    expect(github.requests.some(({ path }) => path.startsWith("repositories/42/git/"))).toBe(false);
  });
});

describe("publishedFiles", () => {
  test("is nothing before the first publish", async () => {
    expect(await publishedFiles()).toEqual({ status: "found", headSha: JSON.parse("null"), files: [] });
  });

  test("is the head of gh-pages and each of its files' blobs", async () => {
    const head = github.push({ branch: "gh-pages", files: site });
    expect(await publishedFiles()).toEqual({ status: "found", headSha: head, files: manifestOf(site) });
    expect(writes()).toEqual([]);
  });

  test("a repository without a Pages site is auto-provisioned idempotently", async () => {
    github.maybePages = Option.none();
    const first = await publishedFiles();
    const head = github.head("gh-pages");
    expect(first).toEqual({ status: "found", headSha: head, files: manifestOf({ ".nojekyll": "" }) });
    expect(github.maybePages).toEqual(Option.some(SERVED));
    expect(writes().filter(({ path }) => path.endsWith("/pages"))).toEqual([
      expect.objectContaining({ method: "POST", body: JSON.stringify({ build_type: "legacy", source: { branch: "gh-pages", path: "/" } }) }),
    ]);

    github.requests.length = 0;
    expect(await publishedFiles()).toEqual(first);
    expect(writes()).toEqual([]);
  });

  test("a branch GitHub lists only part of is refused rather than answered as if it were all", async () => {
    github.push({ branch: "gh-pages", files: site });
    github.intercept = ({ method, path }) =>
      method === "GET" && path.includes("git/trees/") ? Option.some(Response.json({ sha: "t", truncated: true, tree: [] })) : Option.none();
    expect(await publishedFiles()).toEqual({ status: "refused", reason: expect.stringContaining("can't be listed") });
  });
});

describe("stageFiles", () => {
  test("gives GitHub text in one tree request, under names of its own, and anything else as a blob, answering each file's blob", async () => {
    const png = Uint8Array.from({ length: 70_000 }, (_, index) => (index * 7) % 256);
    const files = { ...site, "img/logo.png": png };
    expect(await stage(files)).toEqual({ status: "staged", files: manifestOf(files) });
    const trees = writes().filter(({ path }) => path.endsWith("git/trees"));
    expect(trees).toHaveLength(1);
    expect(trees.flatMap(({ body }) => bodyOf(NewTree, body).tree.map(({ path }) => path))).toEqual(["0", "1", "2"]);
    expect(writes().filter(({ path }) => path.endsWith("git/blobs"))).toHaveLength(1);
    expect(github.blobs.has(gitBlobSha(png))).toBe(true);
    expect(branchMoves()).toEqual([]);
  });

  test("the same contents twice go once", async () => {
    expect(await stage({ "a.html": "same", "b.html": "same" })).toEqual({ status: "staged", files: manifestOf({ "a.html": "same", "b.html": "same" }) });
    expect(textsGiven()).toEqual(["same"]);
  });

  test("keeps every byte of a BOM, CRLF, a NUL and bytes that aren't UTF-8", async () => {
    const bom = new Uint8Array([0xef, 0xbb, 0xbf, 0x61, 0x0d, 0x0a]);
    const nul = new Uint8Array([0x61, 0x00, 0x62]);
    const badUtf8 = new Uint8Array([0xc3, 0x28]);
    expect(await stage({ "bom.txt": bom, "nul.txt": nul, "bad.txt": badUtf8 })).toEqual({
      status: "staged",
      files: manifestOf({ "bom.txt": bom, "nul.txt": nul, "bad.txt": badUtf8 }),
    });
    for (const bytes of [bom, nul, badUtf8]) expect(Option.fromUndefinedOr(github.blobs.get(gitBlobSha(bytes)))).toEqual(Option.some(bytes));
  });

  test("a blob GitHub stored as other bytes than it was given is a failure", async () => {
    github.intercept = ({ path }) => (path.endsWith("git/blobs") ? Option.some(Response.json({ sha: "f".repeat(40) }, { status: 201 })) : Option.none());
    expect(await stage({ "a.png": new Uint8Array([0xff, 0x00]) })).toEqual({
      status: "refused",
      reason: expect.stringContaining("not as the bytes it was given"),
    });
  });

  test("a text GitHub stored as other bytes than it was given is a failure", async () => {
    github.intercept = ({ path }) =>
      path.endsWith("git/trees")
        ? Option.some(Response.json({ sha: "t", truncated: false, tree: [{ path: "0", type: "blob", sha: "f".repeat(40) }] }, { status: 201 }))
        : Option.none();
    expect(await stage({ "a.html": "a" })).toEqual({ status: "refused", reason: expect.stringContaining("as other bytes than it was given") });
  });

  test("a repository without a Pages site is auto-provisioned idempotently before staging", async () => {
    github.maybePages = Option.none();
    expect(await stage(site)).toEqual({ status: "staged", files: manifestOf(site) });
    expect(github.maybePages).toEqual(Option.some(SERVED));
    expect(github.filesOf("gh-pages")).toEqual({ ".nojekyll": "" });
    expect(writes().filter(({ path }) => path.endsWith("/pages"))).toEqual([expect.objectContaining({ method: "POST" })]);
  });

  test.each([
    {
      name: "more files than one call stages",
      files: () => Object.fromEntries(Array.from({ length: siteFileLimits.mostStagedFiles + 1 }, (_, n) => [`f${n}`, `${n}`])),
      reason: "staged at once, more than",
    },
    {
      name: "more bytes than one call stages",
      files: () => ({ "a.bin": new Uint8Array(siteFileLimits.mostStagedBytes), "b.bin": new Uint8Array(1) }),
      reason: "more than 2097152 bytes",
    },
    {
      name: "one file larger than a call stages",
      files: () => ({ "big.bin": new Uint8Array(siteFileLimits.mostStagedBytes + 1) }),
      reason: "more than 2097152 bytes",
    },
    { name: "a path outside the site", files: () => ({ "../evil": "x" }), reason: "isn't a path inside the site" },
    { name: "a file that is another's folder", files: () => ({ a: "x", "a/b": "y" }), reason: "both a file and the folder" },
  ])("$name is refused before anything is sent", async ({ files, reason }) => {
    expect(await stage(files())).toEqual({ status: "refused", reason: expect.stringContaining(reason) });
    expect(github.requests).toEqual([]);
  });

  test.each([{ contentBase64: "not base64!" }, { contentBase64: "YQ" }, { contentBase64: "YQ==\n" }, { contentBase64: "Y-8=" }])(
    "contents that aren't canonical base64 ($contentBase64) are refused before anything is sent",
    async ({ contentBase64 }) => {
      expect(await answerOf(sites().stageFiles({ ...call, files: [{ path: "a.txt", contentBase64 }] }))).toEqual({
        status: "refused",
        reason: expect.stringContaining("aren't base64"),
      });
      expect(github.requests).toEqual([]);
    },
  );

  test("exactly the most bytes one call stages are staged", async () => {
    const most = new Uint8Array(siteFileLimits.mostStagedBytes).fill(0xfe);
    expect(await stage({ "most.bin": most })).toEqual({ status: "staged", files: manifestOf({ "most.bin": most }) });
  });
});

describe("publish", () => {
  test("makes the branch hold exactly the manifest's files, in one commit on the head it read", async () => {
    const head = github.pushBuilt({ branch: "gh-pages", files: { "index.html": "old", "gone.html": "gone", ".nojekyll": "" }, build: "built" });
    const answer = await deploy(site);
    expect(github.filesOf("gh-pages")).toEqual(site);
    const commit = github.headCommit("gh-pages");
    expect({ parents: commit.parents, message: commit.message }).toEqual({ parents: [head], message: "Deploy jive-sh/docs@abc to Production" });
    expect(answer).toEqual({ status: "published", revision: github.head("gh-pages") });
    expect(branchMoves()).toEqual([expect.objectContaining({ method: "PATCH", body: JSON.stringify({ sha: github.head("gh-pages"), force: false }) })]);
  });

  test("a deploy gives GitHub only the contents gh-pages doesn't have", async () => {
    github.pushBuilt({ branch: "gh-pages", files: { ...site, "index.html": "old" }, build: "built" });
    expect(await deploy(site)).toMatchObject({ status: "published" });
    expect(textsGiven()).toEqual(["<h1>docs</h1>"]);
    expect(writes().filter(({ path }) => path.endsWith("git/blobs"))).toEqual([]);
  });

  test("makes the branch when the repository has none yet", async () => {
    expect(await deploy(site)).toMatchObject({ status: "published" });
    expect(github.filesOf("gh-pages")).toEqual(site);
    expect(github.headCommit("gh-pages").parents).toEqual([]);
  });

  test("a manifest naming a blob GitHub doesn't have is refused, and the branch doesn't move", async () => {
    const head = github.push({ branch: "gh-pages", files: { "index.html": "old", ".nojekyll": "" } });
    expect(await publishManifest(manifestOf({ ...site, "never-staged.html": "never" }))).toEqual({
      status: "refused",
      reason: expect.stringContaining("stage it first"),
    });
    expect(github.head("gh-pages")).toBe(head);
    expect(branchMoves()).toEqual([]);
  });

  test("publishes on whatever is there when the caller names no head", async () => {
    github.push({ branch: "gh-pages", files: { "index.html": "old", ".nojekyll": "" } });
    expect(await stage(site)).toMatchObject({ status: "staged" });
    expect(await publishManifest(manifestOf(site))).toMatchObject({ status: "published" });
    expect(github.filesOf("gh-pages")).toEqual(site);
  });

  for (const { name, expectedHeadSha } of [
    { name: "the head it read was another", expectedHeadSha: Option.some("e".repeat(40)) },
    { name: "it read no branch but one appeared", expectedHeadSha: Option.none<string>() },
  ]) {
    test(`is refused before anything is written when ${name}`, async () => {
      expect(await stage(site)).toMatchObject({ status: "staged" });
      const head = github.push({ branch: "gh-pages", files: { "index.html": "theirs", ".nojekyll": "" } });
      github.requests.length = 0;
      expect(await publishManifest(manifestOf(site), Option.some(expectedHeadSha))).toEqual({
        status: "refused",
        reason: expect.stringContaining("gh-pages moved while this deploy ran"),
      });
      expect(writes()).toEqual([]);
      expect(github.head("gh-pages")).toBe(head);
    });
  }

  test("a head named that is gone is refused", async () => {
    expect(await stage(site)).toMatchObject({ status: "staged" });
    expect(await publishManifest(manifestOf(site), Option.some(Option.some("e".repeat(40))))).toEqual({
      status: "refused",
      reason: expect.stringContaining("gh-pages moved"),
    });
    expect(branchMoves()).toEqual([]);
  });

  for (const { name, branch } of [
    { name: "that already has the branch", branch: true },
    { name: "publishing first on a new branch", branch: false },
  ]) {
    test(`a concurrent deploy ${name} is refused, and what it published stays`, async () => {
      if (branch) github.push({ branch: "gh-pages", files: { "index.html": "old" } });
      let other = "";
      github.onRequest = ({ method, path }) => {
        if (method === "POST" && path.endsWith("git/commits") && other === "") other = github.push({ branch: "gh-pages", files: { "index.html": "theirs" } });
      };
      expect(await deploy(site)).toEqual({ status: "refused", reason: expect.stringContaining("gh-pages moved while this deploy ran") });
      expect(github.head("gh-pages")).toBe(other);
      expect(github.filesOf("gh-pages")).toEqual({ "index.html": "theirs" });
    });
  }

  test("a repository without a Pages site is auto-provisioned idempotently on publish", async () => {
    for (const value of Object.values(site)) {
      const bytes = bytesOf(value);
      github.blobs.set(gitBlobSha(bytes), bytes);
    }
    github.maybePages = Option.none();
    const published = await publishManifest(manifestOf(site), Option.some(Option.none()));
    expect(published).toEqual({ status: "published", revision: github.head("gh-pages") });
    expect(github.maybePages).toEqual(Option.some(SERVED));
    expect(github.filesOf("gh-pages")).toEqual(site);
    expect(writes().filter(({ path }) => path.endsWith("/pages"))).toEqual([expect.objectContaining({ method: "POST" })]);
  });

  const maybeMain = Option.some({ branch: "main", path: "/" });
  for (const { name, pages, reason } of [
    {
      name: "GitHub Actions",
      pages: { ...SERVED, maybeBuildType: Option.some("workflow" as const), maybeSource: maybeMain },
      reason: "its Pages source is GitHub Actions",
    },
    { name: "another branch", pages: { ...SERVED, maybeSource: maybeMain }, reason: "its Pages source is the branch main at /" },
    {
      name: "another folder",
      pages: { ...SERVED, maybeSource: Option.some({ branch: "gh-pages", path: "/docs" }) },
      reason: "its Pages source is the branch gh-pages at /docs",
    },
    { name: "no source", pages: { ...SERVED, maybeBuildType: Option.none(), maybeSource: Option.none() }, reason: "its Pages source isn't set" },
  ]) {
    test(`a site served from ${name} is refused before anything is written`, async () => {
      github.maybePages = Option.some(pages);
      expect(await publishManifest(manifestOf(site))).toEqual({ status: "refused", reason: expect.stringContaining(reason) });
      expect(writes()).toEqual([]);
    });
  }

  describe("the domain, which takes administer to change", () => {
    for (const { name, maybeDomain, files, reason } of [
      {
        name: "adds a CNAME to a site served without a domain",
        maybeDomain: Option.none(),
        files: { ...site, CNAME: "evil.example.com\n" },
        reason: "names evil.example.com but the site is served at no domain of its own",
      },
      {
        name: "names another domain",
        maybeDomain: Option.some("docs.jive.sh"),
        files: { ...site, CNAME: "evil.example.com\n" },
        reason: "publishing doesn't change a site's domain",
      },
      { name: "drops the CNAME", maybeDomain: Option.some("docs.jive.sh"), files: site, reason: "has no CNAME but is served at docs.jive.sh" },
      { name: "empties the CNAME", maybeDomain: Option.some("docs.jive.sh"), files: { ...site, CNAME: "" }, reason: "names no domain" },
      {
        name: "makes the CNAME other than text",
        maybeDomain: Option.some("docs.jive.sh"),
        files: { ...site, CNAME: new Uint8Array([0xff, 0xfe]) },
        reason: "isn't a domain name",
      },
    ]) {
      test(`a manifest that ${name} is refused, and the branch doesn't move`, async () => {
        github.maybePages = Option.some({ ...SERVED, maybeDomain });
        const head = github.push({ branch: "gh-pages", files: { "index.html": "old" } });
        expect(await stage(files)).toMatchObject({ status: "staged" });
        expect(await publishManifest(manifestOf(files))).toEqual({ status: "refused", reason: expect.stringContaining(reason) });
        expect(github.head("gh-pages")).toBe(head);
        expect(branchMoves()).toEqual([]);
      });
    }

    test("a CNAME is read from GitHub's blob, never from what the caller says it holds", async () => {
      github.maybePages = Option.some({ ...SERVED, maybeDomain: Option.some("docs.jive.sh") });
      expect(await stage({ ...site, CNAME: "evil.example.com\n" })).toMatchObject({ status: "staged" });
      // The manifest says CNAME is the blob of "docs.jive.sh", which GitHub doesn't have.
      const forged = manifestOf({ ...site, CNAME: "docs.jive.sh\n" });
      expect(await publishManifest(forged)).toEqual({ status: "refused", reason: expect.stringContaining("has no blob") });
      expect(branchMoves()).toEqual([]);
      expect(github.requests.some(({ method, path }) => method === "GET" && path.includes("git/blobs/"))).toBe(true);
    });

    test("the site's own domain, in any case and with a newline, is published", async () => {
      github.maybePages = Option.some({ ...SERVED, maybeDomain: Option.some("docs.jive.sh") });
      expect(await deploy({ ...site, CNAME: "Docs.Jive.sh\n" })).toMatchObject({ status: "published" });
    });

    test("a CNAME the branch already holds is checked again, and kept", async () => {
      github.maybePages = Option.some({ ...SERVED, maybeDomain: Option.some("docs.jive.sh") });
      github.pushBuilt({ branch: "gh-pages", files: { ...site, "index.html": "old", CNAME: "docs.jive.sh\n" }, build: "built" });
      expect(await deploy({ ...site, CNAME: "docs.jive.sh\n" })).toMatchObject({ status: "published" });
      expect(Record.get(github.filesOf("gh-pages"), "CNAME")).toEqual(Option.some("docs.jive.sh\n"));
    });
  });

  for (const { name, files, reason } of [
    { name: "has no index.html", files: { ".nojekyll": "" }, reason: "no index.html at its root" },
    { name: "has no .nojekyll", files: { "index.html": "" }, reason: "no .nojekyll at its root" },
  ]) {
    test(`a manifest that ${name} is refused, and the branch doesn't move`, async () => {
      expect(await stage(files)).toMatchObject({ status: "staged" });
      expect(await publishManifest(manifestOf(files))).toEqual({ status: "refused", reason: expect.stringContaining(reason) });
      expect(branchMoves()).toEqual([]);
    });
  }

  describe("a manifest that isn't a site", () => {
    for (const path of [
      "../evil",
      "a/../../evil",
      "/etc/passwd",
      "./index.html",
      "a//b",
      ".git/config",
      "a/.GIT/hooks/x",
      ".github/workflows/x.yml",
      ".GitHub/x",
      "git~1/x",
      "a\\b",
      "a\nb",
      "",
    ]) {
      test(`naming ${JSON.stringify(path)} is refused before anything is sent`, async () => {
        expect(pathProblem(path)).toEqual(Option.some(expect.any(String)));
        expect(await publishManifest([...manifestOf(site), { path, sha: gitBlobSha(bytesOf("x")) }])).toMatchObject({ status: "refused" });
        expect(github.requests).toEqual([]);
      });
    }

    for (const { name, files, reason } of [
      { name: "the same path twice", files: [...manifestOf(site), ...manifestOf({ "index.html": "again" })], reason: "twice" },
      { name: "a file that is another's folder", files: [...manifestOf(site), ...manifestOf({ "index.html/x": "x" })], reason: "both a file and the folder" },
      { name: "a blob that isn't a whole SHA-1", files: [...manifestOf(site), { path: "a.html", sha: "ABC" }], reason: "not a blob's whole SHA-1" },
      { name: "an uppercase SHA-1", files: [...manifestOf(site), { path: "a.html", sha: "A".repeat(40) }], reason: "not a blob's whole SHA-1" },
      {
        name: "more files than a site may have",
        files: Array.from({ length: siteFileLimits.mostFiles + 1 }, (_, n) => ({ path: `f${n}`, sha: "a".repeat(40) })),
        reason: `more than the ${siteFileLimits.mostFiles}`,
      },
    ]) {
      test(`with ${name} is refused before anything is sent`, async () => {
        expect(await publishManifest(files)).toEqual({ status: "refused", reason: expect.stringContaining(reason) });
        expect(github.requests).toEqual([]);
      });
    }
  });

  describe("a site the branch already holds", () => {
    for (const status of ["built", "building", "queued"]) {
      test(`whose build is ${status} is answered with that commit, and nothing is pushed`, async () => {
        const head = github.pushBuilt({ branch: "gh-pages", files: site, build: status });
        expect(await deploy(site)).toEqual({ status: "published", revision: head });
        expect(writes()).toEqual([]);
      });
    }
    for (const { name, put } of [
      { name: "failed", put: () => github.pushBuilt({ branch: "gh-pages", files: site, build: "errored" }) },
      { name: "never ran", put: () => github.push({ branch: "gh-pages", files: site }) },
    ]) {
      test(`whose build ${name} is pushed again as a new commit, which starts a build`, async () => {
        const head = put();
        expect(await deploy(site)).toMatchObject({ status: "published" });
        expect(github.head("gh-pages")).not.toBe(head);
        expect(github.headCommit("gh-pages").parents).toEqual([head]);
      });
    }
  });

  test("a tree GitHub made of anything else is never moved to", async () => {
    const head = github.push({ branch: "gh-pages", files: { "index.html": "old" } });
    expect(await stage(site)).toMatchObject({ status: "staged" });
    github.onRequest = ({ method, path }) => {
      // The new tree is read back once it is made: what GitHub shows for it then has a file this didn't publish.
      for (const [tree, files] of github.trees) {
        if (method === "GET" && path.endsWith(`git/trees/${tree}`) && tree !== github.headCommit("gh-pages").tree) {
          github.trees.set(tree, new Map([...files, ["extra.html", gitBlobSha(new Uint8Array(0))]]));
        }
      }
    };
    expect(await publishManifest(manifestOf(site))).toEqual({
      status: "refused",
      reason: expect.stringContaining("GitHub's tree isn't the site this published"),
    });
    expect(github.head("gh-pages")).toBe(head);
  });

  test("GitHub's throttling is waited out, and its refusal is the reason once it isn't", async () => {
    let throttled = 0;
    const limited = (seconds: string) =>
      Option.some(Response.json({ message: "You have exceeded a secondary rate limit" }, { status: 403, headers: { "retry-after": seconds } }));
    github.intercept = ({ path }) => (path.endsWith("git/commits") && throttled++ === 0 ? limited("1") : Option.none());
    expect(await deploy(site)).toMatchObject({ status: "published" });
    github.intercept = ({ path }) => (path.endsWith("git/commits") ? limited("3600") : Option.none());
    expect(await deploy({ ...site, "new.html": "new" })).toEqual({
      status: "refused",
      reason: expect.stringContaining("GitHub is limiting this account's requests"),
    });
  });
});

describe("the token", () => {
  test("goes to GitHub's API alone", async () => {
    await deploy(site);
    expect(github.requests.length).toBeGreaterThan(0);
    expect(github.requests.every(({ maybeAuthorization }) => Option.contains(maybeAuthorization, "Bearer gho_connection"))).toBe(true);
  });

  test("is in no failure's reason", async () => {
    github.token = "another";
    const refused = await deploy(site);
    expect(refused).toEqual({ status: "refused", reason: "SignInExpired" });
    github.stop();
    const unreachable = await deploy(site);
    expect(unreachable).toEqual({ status: "refused", reason: expect.stringContaining("GitHub can't be reached") });
    expect(JSON.stringify([refused, unreachable])).not.toContain("gho_connection");
  });
});

describe("publication", () => {
  const publication = (revision: string) => Effect.runPromise(sites().publication({ ...call, id, revision }));
  for (const { status, answer } of [
    { status: "built", answer: { status: "served" } },
    { status: "errored", answer: { status: "failed", reason: "Page build failed." } },
    { status: "building", answer: { status: "building" } },
    { status: "queued", answer: { status: "building" } },
  ]) {
    test(`a commit whose build is ${status}`, async () => {
      const commit = github.pushBuilt({ branch: "gh-pages", files: site, build: status });
      expect<unknown>(await publication(commit)).toEqual(answer);
    });
  }
  test("a commit GitHub hasn't built yet is building, whatever the latest build is", async () => {
    github.pushBuilt({ branch: "gh-pages", files: site, build: "built" });
    expect(await publication("0".repeat(40))).toEqual({ status: "building" });
  });
  test("a commit an even newer deploy followed is still answered by its own build", async () => {
    const commit = github.pushBuilt({ branch: "gh-pages", files: site, build: "built" });
    github.pushBuilt({ branch: "gh-pages", files: { "index.html": "newer" }, build: "building" });
    expect(await publication(commit)).toEqual({ status: "served" });
  });
  test("a repository without a Pages site is missing", async () => {
    github.maybePages = Option.none();
    expect(await publication("0".repeat(40))).toEqual({ status: "missing" });
  });
});

describe("create", () => {
  const repository = { owner: "jive-sh", name: "docs" };
  const create = () => Effect.runPromise(sites().create({ ...call, spec: { repository } }));
  const createAt = (domain: string) => Effect.runPromise(sites().create({ ...call, spec: { repository, domain } }));
  test("changes nothing on a site that is already right, its domain included", async () => {
    github.maybePages = Option.some({ ...SERVED, maybeDomain: Option.some("docs.jive.sh") });
    const head = github.push({ branch: "gh-pages", files: site });
    expect(await createAt("docs.jive.sh")).toEqual({ status: "ready", resource: { id, url: "https://docs.jive.sh/", domain: "docs.jive.sh", revision: head } });
    expect(await create()).toEqual({ status: "ready", resource: { id, url: "https://docs.jive.sh/", domain: "docs.jive.sh", revision: head } });
    expect(writes()).toEqual([]);
  });
  test("makes the branch and the site when there is neither", async () => {
    github.maybePages = Option.none();
    expect((await createAt("docs.jive.sh")).status).toBe("ready");
    expect(github.maybePages).toEqual(Option.some({ ...SERVED, maybeDomain: Option.some("docs.jive.sh") }));
    expect(github.filesOf("gh-pages")).toEqual({ ".nojekyll": "" });
  });
  test("makes the site of a branch that exists without touching it", async () => {
    github.maybePages = Option.none();
    const head = github.push({ branch: "gh-pages", files: site });
    expect((await create()).status).toBe("ready");
    expect(github.head("gh-pages")).toBe(head);
  });
  test("corrects a source that is wrong", async () => {
    github.maybePages = Option.some({
      ...SERVED,
      maybeBuildType: Option.some("workflow"),
      maybeSource: Option.some({ branch: "main", path: "/" }),
      maybeDomain: Option.some("docs.jive.sh"),
    });
    github.push({ branch: "gh-pages", files: site });
    expect((await create()).status).toBe("ready");
    expect(github.maybePages).toEqual(Option.some({ ...SERVED, maybeDomain: Option.some("docs.jive.sh") }));
  });
});

describe("setup", () => {
  const linked = { provider: "git-host" as const, resourceType: "repository" as const, id, system: "github" };
  const setup = (extra: Readonly<Record<string, unknown>> = {}) => Effect.runPromise(sites().setup({ ...call, id, repository: linked, ...extra }));

  test("idempotently enables gh-pages and Pages when neither exists, and changes nothing on repeat", async () => {
    github.maybePages = Option.none();
    const first = await setup();
    const head = github.head("gh-pages");
    expect(first).toEqual({ status: "ready", resource: { id, url: "https://jive-sh.github.io/docs/", domain: JSON.parse("null"), revision: head } });
    expect(github.maybePages).toEqual(Option.some(SERVED));
    expect(github.filesOf("gh-pages")).toEqual({ ".nojekyll": "" });

    github.requests.length = 0;
    expect(await setup()).toEqual(first);
    expect(writes()).toEqual([]);
  });

  test("preserves an existing gh-pages branch and repairs a wrong Pages source", async () => {
    github.maybePages = Option.some({
      ...SERVED,
      maybeBuildType: Option.some("workflow"),
      maybeSource: Option.some({ branch: "main", path: "/" }),
      maybeDomain: Option.some("docs.jive.sh"),
    });
    const head = github.push({ branch: "gh-pages", files: site });
    expect(await setup()).toEqual({ status: "ready", resource: { id, url: "https://docs.jive.sh/", domain: "docs.jive.sh", revision: head } });
    expect(github.maybePages).toEqual(Option.some({ ...SERVED, maybeDomain: Option.some("docs.jive.sh") }));
    expect(github.head("gh-pages")).toBe(head);
  });

  test("configures optional domain, leaves it unchanged when omitted, and clears it idempotently with null", async () => {
    github.maybePages = Option.none();
    expect(await setup({ domain: "docs.jive.sh" })).toMatchObject({ status: "ready", resource: { id, domain: "docs.jive.sh" } });
    expect(github.maybePages).toEqual(Option.some({ ...SERVED, maybeDomain: Option.some("docs.jive.sh") }));

    // Matching domain (case-insensitive) and omitted domain make no writes.
    github.requests.length = 0;
    expect(await setup({ domain: "Docs.Jive.SH" })).toMatchObject({ status: "ready", resource: { domain: "docs.jive.sh" } });
    expect(await setup()).toMatchObject({ status: "ready", resource: { domain: "docs.jive.sh" } });
    expect(writes()).toEqual([]);

    // Null clears the custom domain; repeating null makes no writes.
    expect(await setup(withoutDomain)).toMatchObject({ status: "ready", resource: { domain: JSON.parse("null") } });
    expect(github.maybePages).toEqual(Option.some(SERVED));
    github.requests.length = 0;
    expect(await setup(withoutDomain)).toMatchObject({ status: "ready", resource: { domain: JSON.parse("null") } });
    expect(writes()).toEqual([]);
  });

  test("accepts a matching repository ref with omitted system, different case, or matching parts", async () => {
    const head = github.push({ branch: "gh-pages", files: site });
    for (const repository of [
      { provider: "git-host" as const, resourceType: "repository" as const, id },
      { provider: "git-host" as const, resourceType: "repository" as const, id: "Jive-Sh/Docs", system: "github" },
      { provider: "git-host" as const, resourceType: "repository" as const, id, system: "github", parts: { organization: "Jive-Sh", name: "Docs" } },
    ]) {
      expect(await Effect.runPromise(sites().setup({ ...call, id, repository }))).toEqual({
        status: "ready",
        resource: { id, url: "https://jive-sh.github.io/docs/", domain: JSON.parse("null"), revision: head },
      });
    }
    expect(writes()).toEqual([]);
  });

  test.each([
    { name: "a non-GitHub system", repository: { ...linked, system: "gitlab" }, reason: 'only set up a site for a github repository, not "gitlab"' },
    { name: "an empty system", repository: { ...linked, system: "" }, reason: 'only set up a site for a github repository, not ""' },
    { name: "an invalid repository id", repository: { ...linked, id: "docs" }, reason: "isn't a repository's owner/name" },
    { name: "another repository in the same owner", repository: { ...linked, id: "jive-sh/other" }, reason: "must be wired to the same GitHub repository" },
    { name: "a repository in another owner", repository: { ...linked, id: "other/docs" }, reason: "must be wired to the same GitHub repository" },
    { name: "mismatched parts", repository: { ...linked, parts: { organization: "other", name: "docs" } }, reason: "parts don't match" },
    { name: "missing organization part", repository: { ...linked, parts: { owner: "jive-sh", name: "docs" } }, reason: "parts don't match" },
    { name: "extra parts", repository: { ...linked, parts: { organization: "jive-sh", name: "docs", extra: "1" } }, reason: "parts don't match" },
  ])("refuses $name before making any GitHub request", async ({ repository, reason }) => {
    expect(await Effect.runPromise(sites().setup({ ...call, id, repository }))).toEqual({
      status: "refused",
      reason: expect.stringContaining(reason),
    });
    expect(github.requests).toEqual([]);
  });
});

describe("get, list, update and remove", () => {
  test("get finds the site, or says it is missing", async () => {
    const head = github.push({ branch: "gh-pages", files: site });
    expect(JSON.stringify(await Effect.runPromise(sites().get({ ...call, id })))).toBe(
      `{"status":"found","resource":{"id":"${id}","url":"https://jive-sh.github.io/docs/","domain":null,"revision":"${head}"}}`,
    );
    github.maybePages = Option.none();
    expect(await Effect.runPromise(sites().get({ ...call, id }))).toEqual({ status: "missing" });
  });
  test("list names the owner's repositories that have a site", async () => {
    const listed = await Effect.runPromise(sites().list({ ...call, parent: { owner: "jive-sh" } }));
    expect(JSON.stringify(listed)).toBe(`[{"id":"${id}","url":"https://jive-sh.github.io/docs/","domain":null,"revision":null}]`);
  });
  test("update sets and clears the domain", async () => {
    expect(await Effect.runPromise(sites().update({ ...call, id, changes: { domain: "docs.jive.sh" } }))).toMatchObject({ status: "ready" });
    expect(github.maybePages).toEqual(Option.some({ ...SERVED, maybeDomain: Option.some("docs.jive.sh") }));
    await Effect.runPromise(sites().update({ ...call, id, changes: withoutDomain }));
    expect(github.maybePages).toEqual(Option.some(SERVED));
  });
  test("remove removes the site, and a second time says it is missing", async () => {
    expect(await Effect.runPromise(sites().remove({ ...call, id }))).toEqual({ status: "removed" });
    expect(await Effect.runPromise(sites().remove({ ...call, id }))).toEqual({ status: "missing" });
  });
  for (const bad of ["docs", "jive-sh/docs/extra", "jive-sh/..", "../docs", "jive-sh/a b", "jive-sh/do%2fcs"]) {
    test(`the id ${JSON.stringify(bad)} names no repository, and GitHub is asked nothing`, async () => {
      const result = await Effect.runPromise(Effect.result(sites().get({ ...call, id: bad })));
      expect(Result.isFailure(result)).toBe(true);
      expect(github.requests).toEqual([]);
    });
  }
});

describe("idempotent auto-provisioning on deploy", () => {
  const pagesWrites = () => writes().filter(({ path }) => path.endsWith("/pages"));
  const seedBlobs = (files: Files) => {
    for (const value of Object.values(files)) {
      const bytes = bytesOf(value);
      github.blobs.set(gitBlobSha(bytes), bytes);
    }
  };

  test("fresh first deploy auto-provisions gh-pages and Pages with a pinned grant without altering CNAME/domain", async () => {
    github.maybePages = Option.none();
    const main = github.push({ branch: "main", files: { "README.md": "source" } });

    const first = await deploy(site, pinned);
    expect(first).toEqual({ status: "published", revision: github.head("gh-pages") });
    expect(github.maybePages).toEqual(Option.some(SERVED));
    expect(github.filesOf("gh-pages")).toEqual(site);
    expect(github.head("main")).toBe(main);
    expect(pagesWrites()).toEqual([
      expect.objectContaining({ method: "POST", body: JSON.stringify({ build_type: "legacy", source: { branch: "gh-pages", path: "/" } }) }),
    ]);
    // Every request after the initial pin check re-verifies the pinned repository and owner IDs.
    const paths = github.requests.map(({ path }) => path);
    paths.forEach((path, index) => {
      if (path.startsWith("repos/jive-sh/docs/")) expect(Arr.get(paths, index - 1)).toEqual(Option.some("repositories/42"));
    });

    // Repeat deploy is idempotent and makes zero Pages writes.
    for (const build of github.builds) build.status = "built";
    github.requests.length = 0;
    expect(await deploy(site, pinned)).toEqual(first);
    expect(writes()).toEqual([]);
  });

  test("preserves an existing gh-pages branch when enabling missing Pages and never alters custom domains on deploy", async () => {
    github.maybePages = Option.none();
    const existingHead = github.push({ branch: "gh-pages", files: { "index.html": "old", ".nojekyll": "" } });

    expect(await publishedFiles()).toEqual({
      status: "found",
      headSha: existingHead,
      files: manifestOf({ "index.html": "old", ".nojekyll": "" }),
    });
    expect(github.head("gh-pages")).toBe(existingHead);
    expect(github.maybePages).toEqual(Option.some(SERVED));
    expect(pagesWrites()).toEqual([expect.objectContaining({ method: "POST" })]);

    // Once a custom domain is configured via setup, subsequent deploys leave Pages settings untouched.
    const repository = { provider: "git-host" as const, resourceType: "repository" as const, id, system: "github" };
    expect(await Effect.runPromise(sites().setup({ ...call, id, repository, domain: "docs.jive.sh" }))).toMatchObject({
      status: "ready",
      resource: { domain: "docs.jive.sh" },
    });
    github.requests.length = 0;
    expect(await deploy({ ...site, CNAME: "docs.jive.sh\n" })).toMatchObject({ status: "published" });
    expect(pagesWrites()).toEqual([]);
    expect(github.maybePages).toEqual(Option.some({ ...SERVED, maybeDomain: Option.some("docs.jive.sh") }));
  });

  test("recovers idempotently from concurrent first-deploy conflicts (HTTP 409) on publishedFiles, stageFiles, and publish", async () => {
    // publishedFiles recovers when a concurrent deploy creates gh-pages and enables Pages before POST /pages.
    github.maybePages = Option.none();
    let raced = false;
    github.onRequest = ({ method, path }) => {
      if (method === "POST" && path.endsWith("/pages") && !raced) {
        raced = true;
        github.maybePages = Option.some(SERVED);
      }
    };
    const found = await publishedFiles();
    expect(found).toEqual({ status: "found", headSha: github.head("gh-pages"), files: manifestOf({ ".nojekyll": "" }) });
    expect(pagesWrites()).toEqual([expect.objectContaining({ method: "POST" })]);

    // stageFiles recovers from HTTP 409 when another deploy enables Pages concurrently.
    github.maybePages = Option.none();
    github.requests.length = 0;
    raced = false;
    expect(await stage(site)).toEqual({ status: "staged", files: manifestOf(site) });
    expect(pagesWrites()).toEqual([expect.objectContaining({ method: "POST" })]);

    // publish (without expectedHeadSha) recovers from HTTP 409 and commits on top of the concurrent branch.
    github.maybePages = Option.none();
    github.refs.clear();
    github.requests.length = 0;
    let otherHead = "";
    github.onRequest = ({ method, path }) => {
      if (method === "POST" && path.endsWith("git/refs") && otherHead === "") {
        otherHead = github.push({ branch: "gh-pages", files: { "index.html": "theirs", ".nojekyll": "" } });
        github.maybePages = Option.some(SERVED);
      }
    };
    const published = await publishManifest(manifestOf(site));
    expect(published).toEqual({ status: "published", revision: github.head("gh-pages") });
    expect(github.headCommit("gh-pages").parents).toEqual([otherHead]);
    expect(github.filesOf("gh-pages")).toEqual(site);
  });

  test("refuses publish on concurrent first-deploy race when expectedHeadSha is null or the 409 site has a wrong source or domain", async () => {
    seedBlobs(site);

    // expectedHeadSha: null refuses without overwriting when another deploy creates gh-pages first.
    github.maybePages = Option.none();
    let otherHead = "";
    github.onRequest = ({ method, path }) => {
      if (method === "POST" && path.endsWith("git/refs") && otherHead === "") {
        otherHead = github.push({ branch: "gh-pages", files: { "index.html": "theirs", ".nojekyll": "" } });
        github.maybePages = Option.some(SERVED);
      }
    };
    expect(await publishManifest(manifestOf(site), Option.some(Option.none()))).toEqual({
      status: "refused",
      reason: expect.stringContaining("gh-pages moved while this deploy ran"),
    });
    expect(github.head("gh-pages")).toBe(otherHead);
    expect(github.filesOf("gh-pages")).toEqual({ "index.html": "theirs", ".nojekyll": "" });

    // A concurrent 409 creator that enabled GitHub Actions is refused after re-reading the site.
    github.maybePages = Option.none();
    github.refs.clear();
    const existingHead = github.push({ branch: "gh-pages", files: { "index.html": "old", ".nojekyll": "" } });
    github.onRequest = ({ method, path }) => {
      if (method === "POST" && path.endsWith("/pages")) {
        github.maybePages = Option.some({
          ...SERVED,
          maybeBuildType: Option.some("workflow"),
          maybeSource: Option.some({ branch: "main", path: "/" }),
          maybeDomain: Option.none(),
        });
      }
    };
    expect(await publishManifest(manifestOf(site))).toEqual({
      status: "refused",
      reason: expect.stringContaining("its Pages source is GitHub Actions"),
    });
    expect(github.head("gh-pages")).toBe(existingHead);

    // A concurrent 409 creator that already configured a custom domain is refused when the manifest has no CNAME.
    github.maybePages = Option.none();
    github.onRequest = ({ method, path }) => {
      if (method === "POST" && path.endsWith("/pages")) {
        github.maybePages = Option.some({ ...SERVED, maybeDomain: Option.some("docs.jive.sh") });
      }
    };
    expect(await publishManifest(manifestOf(site))).toEqual({
      status: "refused",
      reason: expect.stringContaining("has no CNAME but is served at docs.jive.sh"),
    });
    expect(github.head("gh-pages")).toBe(existingHead);
  });

  test("refuses invalid manifests, invalid staged files, and stale expectedHeadSha before creating gh-pages or Pages", async () => {
    seedBlobs({ ...site, CNAME: "docs.jive.sh\n" });
    github.maybePages = Option.none();

    // Invalid staged input refuses before any GitHub request.
    expect(await stage({ "../evil": "x" })).toEqual({ status: "refused", reason: expect.stringContaining("isn't a path inside the site") });
    expect(github.requests).toEqual([]);

    // Invalid manifest refuses before any GitHub request.
    expect(await publishManifest([...manifestOf(site), { path: "a.html", sha: "not-a-sha" }])).toEqual({
      status: "refused",
      reason: expect.stringContaining("not a blob's whole SHA-1"),
    });
    expect(github.requests).toEqual([]);

    // Missing index.html, missing .nojekyll, or including CNAME on an unprovisioned site refuses with zero writes.
    for (const files of [
      manifestOf({ ".nojekyll": "" }),
      manifestOf({ "index.html": "<h1>no nojekyll</h1>" }),
      manifestOf({ ...site, CNAME: "docs.jive.sh\n" }),
    ]) {
      github.requests.length = 0;
      expect(await publishManifest(files)).toMatchObject({ status: "refused" });
      expect(writes()).toEqual([]);
      expect(github.maybePages).toEqual(Option.none());
      expect(github.refs.has("gh-pages")).toBe(false);
    }

    // Stale non-null expectedHeadSha when neither Pages nor gh-pages exists refuses with zero writes.
    github.requests.length = 0;
    expect(await publishManifest(manifestOf(site), Option.some(Option.some("e".repeat(40))))).toEqual({
      status: "refused",
      reason: expect.stringContaining("gh-pages moved while this deploy ran"),
    });
    expect(writes()).toEqual([]);
    expect(github.maybePages).toEqual(Option.none());
    expect(github.refs.has("gh-pages")).toBe(false);

    // Stale expectedHeadSha (both null and wrong SHA) when gh-pages exists but Pages is missing refuses with zero writes.
    const existingHead = github.push({ branch: "gh-pages", files: { "index.html": "old", ".nojekyll": "" } });
    for (const maybeExpected of [Option.none<string>(), Option.some("e".repeat(40))]) {
      github.requests.length = 0;
      expect(await publishManifest(manifestOf(site), Option.some(maybeExpected))).toEqual({
        status: "refused",
        reason: expect.stringContaining("gh-pages moved while this deploy ran"),
      });
      expect(writes()).toEqual([]);
      expect(github.maybePages).toEqual(Option.none());
      expect(github.head("gh-pages")).toBe(existingHead);
    }
  });

  test("refuses mismatched or invalid immutable-ID pins and mid-flight transfers before creating gh-pages or Pages", async () => {
    seedBlobs(site);
    github.maybePages = Option.none();

    // Invalid pins and ci-job: refuse before contacting GitHub.
    const emptyPin = { ...pinned, maybeImmutableIds: Option.some<Array<string>>([]) };
    const nonNumericPin = { ...pinned, maybeImmutableIds: Option.some(["not-a-number"]) };
    const ciJob = { ...pinned, caller: { ...pinned.caller, holder: "ci-job:42" } };
    for (const bad of [emptyPin, nonNumericPin, ciJob]) {
      expect(await publishedFiles(bad)).toMatchObject({ status: "refused" });
      expect(await stage(site, bad)).toMatchObject({ status: "refused" });
      expect(await publishManifest(manifestOf(site), Option.none(), bad)).toMatchObject({ status: "refused" });
    }
    expect(github.requests).toEqual([]);

    // Mismatched repository ID refuses all deploy operations with zero writes.
    github.identity = { ...github.identity, id: 43 };
    for (const answer of [await publishedFiles(pinned), await stage(site, pinned), await publishManifest(manifestOf(site), Option.none(), pinned)]) {
      expect(answer).toEqual({ status: "refused", reason: expect.stringContaining("no longer matches the pinned site grant") });
    }
    expect(writes()).toEqual([]);
    expect(github.maybePages).toEqual(Option.none());
    expect(github.refs.has("gh-pages")).toBe(false);

    // Owner transfer right before POST /pages stops Pages creation.
    github.identity = { ...github.identity, id: 42 };
    github.push({ branch: "gh-pages", files: { ".nojekyll": "" } });
    github.onRequest = ({ method, path }) => {
      if (method === "GET" && path.endsWith("git/ref/heads/gh-pages")) github.identity.owner.id = 2002;
    };
    expect(await publishedFiles(pinned)).toEqual({ status: "refused", reason: expect.stringContaining("no longer matches") });
    expect(pagesWrites()).toEqual([]);
    expect(github.maybePages).toEqual(Option.none());
  });

  test("read and lifecycle operations remain non-creating when Pages is missing", async () => {
    github.maybePages = Option.none();
    expect(await Effect.runPromise(sites().get({ ...call, id }))).toEqual({ status: "missing" });
    expect(await Effect.runPromise(sites().list({ ...call, parent: { owner: "jive-sh" } }))).toEqual([]);
    expect(await Effect.runPromise(sites().update({ ...call, id, changes: { domain: "docs.jive.sh" } }))).toEqual({ status: "missing" });
    expect(await Effect.runPromise(sites().publication({ ...call, id, revision: "0".repeat(40) }))).toEqual({ status: "missing" });
    expect(writes()).toEqual([]);
    expect(await Effect.runPromise(sites().remove({ ...call, id }))).toEqual({ status: "missing" });
    expect(writes()).toEqual([expect.objectContaining({ method: "DELETE", path: "repos/jive-sh/docs/pages" })]);
    expect(github.maybePages).toEqual(Option.none());
    expect(github.refs.has("gh-pages")).toBe(false);
  });
});

describe("source correction and Enforce HTTPS", () => {
  const pagesPuts = () => writes().filter(({ method, path }) => method === "PUT" && path.endsWith("/pages"));
  const seedBlobs = (files: Files) => {
    for (const value of Object.values(files)) {
      const bytes = bytesOf(value);
      github.blobs.set(gitBlobSha(bytes), bytes);
    }
  };

  const wrongSources = [
    {
      name: "GitHub Actions",
      pages: { ...SERVED, maybeBuildType: Option.some("workflow" as const), maybeSource: Option.some({ branch: "main", path: "/" }) },
      problem: "its Pages source is GitHub Actions",
    },
    {
      name: "main at /",
      pages: { ...SERVED, maybeSource: Option.some({ branch: "main", path: "/" }) },
      problem: "its Pages source is the branch main at /",
    },
    {
      name: "gh-pages at /docs",
      pages: { ...SERVED, maybeSource: Option.some({ branch: "gh-pages", path: "/docs" }) },
      problem: "its Pages source is the branch gh-pages at /docs",
    },
  ];

  for (const { name, pages, problem } of wrongSources) {
    test(`without administer, ${name} refuses publishedFiles, stageFiles, and publish naming the missing administer grant with zero writes`, async () => {
      github.maybePages = Option.some(pages);
      for (const answer of [await publishedFiles(), await stage(site), await publishManifest(manifestOf(site))]) {
        expect(answer).toEqual({
          status: "refused",
          reason: expect.stringContaining(problem),
        });
        expect(answer).toEqual({
          status: "refused",
          reason: expect.stringContaining('an "administer" grant on static-site-host.site "jive-sh/docs"'),
        });
      }
      expect(writes()).toEqual([]);
    });

    test(`with administer, ${name} is corrected to gh-pages at / while preserving any custom domain`, async () => {
      github.maybePages = Option.some({ ...pages, maybeDomain: Option.some("docs.jive.sh") });
      expect(await deploy({ ...site, CNAME: "docs.jive.sh\n" }, withAdminister)).toEqual({
        status: "published",
        revision: github.head("gh-pages"),
      });
      expect(github.maybePages).toEqual(Option.some({ ...SERVED, maybeDomain: Option.some("docs.jive.sh") }));
      expect(pagesPuts()).toEqual([
        expect.objectContaining({
          body: JSON.stringify({ cname: "docs.jive.sh", build_type: "legacy", source: { branch: "gh-pages", path: "/" } }),
        }),
      ]);
      expect(github.filesOf("gh-pages")).toEqual({ ...site, CNAME: "docs.jive.sh\n" });
    });
  }

  test("with administer, direct publish with expectedHeadSha: null creates gh-pages, corrects a wrong source, and publishes", async () => {
    seedBlobs(site);
    github.maybePages = Option.some({ ...SERVED, maybeBuildType: Option.some("workflow"), maybeSource: Option.some({ branch: "main", path: "/" }) });
    expect(await publishManifest(manifestOf(site), Option.some(Option.none()), withAdminister)).toEqual({
      status: "published",
      revision: github.head("gh-pages"),
    });
    expect(github.maybePages).toEqual(Option.some(SERVED));
    expect(github.filesOf("gh-pages")).toEqual(site);
  });

  test("turns on Enforce HTTPS with administer once the certificate exists (custom domain and github.io), idempotently", async () => {
    // Custom domain with approved certificate: turns on https_enforced while preserving cname.
    github.maybePages = Option.some({
      ...SERVED,
      maybeDomain: Option.some("docs.jive.sh"),
      maybeHttpsEnforced: Option.some(false),
      maybeHttpsCertificateState: Option.some("approved"),
    });
    expect(await deploy({ ...site, CNAME: "docs.jive.sh\n" }, withAdminister)).toEqual({
      status: "published",
      revision: github.head("gh-pages"),
    });
    expect(github.maybePages).toEqual(
      Option.some({
        ...SERVED,
        maybeDomain: Option.some("docs.jive.sh"),
        maybeHttpsEnforced: Option.some(true),
        maybeHttpsCertificateState: Option.some("approved"),
      }),
    );
    expect(pagesPuts()).toEqual([expect.objectContaining({ body: JSON.stringify({ cname: "docs.jive.sh", https_enforced: true }) })]);

    // Repeat deploy when https_enforced is already true makes zero PUTs and never queries administer.
    for (const build of github.builds) build.status = "built";
    github.requests.length = 0;
    let queries = 0;
    const counted = { ...withAdminister, ctx: { ...call.ctx, runQuery: administerQuery(ALLOW_ADMINISTER_JSON, () => (queries += 1)) } };
    expect(await deploy({ ...site, CNAME: "docs.jive.sh\n" }, counted)).toEqual({
      status: "published",
      revision: github.head("gh-pages"),
    });
    expect(writes()).toEqual([]);
    expect(queries).toBe(0);

    // Default *.github.io site (no custom domain) with https_enforced: false turns it on without sending cname.
    github.maybePages = Option.some({ ...SERVED, maybeHttpsEnforced: Option.some(false), maybeHttpsCertificateState: Option.none() });
    github.requests.length = 0;
    expect(await deploy(site, withAdminister)).toEqual({ status: "published", revision: github.head("gh-pages") });
    expect(github.maybePages).toEqual(Option.some(SERVED));
    expect(pagesPuts()).toEqual([expect.objectContaining({ body: JSON.stringify({ https_enforced: true }) })]);
  });

  test("skips Enforce HTTPS cleanly while a custom domain certificate does not exist yet, both with and without administer", async () => {
    for (const maybeHttpsCertificateState of [Option.none<string>(), Option.some("authorization_pending"), Option.some("errored")]) {
      github.maybePages = Option.some({
        ...SERVED,
        maybeDomain: Option.some("docs.jive.sh"),
        maybeHttpsEnforced: Option.some(false),
        maybeHttpsCertificateState,
      });
      github.requests.length = 0;
      expect(await deploy({ ...site, CNAME: "docs.jive.sh\n" }, call)).toEqual({
        status: "published",
        revision: github.head("gh-pages"),
      });
      expect(pagesPuts()).toEqual([]);
      expect(github.maybePages).toEqual(
        Option.some({
          ...SERVED,
          maybeDomain: Option.some("docs.jive.sh"),
          maybeHttpsEnforced: Option.some(false),
          maybeHttpsCertificateState,
        }),
      );
    }
  });

  test("without administer, refuses when certificate exists and Enforce HTTPS is off with zero PUT writes", async () => {
    for (const pages of [
      { ...SERVED, maybeDomain: Option.some("docs.jive.sh"), maybeHttpsEnforced: Option.some(false), maybeHttpsCertificateState: Option.some("approved") },
      { ...SERVED, maybeHttpsEnforced: Option.some(false), maybeHttpsCertificateState: Option.none() },
    ]) {
      github.maybePages = Option.some(pages);
      github.requests.length = 0;
      const files = Option.isSome(pages.maybeDomain) ? { ...site, CNAME: "docs.jive.sh\n" } : site;
      for (const answer of [await publishedFiles(), await stage(files), await publishManifest(manifestOf(files))]) {
        expect(answer).toEqual({
          status: "refused",
          reason: expect.stringContaining('Turning on Enforce HTTPS requires an "administer" grant on static-site-host.site "jive-sh/docs"'),
        });
      }
      expect(writes()).toEqual([]);
    }
  });

  test("fixes both wrong source and Enforce HTTPS in a single PUT when administer is held, and names both when missing", async () => {
    const pages = {
      ...SERVED,
      maybeBuildType: Option.some("workflow" as const),
      maybeSource: Option.some({ branch: "main", path: "/" }),
      maybeDomain: Option.some("docs.jive.sh"),
      maybeHttpsEnforced: Option.some(false),
      maybeHttpsCertificateState: Option.some("approved"),
    };
    github.maybePages = Option.some(pages);
    const refused = await publishManifest(manifestOf({ ...site, CNAME: "docs.jive.sh\n" }));
    expect(refused).toEqual({
      status: "refused",
      reason: expect.stringContaining(
        'Correcting the Pages source and turning on Enforce HTTPS requires an "administer" grant on static-site-host.site "jive-sh/docs"',
      ),
    });
    expect(writes()).toEqual([]);

    expect(await deploy({ ...site, CNAME: "docs.jive.sh\n" }, withAdminister)).toEqual({
      status: "published",
      revision: github.head("gh-pages"),
    });
    expect(pagesPuts()).toEqual([
      expect.objectContaining({
        body: JSON.stringify({
          cname: "docs.jive.sh",
          build_type: "legacy",
          source: { branch: "gh-pages", path: "/" },
          https_enforced: true,
        }),
      }),
    ]);
  });

  test("create, setup, and update turn on Enforce HTTPS once the certificate exists and skip while pending", async () => {
    const repository = { provider: "git-host" as const, resourceType: "repository" as const, id, system: "github" };
    github.push({ branch: "gh-pages", files: site });

    // Custom domain with pending cert: setup leaves https_enforced alone with zero PUTs.
    github.maybePages = Option.some({
      ...SERVED,
      maybeDomain: Option.some("docs.jive.sh"),
      maybeHttpsEnforced: Option.some(false),
      maybeHttpsCertificateState: Option.some("authorization_pending"),
    });
    expect(await Effect.runPromise(sites().setup({ ...call, id, repository }))).toMatchObject({ status: "ready" });
    expect(pagesPuts()).toEqual([]);

    // Once cert is approved: setup turns on https_enforced while preserving cname.
    github.maybePages = Option.some({
      ...SERVED,
      maybeDomain: Option.some("docs.jive.sh"),
      maybeHttpsEnforced: Option.some(false),
      maybeHttpsCertificateState: Option.some("approved"),
    });
    expect(await Effect.runPromise(sites().setup({ ...call, id, repository }))).toMatchObject({ status: "ready" });
    expect(pagesPuts()).toEqual([expect.objectContaining({ body: JSON.stringify({ cname: "docs.jive.sh", https_enforced: true }) })]);

    // update also turns on https_enforced once cert is approved, and skips when already true.
    github.maybePages = Option.some({ ...SERVED, maybeHttpsEnforced: Option.some(false), maybeHttpsCertificateState: Option.none() });
    github.requests.length = 0;
    expect(await Effect.runPromise(sites().update({ ...call, id, changes: {} }))).toMatchObject({ status: "ready" });
    expect(pagesPuts()).toEqual([expect.objectContaining({ body: JSON.stringify({ https_enforced: true }) })]);
    github.requests.length = 0;
    expect(await Effect.runPromise(sites().update({ ...call, id, changes: {} }))).toMatchObject({ status: "ready" });
    expect(pagesPuts()).toEqual([]);

    // create also turns on https_enforced when fixing a wrong source with a ready cert.
    github.maybePages = Option.some({
      ...SERVED,
      maybeBuildType: Option.some("workflow"),
      maybeSource: Option.some({ branch: "main", path: "/" }),
      maybeHttpsEnforced: Option.some(false),
    });
    github.requests.length = 0;
    expect(await Effect.runPromise(sites().create({ ...call, spec: { repository: { owner: "jive-sh", name: "docs" } } }))).toMatchObject({ status: "ready" });
    expect(pagesPuts()).toEqual([
      expect.objectContaining({
        body: JSON.stringify({ build_type: "legacy", source: { branch: "gh-pages", path: "/" }, https_enforced: true }),
      }),
    ]);
  });

  test("enforces immutable-ID pins before any PUT /pages write for both pinned and unpinned publish calls", async () => {
    // Pinned publish + matching pinned administer re-verifies owner before PUT /pages.
    github.maybePages = Option.some({
      ...SERVED,
      maybeBuildType: Option.some("workflow"),
      maybeSource: Option.some({ branch: "main", path: "/" }),
      maybeHttpsEnforced: Option.some(false),
    });
    expect(await deploy(site, pinnedWithAdminister)).toEqual({ status: "published", revision: github.head("gh-pages") });
    expect(pagesPuts()).toHaveLength(1);
    const paths = github.requests.map(({ path }) => path);
    paths.forEach((path, index) => {
      if (path.startsWith("repos/jive-sh/docs/")) expect(Arr.get(paths, index - 1)).toEqual(Option.some("repositories/42"));
    });

    // Owner transfer right before PUT /pages stops the write.
    github.maybePages = Option.some({ ...SERVED, maybeHttpsEnforced: Option.some(false) });
    github.requests.length = 0;
    github.onRequest = ({ method, path }) => {
      if (method === "GET" && path === "repos/jive-sh/docs/pages") github.identity.owner.id = 2002;
    };
    expect(await publishedFiles(pinnedWithAdminister)).toEqual({ status: "refused", reason: expect.stringContaining("no longer matches") });
    expect(pagesPuts()).toEqual([]);

    // Pinned publish + mismatched administer pin refuses before any write.
    github.identity.owner.id = 1001;
    github.onRequest = () => {};
    const mismatchedAdmin = { ...pinned, ctx: { ...call.ctx, runQuery: administerQuery(JSON.stringify({ status: "allowed", immutableIds: ["99"] })) } };
    expect(await publishedFiles(mismatchedAdmin)).toEqual({ status: "refused", reason: expect.stringContaining("no longer matches the pinned site grant") });
    expect(pagesPuts()).toEqual([]);

    // Unpinned publish + pinned administer verifies pin with manualRedirect before PUT /pages.
    const pinnedAdminOnly = { ...call, ctx: { ...call.ctx, runQuery: administerQuery(JSON.stringify({ status: "allowed", immutableIds: ["42"] })) } };
    github.identity.id = 43;
    expect(await publishedFiles(pinnedAdminOnly)).toEqual({ status: "refused", reason: expect.stringContaining("no longer matches the pinned site grant") });
    expect(pagesPuts()).toEqual([]);
    github.identity.id = 42;
    expect(await publishedFiles(pinnedAdminOnly)).toMatchObject({ status: "found" });
    expect(pagesPuts()).toEqual([expect.objectContaining({ body: JSON.stringify({ https_enforced: true }) })]);
  });
});
