import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { gzipSync } from "fflate";
import { Effect, Result } from "effect";
import { packTar, type TarHeader } from "modern-tar";
import { LARGEST_ARCHIVE_BYTES, LARGEST_FILE_BYTES, MOST_FILES, sitePath } from "../src/component/github/pages/archive";
import { githubPagesSites } from "../src/component/github/pages/sites";
import { FakeGitHub, gitBlobSha, serveArchive } from "./fake-github-pages";

/** The site system code against a fake GitHub with git's semantics, through real HTTP and real gzipped tar archives. */

let github: FakeGitHub;
let stops: Array<() => void> = [];
const id = "jive-sh/docs";
const site = { "index.html": "<h1>docs</h1>", ".nojekyll": "", "_astro/app.js": "console.log('é')" };

beforeEach(() => { github = new FakeGitHub(); stops = [() => github.stop()]; });
afterEach(() => { for (const stop of stops) stop(); });

const sites = () => githubPagesSites(() => ({ api: github.url, web: github.url }));
const token = { accessToken: "gho_connection", refreshToken: null };
/** The site's code needs nothing of Convex and decides nothing from who calls, so any use of `ctx` fails the test. */
const unused = () => { throw new Error("the site's code used Convex"); };
const call = { token, connection: "pages-test", immutableIds: null, parts: { owner: "jive-sh", name: "docs" }, caller: { holder: "repository:test", organization: "test" }, ctx: { runQuery: unused, runMutation: unused, runAction: unused } };

type Entry = { readonly header: Partial<TarHeader> & { name: string }; readonly body?: string | Uint8Array };
async function archiveOf(entries: ReadonlyArray<Entry>): Promise<Uint8Array<ArrayBuffer>> {
  const tar = await packTar(entries.map(({ header, body }) => {
    const bytes = typeof body === "string" ? new TextEncoder().encode(body) : body ?? new Uint8Array(0);
    return { header: { size: bytes.byteLength, ...header }, body: bytes };
  }));
  return Bun.gzipSync(tar) as Uint8Array<ArrayBuffer>;
}
const filesOf = (files: Readonly<Record<string, string | Uint8Array>>): ReadonlyArray<Entry> => Object.entries(files).map(([name, body]) => ({ header: { name }, body }));

async function publishBytes(bytes: Uint8Array<ArrayBuffer>, message = "Deploy jive-sh/docs@abc to Production") {
  const archive = serveArchive(bytes);
  stops.push(archive.stop);
  const result = await Effect.runPromise(Effect.result(sites().publish({ ...call, id, archiveUrl: archive.url, message })));
  return { answer: Result.isSuccess(result) ? result.success : { status: "failed" as const, reason: result.failure.message }, archive };
}
const publish = async (files: Readonly<Record<string, string | Uint8Array>>) => (await publishBytes(await archiveOf(filesOf(files)))).answer;
const writes = () => github.requests.filter(({ method }) => method !== "GET");
const branchMoves = () => writes().filter(({ path }) => path.includes("git/refs"));

test("refuses every operation with a pinned grant before reading GitHub's address or making an HTTP request", async () => {
  const pinned = { ...call, id, immutableIds: ["12345"] };
  const pages = githubPagesSites(unused);
  const archive = serveArchive(await archiveOf(filesOf(site)));
  stops.push(archive.stop);
  const operations: ReadonlyArray<Effect.Effect<unknown, { readonly message: string }>> = [
    pages.create({ ...pinned, spec: { repository: pinned.parts } }),
    pages.get(pinned),
    pages.list({ ...pinned, parent: { owner: pinned.parts.owner } }),
    pages.update({ ...pinned, changes: { domain: null } }),
    pages.remove(pinned),
    pages.provision(pinned),
    pages.publish({ ...pinned, archiveUrl: archive.url, message: "Deploy" }),
    pages.publication({ ...pinned, revision: "a".repeat(40) }),
  ];
  for (const operation of operations) {
    const result = await Effect.runPromise(Effect.result(operation));
    expect(Result.isFailure(result) && result.failure.message).toContain("immutable ID grant");
  }
  expect(github.requests).toEqual([]);
  expect(archive.authorizations).toEqual([]);
});

describe("verified repository publishing", () => {
  const scoped = { ...call, id, immutableIds: ["42"], caller: { ...call.caller, holder: "pages-deploy:1001:42" } };
  const scopedArchive = async () => {
    const archive = serveArchive(await archiveOf(filesOf(site)));
    stops.push(archive.stop);
    return archive;
  };

  test("publishes and reads back the verified repository, without touching Pages settings or another branch", async () => {
    const main = github.push({ branch: "main", files: { "README.md": "source" } });
    const archive = await scopedArchive();
    const published = await Effect.runPromise(sites().publish({ ...scoped, archiveUrl: archive.url, message: "Deploy docs" }));
    expect(published).toEqual({ status: "published", revision: github.refs.get("gh-pages")! });
    const revision = github.refs.get("gh-pages")!;
    github.builds[0]!.status = "built";
    expect(await Effect.runPromise(sites().publication({ ...scoped, revision }))).toEqual({ status: "served" });
    expect(github.filesOf("gh-pages")).toEqual(site);
    expect(github.refs.get("main")).toBe(main);
    expect(github.requests.every(({ path }) => path === "repositories/42" || path.startsWith("repos/jive-sh/docs/"))).toBe(true);
    expect(writes().every(({ path }) => path.startsWith("repos/jive-sh/docs/git/"))).toBe(true);
    expect(archive.authorizations).toEqual([null]);
  });

  test.each([
    { name: "another owner ID", identity: { owner: { id: 2002, login: "jive-sh" } } },
    { name: "a reused repository name", identity: { id: 43 } },
    { name: "another repository name", identity: { name: "server" } },
  ])("refuses $name before archive download or GitHub writes", async ({ identity }) => {
    github.identity = { ...github.identity, ...identity };
    const archive = await scopedArchive();
    await expect(Effect.runPromise(sites().publish({ ...scoped, archiveUrl: archive.url, message: "Deploy docs" }))).rejects.toThrow("no longer matches");
    expect(writes()).toEqual([]);
    expect(archive.authorizations).toEqual([]);
  });

  test("a transfer before the branch move stops publication", async () => {
    const head = github.push({ branch: "gh-pages", files: { "index.html": "old" } });
    const archive = await scopedArchive();
    github.onRequest = ({ path }) => {
      if (path.endsWith("git/commits")) github.identity.owner.id = 2002;
    };
    await expect(Effect.runPromise(sites().publish({ ...scoped, archiveUrl: archive.url, message: "Deploy docs" }))).rejects.toThrow("no longer matches");
    expect(github.refs.get("gh-pages")).toBe(head);
    expect(branchMoves()).toEqual([]);
  });

  test("a transfer between the owner check and the branch move leaves gh-pages where it was", async () => {
    const head = github.push({ branch: "gh-pages", files: { "index.html": "old" } });
    const archive = await scopedArchive();
    // GitHub answers a moved repository's old owner and name with a redirect; its numeric ID would still follow it.
    github.intercept = ({ method, path }) => method === "PATCH" && path === "repos/jive-sh/docs/git/refs/heads/gh-pages"
      ? Response.json({ message: "Moved Permanently" }, { status: 307, headers: { location: `${github.url}/repositories/42/git/refs/heads/gh-pages` } })
      : null;
    await expect(Effect.runPromise(sites().publish({ ...scoped, archiveUrl: archive.url, message: "Deploy docs" }))).rejects.toThrow("HTTP 307");
    expect(github.refs.get("gh-pages")).toBe(head);
    expect(github.requests.some(({ path }) => path.startsWith("repositories/42/git/"))).toBe(false);
  });

  test("refuses a mismatched or unpinned grant before any request", async () => {
    for (const immutableIds of [null, ["43"], ["42", "43"]]) {
      await expect(Effect.runPromise(sites().publication({ ...scoped, immutableIds, revision: "rev" }))).rejects.toThrow("immutable ID grant");
    }
    expect(github.requests).toEqual([]);
  });
});

describe("publish", () => {
  test("makes the branch hold exactly the archive's files, in one commit on the head it read", async () => {
    const head = github.push({ branch: "gh-pages", files: { "index.html": "old", "gone.html": "gone", ".nojekyll": "" }, build: "built" });
    const answer = await publish(site);
    expect(answer.status).toBe("published");
    expect(github.filesOf("gh-pages")).toEqual(site);
    const commit = github.commits.get(github.refs.get("gh-pages")!)!;
    expect({ parents: commit.parents, message: commit.message }).toEqual({ parents: [head], message: "Deploy jive-sh/docs@abc to Production" });
    expect(answer).toEqual({ status: "published", revision: github.refs.get("gh-pages")! });
    expect(branchMoves()).toEqual([expect.objectContaining({ method: "PATCH", body: { sha: github.refs.get("gh-pages"), force: false } })]);
  });

  test("gives GitHub only the contents it doesn't have", async () => {
    github.push({ branch: "gh-pages", files: { ...site, "index.html": "old" }, build: "built" });
    await publish(site);
    const contents = writes().filter(({ path }) => path.endsWith("git/trees")).flatMap(({ body }) => body.tree).filter(({ content }: { content?: string }) => content !== undefined);
    expect(contents).toEqual([expect.objectContaining({ path: "index.html", content: "<h1>docs</h1>" })]);
    expect(writes().filter(({ path }) => path.endsWith("git/blobs"))).toEqual([]);
  });

  test("keeps every byte of files that aren't text, a BOM and CRLF included", async () => {
    const binary = Uint8Array.from({ length: 70_000 }, (_, index) => (index * 7) % 256);
    const bom = new Uint8Array([0xef, 0xbb, 0xbf, 0x61, 0x0d, 0x0a]);
    const nul = new Uint8Array([0x61, 0x00, 0x62]);
    expect((await publish({ ...site, "a.png": binary, "bom.txt": bom, "nul.txt": nul })).status).toBe("published");
    const tree = github.trees.get(github.commits.get(github.refs.get("gh-pages")!)!.tree)!;
    expect({ png: tree.get("a.png"), bom: tree.get("bom.txt"), nul: tree.get("nul.txt") }).toEqual({ png: gitBlobSha(binary), bom: gitBlobSha(bom), nul: gitBlobSha(nul) });
  });

  test("makes the branch when the repository has none yet", async () => {
    expect((await publish(site)).status).toBe("published");
    expect(github.filesOf("gh-pages")).toEqual(site);
    expect(github.commits.get(github.refs.get("gh-pages")!)!.parents).toEqual([]);
  });

  for (const { name, branch } of [{ name: "that already has the branch", branch: true }, { name: "publishing first on a new branch", branch: false }]) {
    test(`a concurrent deploy ${name} is refused, and what it published stays`, async () => {
      if (branch) github.push({ branch: "gh-pages", files: { "index.html": "old" } });
      let other = "";
      github.onRequest = ({ method, path }) => {
        if (method === "POST" && path.endsWith("git/commits") && other === "") other = github.push({ branch: "gh-pages", files: { "index.html": "theirs" } });
      };
      const answer = await publish(site);
      expect(answer).toEqual({ status: "refused", reason: expect.stringContaining("gh-pages moved while this deploy ran") });
      expect(github.refs.get("gh-pages")).toBe(other);
      expect(github.filesOf("gh-pages")).toEqual({ "index.html": "theirs" });
    });
  }

  test("a repository without a Pages site is missing, and nothing is written", async () => {
    github.pages = null;
    expect(await publish(site)).toEqual({ status: "missing" });
    expect(writes()).toEqual([]);
  });

  for (const { name, pages, reason } of [
    { name: "GitHub Actions", pages: { build_type: "workflow" as const, source: { branch: "main", path: "/" }, cname: null }, reason: "its Pages source is GitHub Actions" },
    { name: "another branch", pages: { build_type: "legacy" as const, source: { branch: "main", path: "/" }, cname: null }, reason: "its Pages source is the branch main at /" },
    { name: "another folder", pages: { build_type: "legacy" as const, source: { branch: "gh-pages", path: "/docs" }, cname: null }, reason: "its Pages source is the branch gh-pages at /docs" },
    { name: "no source", pages: { build_type: null, source: undefined, cname: null }, reason: "its Pages source isn't set" },
  ]) {
    test(`a site served from ${name} is refused before anything is written`, async () => {
      github.pages = pages;
      const answer = await publish(site);
      expect(answer).toEqual({ status: "refused", reason: expect.stringContaining(reason) });
      expect(writes()).toEqual([]);
    });
  }

  for (const { name, cname, files, reason } of [
    { name: "names a domain the site isn't served at", cname: null, files: { ...site, CNAME: "evil.example.com\n" }, reason: "the archive's CNAME names evil.example.com" },
    { name: "names another domain", cname: "docs.jive.sh", files: { ...site, CNAME: "evil.example.com\n" }, reason: "publishing doesn't change a site's domain" },
    { name: "drops the domain", cname: "docs.jive.sh", files: site, reason: "names no domain but the site is served at docs.jive.sh" },
    { name: "has no index.html", cname: null, files: { ".nojekyll": "" }, reason: "no index.html at its root" },
    { name: "has no .nojekyll", cname: null, files: { "index.html": "" }, reason: "no .nojekyll at its root" },
  ]) {
    test(`an archive that ${name} is refused, and the branch doesn't move`, async () => {
      github.pages = { build_type: "legacy", source: { branch: "gh-pages", path: "/" }, cname };
      const head = github.push({ branch: "gh-pages", files: { "index.html": "old" } });
      expect(await publish(files)).toEqual({ status: "refused", reason: expect.stringContaining(reason) });
      expect(github.refs.get("gh-pages")).toBe(head);
      expect(branchMoves()).toEqual([]);
    });
  }

  test("the site's own domain, in any case and with a newline, is published", async () => {
    github.pages = { build_type: "legacy", source: { branch: "gh-pages", path: "/" }, cname: "docs.jive.sh" };
    expect((await publish({ ...site, CNAME: "Docs.Jive.sh\n" })).status).toBe("published");
  });

  describe("a site the branch already holds", () => {
    for (const status of ["built", "building", "queued"]) {
      test(`whose build is ${status} is answered with that commit, and nothing is pushed`, async () => {
        const head = github.push({ branch: "gh-pages", files: site, build: status });
        expect(await publish(site)).toEqual({ status: "published", revision: head });
        expect(branchMoves()).toEqual([]);
      });
    }
    for (const status of ["errored", undefined]) {
      test(`whose build ${status === undefined ? "never ran" : "failed"} is pushed again as a new commit, which starts a build`, async () => {
        const head = github.push({ branch: "gh-pages", files: site, ...(status === undefined ? {} : { build: status }) });
        const answer = await publish(site);
        expect(answer.status).toBe("published");
        expect(github.refs.get("gh-pages")).not.toBe(head);
        expect(github.commits.get(github.refs.get("gh-pages")!)!.parents).toEqual([head]);
      });
    }
  });

  test("a tree GitHub made of anything else is never moved to", async () => {
    const head = github.push({ branch: "gh-pages", files: { "index.html": "old" } });
    github.onRequest = ({ method, path }) => {
      // The new tree is read back once it is made: what GitHub shows for it then has a file this didn't publish.
      const tree = /git\/trees\/(.+)$/.exec(path);
      if (method === "GET" && tree !== null && tree[1] !== github.commits.get(head)!.tree) github.trees.set(tree[1]!, new Map([...github.trees.get(tree[1]!)!, ["extra.html", gitBlobSha(new Uint8Array(0))]]));
    };
    const answer = await publish(site);
    expect(answer).toEqual({ status: "failed", reason: expect.stringContaining("GitHub's tree isn't the site this published") });
    expect(github.refs.get("gh-pages")).toBe(head);
  });

  test("GitHub's throttling is waited out, and its refusal is the reason once it isn't", async () => {
    let throttled = 0;
    github.intercept = ({ path }) => path.endsWith("git/commits") && throttled++ === 0 ? Response.json({ message: "You have exceeded a secondary rate limit" }, { status: 403, headers: { "retry-after": "1" } }) : null;
    expect((await publish(site)).status).toBe("published");
    github.intercept = ({ path }) => path.endsWith("git/commits") ? Response.json({ message: "You have exceeded a secondary rate limit" }, { status: 403, headers: { "retry-after": "3600" } }) : null;
    expect(await publish({ ...site, "new.html": "new" })).toEqual({ status: "failed", reason: expect.stringContaining("GitHub is limiting this account's requests") });
  });
});

describe("the token", () => {
  test("goes to GitHub's API alone, never to the archive's address", async () => {
    const { archive } = await publishBytes(await archiveOf(filesOf(site)));
    expect(archive.authorizations).toEqual([null]);
    expect(new Set(github.requests.map(({ authorization }) => authorization))).toEqual(new Set(["Bearer gho_connection"]));
  });

  test("is in no failure's reason", async () => {
    github.token = "another";
    const refused = await publish(site);
    expect(refused).toEqual({ status: "failed", reason: "GitHub answered repos/jive-sh/docs/pages with HTTP 401: Bad credentials" });
    github.stop();
    const unreachable = await publish(site);
    expect(unreachable.status).toBe("failed");
    expect(JSON.stringify([refused, unreachable])).not.toContain("gho_connection");
  });
});

describe("the archive", () => {
  for (const path of ["../evil", "a/../../evil", "/etc/passwd", ".git/config", "a/.GIT/hooks/x", ".github/workflows/x.yml", ".GitHub/x", "git~1/x", "a\\b", "a\nb"]) {
    test(`a file named ${JSON.stringify(path)} is refused`, async () => {
      expect(sitePath(path)).toHaveProperty("reason");
      const { answer } = await publishBytes(await archiveOf([...filesOf(site), { header: { name: path }, body: "x" }]));
      expect(answer.status).toBe("refused");
      expect(branchMoves()).toEqual([]);
    });
  }

  for (const type of ["symlink", "link"] as const) {
    test(`a ${type} is refused`, async () => {
      const { answer } = await publishBytes(await archiveOf([...filesOf(site), { header: { name: "x", type, linkname: "index.html", size: 0 } }]));
      expect(answer).toEqual({ status: "refused", reason: expect.stringContaining(`is a ${type}, not a file`) });
    });
  }

  test("the same path twice is refused, ./ in front of it or not", async () => {
    const { answer } = await publishBytes(await archiveOf([...filesOf(site), { header: { name: "./index.html" }, body: "again" }]));
    expect(answer).toEqual({ status: "refused", reason: expect.stringContaining("twice") });
  });

  test("a file past the largest size is refused", async () => {
    const { answer } = await publishBytes(await archiveOf([...filesOf(site), { header: { name: "big.bin" }, body: new Uint8Array(LARGEST_FILE_BYTES + 1) }]));
    expect(answer).toEqual({ status: "refused", reason: expect.stringContaining(`larger than ${LARGEST_FILE_BYTES}`) });
  });

  test("an archive that inflates past the largest site is refused before it is all inflated", async () => {
    // 110 files of 1 MiB of zeros: about 110 KiB of gzip.
    const zeros = new Uint8Array(1024 * 1024);
    const { answer } = await publishBytes(await archiveOf([...filesOf(site), ...Array.from({ length: 110 }, (_, index) => ({ header: { name: `z${index}` }, body: zeros }))]));
    expect(answer).toEqual({ status: "refused", reason: expect.stringContaining("bytes unpacked") });
  }, 60_000);

  test("more files than the most a site may have are refused", async () => {
    const { answer } = await publishBytes(await archiveOf([...filesOf(site), ...Array.from({ length: MOST_FILES }, (_, index) => ({ header: { name: `f${index}` }, body: "" }))]));
    expect(answer).toEqual({ status: "refused", reason: expect.stringContaining(`more than ${MOST_FILES} files`) });
  }, 60_000);

  for (const { name, bytes } of [
    { name: "not gzip", bytes: new TextEncoder().encode("hello, this is not a gzip archive at all") },
    { name: "gzip of something else", bytes: gzipSync(new TextEncoder().encode("x".repeat(2000))) },
  ]) {
    test(`${name} is refused`, async () => {
      const { answer } = await publishBytes(bytes as Uint8Array<ArrayBuffer>);
      expect(answer.status).toBe("refused");
      expect(branchMoves()).toEqual([]);
    });
  }

  test("one cut short is refused", async () => {
    const whole = await archiveOf(filesOf({ ...site, "random.bin": crypto.getRandomValues(new Uint8Array(40_000)) }));
    const { answer } = await publishBytes(whole.slice(0, 20_000));
    expect(answer.status).toBe("refused");
    expect(branchMoves()).toEqual([]);
  });

  test("one larger than the largest is refused, without waiting for the rest of its download", async () => {
    const random = () => crypto.getRandomValues(new Uint8Array(65_536));
    const chunk = (length: number) => { const bytes = new Uint8Array(length); for (let at = 0; at < length; at += 65_536) bytes.set(random().subarray(0, Math.min(65_536, length - at)), at); return bytes; };
    const { answer } = await publishBytes(await archiveOf([...filesOf(site), ...[0, 1, 2].map((index) => ({ header: { name: `r${index}.bin` }, body: chunk(7.5 * 1024 * 1024) }))]));
    expect(answer).toEqual({ status: "refused", reason: expect.stringContaining(`larger than ${LARGEST_ARCHIVE_BYTES}`) });
  }, 60_000);

  test("one GNU tar made, its long paths and folders included, is read", async () => {
    const root = `${import.meta.dir}/../node_modules/.cache/tar-test`;
    const long = `${"deep/".repeat(40)}page.html`;
    await Bun.write(`${root}/index.html`, "<h1>docs</h1>");
    await Bun.write(`${root}/.nojekyll`, "");
    await Bun.write(`${root}/${long}`, "long");
    const tar = Bun.spawn(["tar", "-czf", "-", "-C", root, "."], { stdout: "pipe" });
    const bytes = new Uint8Array(await new Response(tar.stdout).arrayBuffer());
    expect((await publishBytes(bytes)).answer.status).toBe("published");
    expect(Object.keys(github.filesOf("gh-pages")).sort()).toEqual([".nojekyll", long, "index.html"].sort());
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
      const commit = github.push({ branch: "gh-pages", files: site, build: status });
      expect(await publication(commit)).toEqual(answer as never);
    });
  }
  test("a commit GitHub hasn't built yet is building, whatever the latest build is", async () => {
    github.push({ branch: "gh-pages", files: site, build: "built" });
    expect(await publication("0".repeat(40))).toEqual({ status: "building" });
  });
  test("a commit an even newer deploy followed is still answered by its own build", async () => {
    const commit = github.push({ branch: "gh-pages", files: site, build: "built" });
    github.push({ branch: "gh-pages", files: { "index.html": "newer" }, build: "building" });
    expect(await publication(commit)).toEqual({ status: "served" });
  });
  test("a repository without a Pages site is missing", async () => {
    github.pages = null;
    expect(await publication("0".repeat(40))).toEqual({ status: "missing" });
  });
});

describe("provision", () => {
  const provision = () => Effect.runPromise(sites().provision({ ...call, id }));
  const path = `repos/${id}/pages`;
  const ready = { status: "ready", resource: { id, url: "https://jive-sh.github.io/docs/", domain: null, revision: null } };
  const created = { build_type: "workflow" as const, source: undefined, cname: null };
  const onlyCreate = () => expect(writes()).toEqual([
    { method: "POST", path, body: { build_type: "workflow" }, authorization: "Bearer gho_connection" },
  ]);

  test.each([
    { name: "no publishing branch", branch: false },
    { name: "unrelated files and a CNAME on gh-pages", branch: true },
  ])("creates once with $name and never selects a branch", async ({ branch }) => {
    github.pages = null;
    github.push({ branch: "main", files: { "index.html": "source" } });
    if (branch) github.push({ branch: "gh-pages", files: { "index.html": "private", CNAME: "other.example" } });
    const refs = new Map(github.refs);
    expect(await provision()).toEqual(ready);
    expect(await provision()).toEqual(ready);
    onlyCreate();
    expect(github.pages).toEqual(created);
    expect(github.refs).toEqual(refs);
    expect(github.builds).toEqual([]);
    expect(github.requests.map((request) => request.path)).toEqual([path, `repos/${id}`, path, path, path]);
  });

  test.each([
    { name: "GitHub Actions", type: "workflow", branch: "main", root: "/" },
    { name: "another publishing branch", type: "legacy", branch: "main", root: "/docs" },
    { name: "the publishing branch", type: "legacy", branch: "gh-pages", root: "/" },
  ] as const)("keeps $name and the site's domain", async ({ type, branch, root }) => {
    const settings = { build_type: type, source: { branch, path: root }, cname: "docs.example.org" };
    github.pages = structuredClone(settings);
    const revision = github.push({ branch: "gh-pages", files: site });
    const expected = { status: "ready", resource: {
      id, url: "https://docs.example.org/", domain: "docs.example.org", revision: branch === "gh-pages" ? revision : null,
    } };
    expect(await provision()).toEqual(expected);
    expect(await provision()).toEqual(expected);
    expect(github.pages).toEqual(settings);
    expect(writes()).toEqual([]);
  });

  test("a lost response after creation converges on retry without a second write", async () => {
    github.pages = null;
    github.intercept = ({ method }) => {
      if (method !== "POST") return null;
      github.pages = created;
      return new Response("upstream unavailable", { status: 502 });
    };
    await expect(provision()).rejects.toThrow("HTTP 502");
    expect(await provision()).toEqual(ready);
    onlyCreate();
  });

  test("a concurrent creator must leave a confirmed workflow site", async () => {
    github.pages = null;
    github.onRequest = ({ method }) => { if (method === "POST") github.pages = created; };
    expect(await provision()).toEqual(ready);
    onlyCreate();
    expect(github.requests.at(-1)).toMatchObject({ method: "GET", path });
  });

  test.each([
    { name: "a conflict without a site", status: 409 },
    { name: "missing write access", status: 403 },
    { name: "an unsupported creation request", status: 422 },
  ])("refuses $name without switching to branch publication", async ({ status }) => {
    github.pages = null;
    github.intercept = ({ method }) => method === "POST" ? Response.json({ message: "refused" }, { status }) : null;
    await expect(provision()).rejects.toThrow();
    onlyCreate();
    expect(github.pages).toBeNull();
  });

  test("refuses a changed source on readback and leaves it untouched", async () => {
    github.pages = null;
    const other = { build_type: "legacy" as const, source: { branch: "main", path: "/" }, cname: "other.example" };
    github.onRequest = ({ method, path: target }) => {
      if (method === "GET" && target === path && github.pages !== null) github.pages = structuredClone(other);
    };
    await expect(provision()).rejects.toThrow("workflow site");
    expect(github.pages).toEqual(other);
    onlyCreate();
  });

  test.each([
    { name: "site lookup", method: "GET", target: path },
    { name: "repository lookup", method: "GET", target: `repos/${id}` },
    { name: "site creation", method: "POST", target: path },
    { name: "revision lookup", method: "GET", target: `repos/${id}/git/ref/heads/gh-pages` },
  ])("never follows a same-host redirect during $name", async ({ method, target }) => {
    if (!target.includes("/git/")) github.pages = null;
    github.intercept = (request) => request.method === method && request.path === target
      ? new Response(null, { status: 307, headers: { location: github.url + "/repos/other/private/pages" } })
      : null;
    await expect(provision()).rejects.toThrow("HTTP 307");
    expect(github.requests.every((request) => request.path === `repos/${id}` || request.path.startsWith(`repos/${id}/`))).toBe(true);
  });

  test.each([
    { name: "a missing publishing mode", change: { build_type: null } },
    { name: "a legacy site without a source", change: { build_type: "legacy" } },
    { name: "a missing API address", change: { url: undefined } },
    { name: "an invalid public address", change: { html_url: "not a URL" } },
  ])("refuses $name without writing", async ({ change }) => {
    github.intercept = () => Response.json({
      url: `${github.url}/${path}`, html_url: ready.resource.url, build_type: "workflow", cname: null, ...change,
    });
    await expect(provision()).rejects.toThrow();
    expect(writes()).toEqual([]);
  });

  test("a rejected site lookup is never permission to create", async () => {
    github.intercept = () => Response.json({ message: "Forbidden" }, { status: 403 });
    await expect(provision()).rejects.toThrow("HTTP 403");
    expect(github.requests.map(({ method, path }) => ({ method, path }))).toEqual([{ method: "GET", path }]);
  });

  test("a hidden site is not missing when its repository reports Pages enabled", async () => {
    github.intercept = (request) => request.path === path ? Response.json({ message: "Not Found" }, { status: 404 }) : null;
    await expect(provision()).rejects.toThrow();
    expect(writes()).toEqual([]);
  });

  test.each([{ missing: true }, { missing: false }])("rejects a different repository (missing: $missing)", async ({ missing }) => {
    if (missing) github.pages = null;
    github.identity.name = "private";
    await expect(provision()).rejects.toThrow();
    expect(writes()).toEqual([]);
  });
});

describe("create", () => {
  const create = (domain?: string) => Effect.runPromise(sites().create({ ...call, spec: { repository: { owner: "jive-sh", name: "docs" }, ...(domain === undefined ? {} : { domain }) } }));
  test("changes nothing on a site that is already right, its domain included", async () => {
    github.pages = { build_type: "legacy", source: { branch: "gh-pages", path: "/" }, cname: "docs.jive.sh" };
    const head = github.push({ branch: "gh-pages", files: site });
    expect(await create("docs.jive.sh")).toEqual({ status: "ready", resource: { id, url: "https://docs.jive.sh/", domain: "docs.jive.sh", revision: head } });
    expect(await create()).toEqual({ status: "ready", resource: { id, url: "https://docs.jive.sh/", domain: "docs.jive.sh", revision: head } });
    expect(writes()).toEqual([]);
  });
  test("makes the branch and the site when there is neither", async () => {
    github.pages = null;
    expect((await create("docs.jive.sh")).status).toBe("ready");
    expect(github.pages as unknown).toEqual({ build_type: "legacy", source: { branch: "gh-pages", path: "/" }, cname: "docs.jive.sh" });
    expect(github.filesOf("gh-pages")).toEqual({ ".nojekyll": "" });
  });
  test("makes the site of a branch that exists without touching it", async () => {
    github.pages = null;
    const head = github.push({ branch: "gh-pages", files: site });
    expect((await create()).status).toBe("ready");
    expect(github.refs.get("gh-pages")).toBe(head);
  });
  test("corrects a source that is wrong", async () => {
    github.pages = { build_type: "workflow", source: { branch: "main", path: "/" }, cname: "docs.jive.sh" };
    github.push({ branch: "gh-pages", files: site });
    expect((await create()).status).toBe("ready");
    expect(github.pages as unknown).toEqual({ build_type: "legacy", source: { branch: "gh-pages", path: "/" }, cname: "docs.jive.sh" });
  });
});

describe("get, list, update and remove", () => {
  test("get finds the site, or says it is missing", async () => {
    const head = github.push({ branch: "gh-pages", files: site });
    expect(await Effect.runPromise(sites().get({ ...call, id }))).toEqual({ status: "found", resource: { id, url: "https://jive-sh.github.io/docs/", domain: null, revision: head } });
    github.pages = null;
    expect(await Effect.runPromise(sites().get({ ...call, id }))).toEqual({ status: "missing" });
  });
  test("list names the owner's repositories that have a site", async () => {
    expect(await Effect.runPromise(sites().list({ ...call, parent: { owner: "jive-sh" } }))).toEqual([{ id, url: "https://jive-sh.github.io/docs/", domain: null, revision: null }]);
  });
  test("update sets and clears the domain", async () => {
    expect((await Effect.runPromise(sites().update({ ...call, id, changes: { domain: "docs.jive.sh" } })) as { status: string }).status).toBe("ready");
    expect(github.pages!.cname).toBe("docs.jive.sh");
    await Effect.runPromise(sites().update({ ...call, id, changes: { domain: null } }));
    expect(github.pages!.cname).toBeNull();
  });
  test("remove removes the site, and a second time says it is missing", async () => {
    expect(await Effect.runPromise(sites().remove({ ...call, id }))).toEqual({ status: "removed" });
    expect(await Effect.runPromise(sites().remove({ ...call, id }))).toEqual({ status: "missing" });
  });
  for (const bad of ["docs", "jive-sh/docs/extra", "jive-sh/..", "../docs", "jive-sh/a b", "jive-sh/do%2fcs"]) {
    test(`the id ${JSON.stringify(bad)} names no repository, and GitHub is asked nothing`, async () => {
      const result = await Effect.runPromise(Effect.result(sites().get({ ...call, id: bad })));
      expect(Result.isFailure(result)).toBe(true);
      await expect(Effect.runPromise(sites().provision({ ...call, id: bad }))).rejects.toThrow("owner/name");
      expect(github.requests).toEqual([]);
    });
  }
});
