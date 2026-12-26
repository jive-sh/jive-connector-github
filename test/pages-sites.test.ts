import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { gzipSync } from "fflate";
import { Effect, Option, Result } from "effect";
import { packTar } from "modern-tar";
import { LARGEST_ARCHIVE_BYTES, LARGEST_FILE_BYTES, MOST_FILES, sitePath } from "../src/component/github/pages/archive";
import { githubPagesSites } from "../src/component/github/pages/sites";
import { FakeGitHub, gitBlobSha, NewTree, SERVED, serveArchive } from "./fake-github-pages";
import { bodyOf, withoutDomain } from "./json";

/** The site system code against a fake GitHub with git's semantics, through real HTTP and real gzipped tar archives. */

let github: FakeGitHub;
let stops: Array<() => void> = [];
const id = "jive-sh/docs";
const site = { "index.html": "<h1>docs</h1>", ".nojekyll": "", "_astro/app.js": "console.log('é')" };

beforeEach(() => {
  github = new FakeGitHub();
  stops = [() => github.stop()];
});
afterEach(() => {
  for (const stop of stops) stop();
});

const sites = () => githubPagesSites(() => ({ api: github.url, web: github.url }));
const token = { accessToken: "gho_connection", maybeRefreshToken: Option.none() };
/** The site's code needs nothing of Convex and decides nothing from who calls, so any use of `ctx` fails the test. */
const unused = () => {
  throw new Error("the site's code used Convex");
};
const call = {
  token,
  maybeImmutableIds: Option.none(),
  connection: "connection",
  parts: { owner: "jive-sh", name: "docs" },
  caller: { holder: "repository:test", organization: "test" },
  ctx: { runQuery: unused, runMutation: unused, runAction: unused },
};

type Entry = Parameters<typeof packTar>[0][number];
const fileOf = (name: string, body: string | Uint8Array): Entry => {
  const bytes = typeof body === "string" ? new TextEncoder().encode(body) : body;
  return { header: { name, size: bytes.byteLength }, body: bytes };
};
const archiveOf = async (entries: ReadonlyArray<Entry>): Promise<Uint8Array<ArrayBuffer>> => new Uint8Array(Bun.gzipSync(await packTar([...entries])));
const filesOf = (files: Readonly<Record<string, string | Uint8Array>>): ReadonlyArray<Entry> => Object.entries(files).map(([name, body]) => fileOf(name, body));

async function publishBytes(bytes: Uint8Array<ArrayBuffer>, message = "Deploy jive-sh/docs@abc to Production") {
  const archive = serveArchive(bytes);
  stops.push(archive.stop);
  const result = await Effect.runPromise(Effect.result(sites().publish({ ...call, id, archiveUrl: archive.url, message })));
  // The component answers a failure as a refusal with its reason, so both read the same to a caller.
  return {
    answer: Result.isSuccess(result)
      ? result.success
      : { status: "refused" as const, reason: result.failure._tag === "SignInExpired" ? result.failure._tag : result.failure.message },
    archive,
  };
}
const publish = async (files: Readonly<Record<string, string | Uint8Array>>) => (await publishBytes(await archiveOf(filesOf(files)))).answer;
const writes = () => github.requests.filter(({ method }) => method !== "GET");
const branchMoves = () => writes().filter(({ path }) => path.includes("git/refs"));

test("refuses every non-publication operation with a pinned grant, and publication with an invalid pin, before reading GitHub's address or making an HTTP request", async () => {
  const pinned = { ...call, id, maybeImmutableIds: Option.some(["12345"]) };
  const pages = githubPagesSites(unused);
  const archive = serveArchive(await archiveOf(filesOf(site)));
  stops.push(archive.stop);
  const operations = [
    pages.create({ ...pinned, spec: { repository: pinned.parts } }),
    pages.setup({ ...pinned, repository: { provider: "git-host", resourceType: "repository", id } }),
    pages.get(pinned),
    pages.list({ ...pinned, parent: { owner: pinned.parts.owner } }),
    pages.update({ ...pinned, changes: withoutDomain }),
    pages.remove(pinned),
    pages.publish({ ...pinned, archiveUrl: archive.url, message: "Deploy" }),
    pages.publication({ ...pinned, maybeImmutableIds: Option.some([]), revision: "a".repeat(40) }),
    pages.publication({ ...pinned, maybeImmutableIds: Option.some(["not-a-number"]), revision: "a".repeat(40) }),
  ];
  for (const operation of operations) {
    const result = await Effect.runPromise(Effect.result<unknown, unknown, never>(operation));
    expect(result).toEqual(Result.fail(expect.objectContaining({ message: expect.stringContaining("immutable ID grant") })));
  }
  expect(github.requests).toEqual([]);
  expect(archive.authorizations).toEqual([]);
});

describe("verified repository publishing", () => {
  const scoped = { ...call, id, maybeImmutableIds: Option.some(["42"]), caller: { ...call.caller, holder: "pages-deploy:1001:42" } };
  const scopedArchive = async () => {
    const archive = serveArchive(await archiveOf(filesOf(site)));
    stops.push(archive.stop);
    return archive;
  };

  test("publishes and reads back the verified repository, without touching Pages settings or another branch", async () => {
    const main = github.push({ branch: "main", files: { "README.md": "source" } });
    const archive = await scopedArchive();
    const published = await Effect.runPromise(sites().publish({ ...scoped, archiveUrl: archive.url, message: "Deploy docs" }));
    const revision = github.head("gh-pages");
    expect(published).toEqual({ status: "published", revision });
    for (const build of github.builds) build.status = "built";
    expect(await Effect.runPromise(sites().publication({ ...scoped, revision }))).toEqual({ status: "served" });
    expect(github.filesOf("gh-pages")).toEqual(site);
    expect(github.head("main")).toBe(main);
    expect(github.requests.every(({ path }) => path === "repositories/42" || path.startsWith("repos/jive-sh/docs/"))).toBe(true);
    expect(writes().every(({ path }) => path.startsWith("repos/jive-sh/docs/git/"))).toBe(true);
    expect(archive.authorizations).toEqual([Option.none()]);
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
    expect(github.head("gh-pages")).toBe(head);
    expect(branchMoves()).toEqual([]);
  });

  test("a transfer between the owner check and the branch move leaves gh-pages where it was", async () => {
    const head = github.push({ branch: "gh-pages", files: { "index.html": "old" } });
    const archive = await scopedArchive();
    // GitHub answers a moved repository's old owner and name with a redirect; its numeric ID would still follow it.
    github.intercept = ({ method, path }) =>
      method === "PATCH" && path === "repos/jive-sh/docs/git/refs/heads/gh-pages"
        ? Option.some(
            Response.json({ message: "Moved Permanently" }, { status: 307, headers: { location: `${github.url}/repositories/42/git/refs/heads/gh-pages` } }),
          )
        : Option.none();
    await expect(Effect.runPromise(sites().publish({ ...scoped, archiveUrl: archive.url, message: "Deploy docs" }))).rejects.toThrow("HTTP 307");
    expect(github.head("gh-pages")).toBe(head);
    expect(github.requests.some(({ path }) => path.startsWith("repositories/42/git/"))).toBe(false);
  });

  test("refuses a mismatched or unpinned grant before any request", async () => {
    for (const maybeImmutableIds of [Option.none(), Option.some(["43"]), Option.some(["42", "43"])]) {
      await expect(Effect.runPromise(sites().publication({ ...scoped, maybeImmutableIds, revision: "rev" }))).rejects.toThrow("immutable ID grant");
    }
    expect(github.requests).toEqual([]);
  });
});

describe("publish", () => {
  test("makes the branch hold exactly the archive's files, in one commit on the head it read", async () => {
    const head = github.pushBuilt({ branch: "gh-pages", files: { "index.html": "old", "gone.html": "gone", ".nojekyll": "" }, build: "built" });
    const answer = await publish(site);
    expect(answer.status).toBe("published");
    expect(github.filesOf("gh-pages")).toEqual(site);
    const commit = github.headCommit("gh-pages");
    expect({ parents: commit.parents, message: commit.message }).toEqual({ parents: [head], message: "Deploy jive-sh/docs@abc to Production" });
    expect(answer).toEqual({ status: "published", revision: github.head("gh-pages") });
    expect(branchMoves()).toEqual([expect.objectContaining({ method: "PATCH", body: JSON.stringify({ sha: github.head("gh-pages"), force: false }) })]);
  });

  test("gives GitHub only the contents it doesn't have", async () => {
    github.pushBuilt({ branch: "gh-pages", files: { ...site, "index.html": "old" }, build: "built" });
    await publish(site);
    const contents = writes()
      .filter(({ path }) => path.endsWith("git/trees"))
      .flatMap(({ body }) => bodyOf(NewTree, body).tree)
      .filter(({ content }) => Option.isSome(content));
    expect(contents).toEqual([{ path: "index.html", sha: Option.none(), content: Option.some("<h1>docs</h1>") }]);
    expect(writes().filter(({ path }) => path.endsWith("git/blobs"))).toEqual([]);
  });

  test("keeps every byte of files that aren't text, a BOM and CRLF included", async () => {
    const binary = Uint8Array.from({ length: 70_000 }, (_, index) => (index * 7) % 256);
    const bom = new Uint8Array([0xef, 0xbb, 0xbf, 0x61, 0x0d, 0x0a]);
    const nul = new Uint8Array([0x61, 0x00, 0x62]);
    expect((await publish({ ...site, "a.png": binary, "bom.txt": bom, "nul.txt": nul })).status).toBe("published");
    expect(Object.fromEntries(github.treeOf("gh-pages"))).toMatchObject({
      "a.png": gitBlobSha(binary),
      "bom.txt": gitBlobSha(bom),
      "nul.txt": gitBlobSha(nul),
    });
  });

  test("makes the branch when the repository has none yet", async () => {
    expect((await publish(site)).status).toBe("published");
    expect(github.filesOf("gh-pages")).toEqual(site);
    expect(github.headCommit("gh-pages").parents).toEqual([]);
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
      const answer = await publish(site);
      expect(answer).toEqual({ status: "refused", reason: expect.stringContaining("gh-pages moved while this deploy ran") });
      expect(github.head("gh-pages")).toBe(other);
      expect(github.filesOf("gh-pages")).toEqual({ "index.html": "theirs" });
    });
  }

  test("a repository without a Pages site is missing, and nothing is written", async () => {
    github.maybePages = Option.none();
    expect(await publish(site)).toEqual({ status: "missing" });
    expect(writes()).toEqual([]);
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
      const answer = await publish(site);
      expect(answer).toEqual({ status: "refused", reason: expect.stringContaining(reason) });
      expect(writes()).toEqual([]);
    });
  }

  for (const { name, maybeDomain, files, reason } of [
    {
      name: "names a domain the site isn't served at",
      maybeDomain: Option.none(),
      files: { ...site, CNAME: "evil.example.com\n" },
      reason: "the archive's CNAME names evil.example.com",
    },
    {
      name: "names another domain",
      maybeDomain: Option.some("docs.jive.sh"),
      files: { ...site, CNAME: "evil.example.com\n" },
      reason: "publishing doesn't change a site's domain",
    },
    { name: "drops the domain", maybeDomain: Option.some("docs.jive.sh"), files: site, reason: "names no domain but the site is served at docs.jive.sh" },
    { name: "has no index.html", maybeDomain: Option.none(), files: { ".nojekyll": "" }, reason: "no index.html at its root" },
    { name: "has no .nojekyll", maybeDomain: Option.none(), files: { "index.html": "" }, reason: "no .nojekyll at its root" },
  ]) {
    test(`an archive that ${name} is refused, and the branch doesn't move`, async () => {
      github.maybePages = Option.some({ ...SERVED, maybeDomain });
      const head = github.push({ branch: "gh-pages", files: { "index.html": "old" } });
      expect(await publish(files)).toEqual({ status: "refused", reason: expect.stringContaining(reason) });
      expect(github.head("gh-pages")).toBe(head);
      expect(branchMoves()).toEqual([]);
    });
  }

  test("the site's own domain, in any case and with a newline, is published", async () => {
    github.maybePages = Option.some({ ...SERVED, maybeDomain: Option.some("docs.jive.sh") });
    expect((await publish({ ...site, CNAME: "Docs.Jive.sh\n" })).status).toBe("published");
  });

  describe("a site the branch already holds", () => {
    for (const status of ["built", "building", "queued"]) {
      test(`whose build is ${status} is answered with that commit, and nothing is pushed`, async () => {
        const head = github.pushBuilt({ branch: "gh-pages", files: site, build: status });
        expect(await publish(site)).toEqual({ status: "published", revision: head });
        expect(branchMoves()).toEqual([]);
      });
    }
    for (const { name, put } of [
      { name: "failed", put: () => github.pushBuilt({ branch: "gh-pages", files: site, build: "errored" }) },
      { name: "never ran", put: () => github.push({ branch: "gh-pages", files: site }) },
    ]) {
      test(`whose build ${name} is pushed again as a new commit, which starts a build`, async () => {
        const head = put();
        const answer = await publish(site);
        expect(answer.status).toBe("published");
        expect(github.head("gh-pages")).not.toBe(head);
        expect(github.headCommit("gh-pages").parents).toEqual([head]);
      });
    }
  });

  test("a tree GitHub made of anything else is never moved to", async () => {
    const head = github.push({ branch: "gh-pages", files: { "index.html": "old" } });
    github.onRequest = ({ method, path }) => {
      // The new tree is read back once it is made: what GitHub shows for it then has a file this didn't publish.
      for (const [tree, files] of github.trees) {
        if (method === "GET" && path.endsWith(`git/trees/${tree}`) && tree !== github.headCommit("gh-pages").tree) {
          github.trees.set(tree, new Map([...files, ["extra.html", gitBlobSha(new Uint8Array(0))]]));
        }
      }
    };
    const answer = await publish(site);
    expect(answer).toEqual({ status: "refused", reason: expect.stringContaining("GitHub's tree isn't the site this published") });
    expect(github.head("gh-pages")).toBe(head);
  });

  test("GitHub's throttling is waited out, and its refusal is the reason once it isn't", async () => {
    let throttled = 0;
    const limited = (seconds: string) =>
      Option.some(Response.json({ message: "You have exceeded a secondary rate limit" }, { status: 403, headers: { "retry-after": seconds } }));
    github.intercept = ({ path }) => (path.endsWith("git/commits") && throttled++ === 0 ? limited("1") : Option.none());
    expect((await publish(site)).status).toBe("published");
    github.intercept = ({ path }) => (path.endsWith("git/commits") ? limited("3600") : Option.none());
    expect(await publish({ ...site, "new.html": "new" })).toEqual({
      status: "refused",
      reason: expect.stringContaining("GitHub is limiting this account's requests"),
    });
  });
});

describe("the token", () => {
  test("goes to GitHub's API alone, never to the archive's address", async () => {
    const { archive } = await publishBytes(await archiveOf(filesOf(site)));
    expect(archive.authorizations).toEqual([Option.none()]);
    expect(github.requests.every(({ maybeAuthorization }) => Option.contains(maybeAuthorization, "Bearer gho_connection"))).toBe(true);
  });

  test("is in no failure's reason", async () => {
    github.token = "another";
    const refused = await publish(site);
    expect(refused).toEqual({ status: "refused", reason: "SignInExpired" });
    github.stop();
    const unreachable = await publish(site);
    expect(unreachable).toEqual({ status: "refused", reason: expect.stringContaining("GitHub can't be reached") });
    expect(JSON.stringify([refused, unreachable])).not.toContain("gho_connection");
  });
});

describe("the archive", () => {
  for (const path of [
    "../evil",
    "a/../../evil",
    "/etc/passwd",
    ".git/config",
    "a/.GIT/hooks/x",
    ".github/workflows/x.yml",
    ".GitHub/x",
    "git~1/x",
    "a\\b",
    "a\nb",
  ]) {
    test(`a file named ${JSON.stringify(path)} is refused`, async () => {
      expect(sitePath(path)).toHaveProperty("reason");
      const { answer } = await publishBytes(await archiveOf([...filesOf(site), fileOf(path, "x")]));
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
    const { answer } = await publishBytes(await archiveOf([...filesOf(site), fileOf("./index.html", "again")]));
    expect(answer).toEqual({ status: "refused", reason: expect.stringContaining("twice") });
  });

  test("a file past the largest size is refused", async () => {
    const { answer } = await publishBytes(await archiveOf([...filesOf(site), fileOf("big.bin", new Uint8Array(LARGEST_FILE_BYTES + 1))]));
    expect(answer).toEqual({ status: "refused", reason: expect.stringContaining(`larger than ${LARGEST_FILE_BYTES}`) });
  });

  test("an archive that inflates past the largest site is refused before it is all inflated", async () => {
    // 110 files of 1 MiB of zeros: about 110 KiB of gzip.
    const zeros = new Uint8Array(1024 * 1024);
    const { answer } = await publishBytes(await archiveOf([...filesOf(site), ...Array.from({ length: 110 }, (_, index) => fileOf(`z${index}`, zeros))]));
    expect(answer).toEqual({ status: "refused", reason: expect.stringContaining("bytes unpacked") });
  }, 60_000);

  test("more files than the most a site may have are refused", async () => {
    const { answer } = await publishBytes(await archiveOf([...filesOf(site), ...Array.from({ length: MOST_FILES }, (_, index) => fileOf(`f${index}`, ""))]));
    expect(answer).toEqual({ status: "refused", reason: expect.stringContaining(`more than ${MOST_FILES} files`) });
  }, 60_000);

  for (const { name, bytes } of [
    { name: "not gzip", bytes: new TextEncoder().encode("hello, this is not a gzip archive at all") },
    { name: "gzip of something else", bytes: gzipSync(new TextEncoder().encode("x".repeat(2000))) },
  ]) {
    test(`${name} is refused`, async () => {
      const { answer } = await publishBytes(new Uint8Array(bytes));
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
    const chunk = (length: number) => {
      const bytes = new Uint8Array(length);
      for (let at = 0; at < length; at += 65_536) bytes.set(random().subarray(0, Math.min(65_536, length - at)), at);
      return bytes;
    };
    const { answer } = await publishBytes(await archiveOf([...filesOf(site), ...[0, 1, 2].map((index) => fileOf(`r${index}.bin`, chunk(7.5 * 1024 * 1024)))]));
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
