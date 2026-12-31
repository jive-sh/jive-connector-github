import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { makeFunctionReference } from "convex/server";
import { Effect, Option, Result, Schema } from "effect";
import type { SystemError } from "jive-abstract-connector";
import { github } from "../src/component/connector";
import { hasControlCharacter } from "../src/component/github/names";
import { gitHubSystem } from "../src/component/github/system";
import schema from "../src/component/schema";
import { empty, withoutDomain } from "./json";

/**
 * What GitHub leaves out or sends null for, and what a caller leaves out: each is either refused or read as absent, and is
 * stored, sent and answered as the exact text below. One server answers every request with what the test gives it.
 */

interface Asked {
  readonly method: string;
  readonly path: string;
  readonly body: string;
}
type Reply = readonly [status: number, body: string, headers: Readonly<Record<string, string>>];

const ok = (body: string): Reply => [200, body, {}];
const NOT_FOUND: Reply = [404, '{"message":"Not Found"}', {}];
const NO_CONTENT: Reply = [204, "", {}];

let asked: Array<Asked> = [];
let answer: (asked: Asked) => Reply = () => NOT_FOUND;
let server: ReturnType<typeof serve>;
let system: ReturnType<typeof gitHubSystem>;

const serve = () =>
  Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (request) => {
      const one = { method: request.method, path: `${new URL(request.url).pathname}`, body: await request.text() };
      asked.push(one);
      const [status, body, headers] = answer(one);
      return status === 204 ? empty(204) : new Response(body, { status, headers });
    },
  });

beforeEach(() => {
  asked = [];
  answer = () => NOT_FOUND;
  server = serve();
  const { origin } = server.url;
  system = gitHubSystem(() => ({ api: origin, web: origin }));
});
afterEach(async () => {
  await server.stop(true);
});

const outcome = async (effect: Effect.Effect<unknown, SystemError>): Promise<unknown> => {
  const result = await Effect.runPromise(Effect.result(effect));
  if (Result.isSuccess(result)) return result.success;
  return result.failure._tag === "SignInExpired" ? "SignInExpired" : result.failure.message;
};
const sent = (method: string): ReadonlyArray<string> => asked.filter((one) => one.method === method).map(({ body }) => body);

/** The credential as it is sealed: organizations hold these exact bytes. */
const SEALED = '{"accessToken":"a-token","refreshToken":null,"scopes":["repo","read:org"]}';
const EVERYTHING = [
  { provider: "git-host", resourceType: "organization" },
  { provider: "git-host", resourceType: "repository" },
];

const call = () => ({
  token: system.tokenOf(SEALED),
  maybeImmutableIds: Option.none(),
  connection: "connection",
  caller: { holder: "job", organization: "org" },
  ctx: { runQuery: unused, runMutation: unused, runAction: unused },
});
const unused = () => {
  throw new Error("GitHub's code used Convex");
};

describe("the sealed credential", () => {
  const exchange = () => system.exchange({ blob: '{"code":"c","codeVerifier":"v","redirectUri":"r"}', requested: EVERYTHING, maybeMethod: Option.none() });

  test.each([
    {
      name: "an expiring token",
      granted: '{"access_token":"a","token_type":"Bearer","scope":"repo,read:org","expires_in":28800,"refresh_token":"r"}',
      blob: '{"accessToken":"a","refreshToken":"r","scopes":["repo","read:org"]}',
      refreshable: true,
      expires: true,
    },
    {
      name: "a token without an end",
      granted: '{"access_token":"a","token_type":"bearer","scope":"repo,read:org"}',
      blob: '{"accessToken":"a","refreshToken":null,"scopes":["repo","read:org"]}',
      refreshable: false,
      expires: false,
    },
  ])("keeps $name as these exact bytes", async ({ granted, blob, refreshable, expires }) => {
    answer = ({ path }) => ok(path === "/user" ? '{"id":42,"login":"Person"}' : granted);
    const { credential } = await Effect.runPromise(exchange());
    expect(credential.blob).toBe(blob);
    expect(credential.refreshable).toBe(refreshable);
    expect(Option.isSome(credential.maybeExpiresAt)).toBe(expires);
  });

  test.each([
    { name: "no token", granted: '{"token_type":"bearer","scope":"repo,read:org"}', reason: "no token in its answer" },
    { name: "no kind of token", granted: '{"access_token":"a","scope":"repo,read:org"}', reason: "no token in its answer" },
    { name: "another kind of token", granted: '{"access_token":"a","token_type":"mac","scope":"repo,read:org"}', reason: "no token in its answer" },
    {
      name: "a reason of GitHub's beside a token",
      granted: '{"access_token":"a","token_type":"bearer","scope":"repo,read:org","error":"odd"}',
      reason: "(odd)",
    },
    { name: "no scope", granted: '{"access_token":"a","token_type":"bearer"}', reason: 'gave the scopes ""' },
    { name: "a token that is null", granted: '{"access_token":null,"token_type":"bearer","scope":"repo,read:org"}', reason: "isn't in the shape" },
  ])("is not made of an answer with $name", async ({ granted, reason }) => {
    answer = ({ method }) => (method === "DELETE" ? NO_CONTENT : ok(granted));
    expect(await outcome(exchange())).toContain(reason);
  });

  test.each([
    { name: "one without a refresh token", blob: SEALED },
    { name: "one this connector didn't write", blob: "nonsense" },
  ])("can't be renewed when it is $name, and GitHub isn't asked", async ({ blob }) => {
    expect(await outcome(system.refresh({ blob }))).toBe("renewing the GitHub sign-in: the credential has no refresh token");
    expect(asked).toEqual([]);
  });

  test("refused a renewal for another reason than its refresh token hasn't expired", async () => {
    const blob = '{"accessToken":"a","refreshToken":"r","scopes":["repo"]}';
    answer = () => ok('{"error":"incorrect_client_credentials"}');
    expect(await outcome(system.refresh({ blob }))).toContain("GitHub refused (incorrect_client_credentials)");
    answer = () => ok('{"error":"bad_refresh_token"}');
    expect(await outcome(system.refresh({ blob }))).toBe("SignInExpired");
  });

  test("a sign-in GitHub gives an unusable device code is refused", async () => {
    const good = { device_code: "d", user_code: "ABCD-2345", verification_uri: "https://github.com/login/device", interval: 5, expires_in: 900 };
    answer = () => ok(JSON.stringify(good));
    expect(await outcome(system.startDevice({ scopes: ["repo"] }))).toMatchObject({ userCode: "ABCD-2345", deviceCode: "d", intervalMs: 5000 });
    for (const bad of [{ user_code: "abcd" }, { device_code: "" }, { interval: 0 }, { expires_in: 901 }, { verification_uri: "https://example.test" }]) {
      answer = () => ok(JSON.stringify({ ...good, ...bad }));
      expect(await outcome(system.startDevice({ scopes: ["repo"] }))).toBe("GitHub returned an invalid device authorization request.");
    }
  });
});

describe("the repository's source", () => {
  const HEAD = "a".repeat(40);
  const pinned = { id: "acme/site", maybeImmutableIds: Option.some(["1000"]), repositoryImmutableId: "1000", ownerImmutableId: "84" };
  const REPOSITORY = '{"id":1000,"node_id":"repo-1000","full_name":"acme/site","owner":{"id":84},"default_branch":"main","archived":false}';
  const branch = (fields: string) => `{"data":{"node":{"id":"repo-1000",${fields}}}}`;
  const REF = branch(`"ref":{"id":"branch","name":"main","prefix":"refs/heads/","target":{"oid":"${HEAD}"}}`);
  const commit = (title = "Install", path = "a.txt") =>
    outcome(
      system.resources.repository.commitSource({
        ...call(),
        ...pinned,
        branch: "main",
        expectedHead: HEAD,
        title,
        files: [{ path, contents: "e30K" }],
      }),
    );
  const replies = (found: string, written: string) => {
    answer = ({ path, body }) => ok(path !== "/graphql" ? REPOSITORY : body.includes("JiveSourceBranch") ? found : written);
  };

  test.each([
    { name: "no repository", found: '{"data":{"node":null}}' },
    { name: "no branch", found: branch('"ref":null') },
    { name: "another repository", found: REF.replace("repo-1000", "repo-1001") },
    { name: "another branch", found: REF.replace('"main"', '"other"') },
    { name: "a tag of that name", found: REF.replace("refs/heads/", "refs/tags/") },
  ])("is missing when GitHub finds $name, and nothing is written", async ({ found }) => {
    replies(found, "{}");
    expect(await commit()).toEqual({ status: "missing" });
    expect(sent("POST")).toHaveLength(1);
  });

  const stale = '{"type":"STALE_DATA","path":["createCommitOnBranch"]}';
  test.each([
    { name: "the commit", written: `{"data":{"createCommitOnBranch":{"commit":{"oid":"${HEAD}"}}}}`, expected: { status: "committed", commit: HEAD } },
    {
      name: "the commit and an empty list of errors",
      written: `{"data":{"createCommitOnBranch":{"commit":{"oid":"${HEAD}"}}},"errors":[]}`,
      expected: { status: "committed", commit: HEAD },
    },
    { name: "stale data", written: `{"data":{"createCommitOnBranch":null},"errors":[${stale}]}`, expected: { status: "conflict" } },
    { name: "stale data without a result", written: `{"data":null,"errors":[${stale}]}`, expected: "GitHub refused to append the prepared commit" },
    { name: "stale data and no data", written: `{"errors":[${stale}]}`, expected: "GitHub refused to append the prepared commit" },
    {
      name: "stale data beside another error",
      written: `{"data":{"createCommitOnBranch":null},"errors":[${stale},{"type":"FORBIDDEN"}]}`,
      expected: "GitHub refused to append the prepared commit",
    },
    {
      name: "stale data of another field",
      written: '{"data":{"createCommitOnBranch":null},"errors":[{"type":"STALE_DATA","path":["other"]}]}',
      expected: "GitHub refused to append the prepared commit",
    },
    {
      name: "stale data below the field",
      written: '{"data":{"createCommitOnBranch":null},"errors":[{"type":"STALE_DATA","path":["createCommitOnBranch","commit"]}]}',
      expected: "GitHub refused to append the prepared commit",
    },
    {
      name: "an error without a kind or path",
      written: '{"data":{"createCommitOnBranch":null},"errors":[{}]}',
      expected: "GitHub refused to append the prepared commit",
    },
    { name: "nothing", written: "{}", expected: "GitHub returned no valid commit ID" },
    { name: "no result and no error", written: '{"data":{"createCommitOnBranch":null}}', expected: "GitHub returned no valid commit ID" },
    { name: "a commit that isn't one", written: '{"data":{"createCommitOnBranch":{"commit":{"oid":"x"}}}}', expected: "GitHub returned no valid commit ID" },
  ])("answers $expected when GitHub answers the write with $name", async ({ written, expected }) => {
    replies(REF, written);
    expect(await commit()).toEqual(expected);
  });

  test("takes no title or path with a control character, a backslash or git's own folder in it", async () => {
    replies(REF, "{}");
    const invalid = "The source commit's branch, expected head, title or files are invalid";
    const deleting = (path: string) =>
      outcome(
        system.resources.repository.commitSource({
          ...call(),
          ...pinned,
          branch: "main",
          expectedHead: HEAD,
          title: "Retire",
          files: [],
          deletions: [{ path }],
        }),
      );
    for (const title of ["", " ", "a\nb", "a\u0000b", "a\u007fb", "x".repeat(201)]) expect(await commit(title)).toBe(invalid);
    for (const path of ["", "a\nb", "a\u001fb", "a\u007fb", "a\\b", "/a", "a//b", "a/../b", ".git/config", "a/.GIT/x", "x".repeat(513)]) {
      expect(await commit("Install", path)).toBe(invalid);
      expect(await deleting(path)).toBe(invalid);
    }
    expect(asked).toEqual([]);
  });

  test("sends deletions beside additions, and an empty list when the caller leaves them out", async () => {
    replies(REF, `{"data":{"createCommitOnBranch":{"commit":{"oid":"${HEAD}"}}}}`);
    expect(await commit()).toEqual({ status: "committed", commit: HEAD });
    const retire = system.resources.repository.commitSource({
      ...call(),
      ...pinned,
      branch: "main",
      expectedHead: HEAD,
      title: "Retire",
      files: [],
      deletions: [{ path: "old.txt" }],
    });
    expect(await outcome(retire)).toEqual({ status: "committed", commit: HEAD });
    const fileChangesOf = Schema.decodeUnknownSync(
      Schema.fromJsonString(Schema.Struct({ variables: Schema.Struct({ input: Schema.Struct({ fileChanges: Schema.Unknown }) }) })),
    );
    expect(
      sent("POST")
        .filter((body) => body.includes("JiveSourceCommit"))
        .map((body) => fileChangesOf(body).variables.input.fileChanges),
    ).toEqual([
      { additions: [{ path: "a.txt", contents: "e30K" }], deletions: [] },
      { additions: [], deletions: [{ path: "old.txt" }] },
    ]);
  });

  const head = (maybePin = Option.none<{ readonly repositoryImmutableId: string; readonly ownerImmutableId: string }>()) =>
    outcome(
      system.resources.repository.defaultBranchHead({
        ...call(),
        id: "acme/site",
        ...Option.match(maybePin, { onNone: () => ({}), onSome: (pin) => ({ maybeImmutableIds: Option.some(["1000"]), pin }) }),
      }),
    );

  test("answers the default branch and its head commit, read as the commit checks it", async () => {
    replies(REF, "{}");
    expect(await head()).toEqual({ status: "found", branch: "main", headCommit: HEAD });
    expect(await head(Option.some({ repositoryImmutableId: "1000", ownerImmutableId: "84" }))).toEqual({ status: "found", branch: "main", headCommit: HEAD });
    const variablesOf = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ variables: Schema.Unknown })));
    expect(sent("POST").map((body) => variablesOf(body).variables)).toEqual([
      { repository: "repo-1000", branch: "refs/heads/main" },
      { repository: "repo-1000", branch: "refs/heads/main" },
    ]);
  });

  test.each([
    { name: "no repository", found: '{"data":{"node":null}}' },
    { name: "no branch, as a repository with no commit has", found: branch('"ref":null') },
    { name: "another repository", found: REF.replace("repo-1000", "repo-1001") },
    { name: "another branch", found: REF.replace('"main"', '"other"') },
    { name: "a tag of that name", found: REF.replace("refs/heads/", "refs/tags/") },
  ])("has no default branch head when GitHub finds $name", async ({ found }) => {
    replies(found, "{}");
    expect(await head()).toEqual({ status: "missing" });
  });

  test("has no default branch head when the repository's numbers aren't the pin's, and reads no branch", async () => {
    replies(REF, "{}");
    expect(await head(Option.some({ repositoryImmutableId: "1000", ownerImmutableId: "85" }))).toEqual({ status: "missing" });
    expect(sent("POST")).toEqual([]);
  });

  test("refuses a head GitHub answers that isn't a whole commit hash", async () => {
    replies(REF.replace(HEAD, "a".repeat(39)), "{}");
    expect(await head()).toBe("GitHub returned no valid head commit ID");
  });

  test("a control character is one of the 33 of ASCII, and nothing else is", () => {
    const found = Array.from({ length: 0x10000 }, (_, code) => code).filter((code) => hasControlCharacter(`a${String.fromCharCode(code)}b`));
    expect(found).toEqual([...Array.from({ length: 32 }, (_, code) => code), 127]);
    expect(hasControlCharacter("")).toBe(false);
  });

  test.each([
    { name: "says it may push", reply: ok(REPOSITORY.replace("{", '{"permissions":{"push":true},')), expected: { writable: true } },
    { name: "says it may not", reply: ok(REPOSITORY.replace("{", '{"permissions":{"push":false},')), expected: { writable: false } },
    { name: "says nothing of it", reply: ok(REPOSITORY), expected: { writable: false } },
    { name: "refuses to say", reply: [403, "{}", {}] as const, expected: { writable: false } },
    { name: "knows no such repository", reply: NOT_FOUND, expected: { writable: false } },
    { name: "fails", reply: [500, "{}", {}] as const, expected: "GitHub did not answer the repository access check" },
  ])("may be written only when GitHub $name", async ({ reply, expected }) => {
    answer = () => reply;
    const probe = system.resources.repository.sourceWriteAccess({ ...call(), ...pinned });
    expect(await outcome(probe)).toEqual(expected);
  });
});

describe("an archive's address", () => {
  const link = () => outcome(system.resources.repository.archiveLink({ ...call(), id: "acme/site", ref: "main" }));

  test.each([
    { name: "no redirect", reply: ok("{}"), expected: "asking for the archive: GitHub answered 200 (HTTP 200)" },
    { name: "a redirect to nowhere", reply: [302, "", {}] as const, expected: { status: "missing" } },
    { name: "a redirect to what is no address", reply: [302, "", { location: "nowhere" }] as const, expected: { status: "missing" } },
  ])("isn't answered from $name", async ({ reply, expected }) => {
    answer = () => reply;
    expect(await link()).toEqual(expected);
  });
});

describe("a repository's changes", () => {
  const body = (fields: Readonly<Record<string, unknown>> = {}) =>
    JSON.stringify({
      id: 1000,
      full_name: "acme/site",
      name: "site",
      owner: { login: "acme", id: 84 },
      visibility: "public",
      default_branch: "main",
      html_url: "u",
      ...fields,
    });
  const update = (changes: Parameters<typeof system.resources.repository.update>[0]["changes"]) =>
    outcome(system.resources.repository.update({ ...call(), id: "acme/site", changes }));

  test("are sent one at a time, visibility first, and only what differs", async () => {
    answer = ({ path }) => (path === "/repos/acme/site" ? ok(body()) : path === "/orgs/acme" ? ok('{"login":"acme","plan":{"name":"team"}}') : NOT_FOUND);
    await update({ name: "pages", visibility: "private" });
    expect(sent("PATCH")).toEqual(['{"visibility":"private"}', '{"name":"pages"}']);
    asked = [];
    expect(await update({ name: "site", visibility: "public" })).toMatchObject({ status: "ready" });
    expect(await update({})).toMatchObject({ status: "ready" });
    expect(sent("PATCH")).toEqual([]);
  });

  test("to a name GitHub doesn't give are refused, and so is private under an organization that isn't shown", async () => {
    answer = ({ path }) => (path === "/repos/acme/site" ? ok(body()) : NOT_FOUND);
    expect(await update({ name: "a/b" })).toEqual({ status: "refused", reason: `"a/b" isn't a name GitHub gives a repository` });
    expect(await update({ visibility: "private" })).toMatchObject({ status: "refused", reason: expect.stringContaining("free plan") });
    expect(sent("PATCH")).toEqual([]);
  });
});

describe("a pull request GitHub sends with nulls", () => {
  const prJson = (head: string, merged: string, user = "null") => {
    const base = '{"ref":"main","repo":{"full_name":"acme/site","name":"site","owner":{"login":"acme"}}}';
    return `{"number":1,"state":"closed","title":"t","body":null,"draft":false,"merged_at":${merged},"html_url":"u","user":${user},"labels":[],"head":{"ref":"x","label":"gone:x","sha":"s","repo":${head}},"base":${base}}`;
  };
  const read = (head: string, merged: string, user = "null") => {
    answer = () => ok(prJson(head, merged, user));
    return outcome(system.resources.pullRequest.get({ ...call(), id: "acme/site/1" }));
  };
  const resource = {
    id: "acme/site/1",
    organization: "acme",
    repository: "site",
    number: 1,
    title: "t",
    draft: false,
    headCommit: "s",
    base: "main",
    labels: [],
    url: "u",
  };

  test("whose branch's repository is gone names the branch by its label", async () => {
    expect(await read("null", "null")).toMatchObject({ status: "found", resource: { ...resource, state: "closed", head: "gone:x" } });
    expect(await read('{"full_name":"Acme/Site"}', '"2026-12-14T10:00:00Z"', '{"login":"renovate[bot]"}')).toMatchObject({
      status: "found",
      resource: { ...resource, state: "merged", head: "x", author: "renovate[bot]" },
    });
  });

  test("is answered with a null body and null author when GitHub sends null", async () => {
    const text = JSON.stringify(await read("null", "null"));
    expect(text).toContain('"body":null');
    expect(text).toContain('"author":null');
  });

  test("answers pull request files with null patch and previousPath when GitHub omits them or sends null", async () => {
    answer = ({ path }) =>
      path.endsWith("/files")
        ? ok(
            '[{"filename":"a.bin","status":"added","additions":0,"deletions":0,"changes":0},{"filename":"b.ts","status":"renamed","additions":1,"deletions":1,"changes":2,"patch":null,"previous_filename":"old.ts"}]',
          )
        : ok(prJson('{"full_name":"acme/site"}', "null"));
    const text = JSON.stringify(await outcome(system.resources.pullRequest.files({ ...call(), id: "acme/site/1" })));
    expect(text).toBe(
      '{"status":"found","headCommit":"s","files":[{"path":"a.bin","status":"added","additions":0,"deletions":0,"changes":0,"patch":null,"previousPath":null},{"path":"b.ts","status":"renamed","additions":1,"deletions":1,"changes":2,"patch":null,"previousPath":"old.ts"}]}',
    );
  });
});

describe("a site", () => {
  const site = (fields: string) => ok(`{"html_url":"https://acme.github.io/site/"${fields}}`);
  const SERVED = ',"build_type":"legacy","source":{"branch":"gh-pages","path":"/"}';
  const parts = { owner: "acme", name: "site" };
  const holding = (holder: string) => ({ ...call(), id: "acme/site", parts, caller: { holder, organization: "org" } });
  const head = '{"object":{"sha":"head"}}';

  test.each([
    { name: "without a domain key", fields: SERVED, domain: '"domain":null' },
    { name: "with a null domain", fields: `${SERVED},"cname":null`, domain: '"domain":null' },
    { name: "with a domain", fields: `${SERVED},"cname":"docs.jive.sh"`, domain: '"domain":"docs.jive.sh"' },
  ])("$name is answered with $domain, and a missing branch as a null revision", async ({ fields, domain }) => {
    answer = ({ path }) => (path.endsWith("/pages") ? site(fields) : NOT_FOUND);
    const text = JSON.stringify(await outcome(system.resources.site.get(holding("job"))));
    expect(text).toBe(`{"status":"found","resource":{"id":"acme/site","url":"https://acme.github.io/site/",${domain},"revision":null}}`);
  });

  test("changes only the domain a caller names: left out changes nothing, null clears it", async () => {
    answer = ({ method, path }) => (method === "PUT" ? NO_CONTENT : path.endsWith("/pages") ? site(`${SERVED},"cname":"old.example"`) : ok(head));
    expect(await outcome(system.resources.site.update({ ...holding("job"), changes: {} }))).toMatchObject({ resource: { domain: "old.example" } });
    expect(sent("PUT")).toEqual([]);
    expect(await outcome(system.resources.site.update({ ...holding("job"), changes: { domain: "new.example" } }))).toMatchObject({
      resource: { domain: "new.example" },
    });
    expect(JSON.stringify(await outcome(system.resources.site.update({ ...holding("job"), changes: withoutDomain })))).toContain('"domain":null');
    expect(sent("PUT")).toEqual(['{"cname":"new.example"}', '{"cname":null}']);
  });

  test("setup leaves the domain untouched when omitted, sets a string, and clears it with null", async () => {
    const repository = { provider: "git-host" as const, resourceType: "repository" as const, id: "acme/site", system: "github" };
    answer = ({ method, path }) => (method === "PUT" ? NO_CONTENT : path.endsWith("/pages") ? site(`${SERVED},"cname":"old.example"`) : ok(head));
    expect(await outcome(system.resources.site.setup({ ...holding("job"), repository }))).toMatchObject({
      status: "ready",
      resource: { domain: "old.example" },
    });
    expect(sent("PUT")).toEqual([]);
    expect(await outcome(system.resources.site.setup({ ...holding("job"), repository, domain: "new.example" }))).toMatchObject({
      status: "ready",
      resource: { domain: "new.example" },
    });
    expect(JSON.stringify(await outcome(system.resources.site.setup({ ...holding("job"), repository, ...withoutDomain })))).toContain('"domain":null');
    expect(sent("PUT")).toEqual(['{"cname":"new.example"}', '{"cname":null}']);
    asked = [];
    answer = ({ method, path }) => (method === "PUT" ? NO_CONTENT : path.endsWith("/pages") ? site(SERVED) : ok(head));
    expect(JSON.stringify(await outcome(system.resources.site.setup({ ...holding("job"), repository, ...withoutDomain })))).toContain('"domain":null');
    expect(sent("PUT")).toEqual([]);
  });

  test("whose source is wrong is given only the publishing branch", async () => {
    answer = ({ method, path }) => (method === "PUT" ? NO_CONTENT : path.endsWith("/pages") ? site(',"build_type":"workflow","source":null') : ok(head));
    await outcome(system.resources.site.create({ ...holding("job"), spec: { repository: parts } }));
    expect(sent("PUT")).toEqual(['{"build_type":"legacy","source":{"branch":"gh-pages","path":"/"}}']);
  });

  test("turns on https_enforced only when GitHub reports it false and the certificate exists, preserving cname", async () => {
    const repository = { provider: "git-host" as const, resourceType: "repository" as const, id: "acme/site", system: "github" };
    // Pending or null certificate on a custom domain sends no PUT.
    for (const cert of ["", ',"https_certificate":null', ',"https_certificate":{"state":"authorization_pending"}']) {
      asked = [];
      answer = ({ method, path }) =>
        method === "PUT" ? NO_CONTENT : path.endsWith("/pages") ? site(`${SERVED},"cname":"docs.example","https_enforced":false${cert}`) : ok(head);
      expect(await outcome(system.resources.site.setup({ ...holding("job"), repository }))).toMatchObject({ status: "ready" });
      expect(sent("PUT")).toEqual([]);
    }
    // Approved certificate on a custom domain preserves cname while turning on https_enforced.
    asked = [];
    answer = ({ method, path }) =>
      method === "PUT"
        ? NO_CONTENT
        : path.endsWith("/pages")
          ? site(`${SERVED},"cname":"docs.example","https_enforced":false,"https_certificate":{"state":"approved"}`)
          : ok(head);
    expect(await outcome(system.resources.site.setup({ ...holding("job"), repository }))).toMatchObject({ status: "ready" });
    expect(sent("PUT")).toEqual(['{"cname":"docs.example","https_enforced":true}']);
    // Default github.io domain with null https_certificate turns on https_enforced without sending cname.
    asked = [];
    answer = ({ method, path }) =>
      method === "PUT" ? NO_CONTENT : path.endsWith("/pages") ? site(`${SERVED},"cname":null,"https_enforced":false,"https_certificate":null`) : ok(head);
    expect(await outcome(system.resources.site.setup({ ...holding("job"), repository }))).toMatchObject({ status: "ready" });
    expect(sent("PUT")).toEqual(['{"https_enforced":true}']);
  });

  test("whose failed build gives no reason says how it ended", async () => {
    answer = ({ path }) => (path.endsWith("/pages/builds") ? ok('[{"status":"errored","commit":"r","error":{"message":null}}]') : site(SERVED));
    expect(await outcome(system.resources.site.publication({ ...holding("job"), revision: "r" }))).toEqual({
      status: "failed",
      reason: 'its build ended "errored"',
    });
  });

  const inSeconds = (seconds: number) => String(Math.ceil(Date.now() / 1000) + seconds);
  test.each([
    {
      name: "a limit that ends in an hour",
      status: 403,
      headers: () => ({ "x-ratelimit-remaining": "0", "x-ratelimit-reset": inSeconds(3600) }),
      reason: "try again in",
    },
    { name: "a wait of an hour", status: 429, headers: () => ({ "retry-after": "3600" }), reason: "try again in 1h" },
    { name: "a refusal that is no limit", status: 403, headers: () => ({ "x-ratelimit-remaining": "12" }), reason: "HTTP 403: no reason given" },
    { name: "a refusal with no header", status: 403, headers: () => ({}), reason: "HTTP 403: no reason given" },
  ])("is refused after $name", async ({ status, headers, reason }) => {
    answer = () => [status, "[]", headers()];
    expect(await outcome(system.resources.site.get(holding("job")))).toContain(reason);
    expect(asked).toHaveLength(1);
  });

  test("is asked for again once a limit that has ended lets it", async () => {
    let limited = true;
    answer = ({ path }) => {
      if (path.endsWith("/pages") && limited) {
        limited = false;
        return [403, "{}", { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1" }];
      }
      return path.endsWith("/pages") ? site(SERVED) : NOT_FOUND;
    };
    expect(await outcome(system.resources.site.get(holding("job")))).toMatchObject({ status: "found" });
  });
});

describe("the component", () => {
  const modules = { "/convex/_generated/api.js": async () => ({}), "/convex/deviceSignIn.ts": () => import("../src/component/deviceSignIn") };

  test("tells how each recent sign-in is going, with null for what its state hasn't", async () => {
    const t = convexTest(schema, modules);
    await t.run(async ({ db }) => {
      const row = { organization: "org", requestId: "r", expiresAt: 9, requested: [] };
      await db.insert("deviceSignIns", { ...row, owner: "a", state: { status: "starting" } });
      await db.insert("deviceSignIns", {
        ...row,
        owner: "b",
        state: { status: "waiting", userCode: "u", sealed: "s", keyVersion: 1, intervalMs: 5000, pollAt: 7 },
      });
      await db.insert("deviceSignIns", { ...row, owner: "c", state: { status: "finished", result: { status: "expired" } } });
      await db.insert("deviceSignIns", { ...row, owner: "d", organization: "other", state: { status: "starting" } });
    });
    const told: ReadonlyArray<{ readonly createdAt: number }> = await t.query(makeFunctionReference<"query">("deviceSignIn:diagnostics"), {
      organization: "org",
    });
    expect(told.map(({ createdAt: _createdAt, ...rest }) => JSON.stringify(rest))).toEqual([
      '{"expiresAt":9,"intervalMs":null,"pollAt":null,"result":"expired","state":"finished"}',
      '{"expiresAt":9,"intervalMs":5000,"pollAt":7,"result":null,"state":"waiting"}',
      '{"expiresAt":9,"intervalMs":null,"pollAt":null,"result":null,"state":"starting"}',
    ]);
  });

  test.each([
    { name: "GitHub's own addresses when it is given none", given: {}, asks: "https://api.github.com/orgs/acme" },
    { name: "the address it is given", given: { GITHUB_API_URL: "https://github.example" }, asks: "https://github.example/orgs/acme" },
  ])("asks at $name", async ({ given, asks }) => {
    const sending = globalThis.fetch;
    const addresses: Array<string> = [];
    Object.assign(process.env, given);
    globalThis.fetch = Object.assign(async (url: URL | RequestInfo) => {
      addresses.push(String(url));
      return new Response("{}", { status: 404 });
    }, sending);
    try {
      expect(await outcome(github.resources.organization.get({ ...call(), id: "acme" }))).toEqual({ status: "missing" });
      expect(addresses).toEqual([asks]);
    } finally {
      globalThis.fetch = sending;
      delete process.env["GITHUB_API_URL"];
    }
  });
});
