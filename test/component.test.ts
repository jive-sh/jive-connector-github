import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { convexTest, type TestConvex } from "convex-test";
import { makeFunctionReference } from "convex/server";
import { gitHost } from "jive-abstract-resource-provider-git-host";
import { staticSiteHost, type StaticSiteHostComponentApi } from "jive-abstract-resource-provider-static-site-host";
import { EVERY_RESOURCE_TYPE } from "../src/component/github/credential";
import schema from "../src/component/schema";
import { CODE, DEVICE_CODE, FakeGitHub, REDIRECT, SOURCE_COMMIT, SOURCE_HEAD, USER_CODE, VERIFIER } from "./fake-github";

/** The component's own functions on an in-memory Convex: the check in front of GitHub, and GitHub behind it. */

const modules = {
  "/convex/_generated/api.js": async () => ({}),
  "/convex/connection.ts": () => import("../src/component/connection"),
  "/convex/deviceSignIn.ts": () => import("../src/component/deviceSignIn"),
  "/convex/organizations.ts": () => import("../src/component/organizations"),
  "/convex/repositories.ts": () => import("../src/component/repositories"),
  "/convex/sites.ts": () => import("../src/component/sites"),
};
const ENVIRONMENT = ["CONNECTION_KEY", "GITHUB_API_URL", "GITHUB_WEB_URL"] as const;
const before = new Map(ENVIRONMENT.map((name) => [name, process.env[name]]));
const JOB = { holder: "repository:1", organization: "org" };
const BROUGHT = JSON.stringify({ code: CODE, codeVerifier: VERIFIER, redirectUri: REDIRECT });
const ORGANIZATION = { provider: "git-host", resourceType: "organization" };
const REPOSITORY = { provider: "git-host", resourceType: "repository" };
const SITE = { provider: "static-site-host", resourceType: "site" };

let github: FakeGitHub;
let t: TestConvex<typeof schema>;
let connection: string;

const run = (name: string, args: Record<string, unknown>) => t.action(makeFunctionReference<"action">(name), args);
const allow = (grants: ReadonlyArray<{ readonly instance: string; readonly permission: string; readonly resourceType?: string; readonly immutableId?: string }>) =>
  t.mutation(makeFunctionReference<"mutation">("connection:allow"), { connection, organization: "org", holder: JOB.holder, grants: grants.map((grant) => ({ resourceType: "repository", ...grant })) });

beforeEach(async () => {
  github?.stop();
  github = new FakeGitHub();
  process.env["CONNECTION_KEY"] = `1:${btoa(String.fromCharCode(...new Uint8Array(32).fill(7)))}`;
  process.env["GITHUB_API_URL"] = github.address;
  process.env["GITHUB_WEB_URL"] = github.address;
  t = convexTest(schema, modules);
  const answer = await run("connection:connectShared", {
    owner: "owner",
    uses: [{ organization: "org", reach: ["acme"] }, { organization: "org2", reach: ["freebies"] }],
    blob: BROUGHT,
    requested: EVERY_RESOURCE_TYPE,
  });
  if (answer.status !== "connected") throw new Error(JSON.stringify(answer));
  connection = answer.connection;
  github.seen = [];
});
afterAll(() => {
  github?.stop();
  for (const [name, value] of before) if (value === undefined) delete process.env[name]; else process.env[name] = value;
});

describe("GitHub device authorization", () => {
  const start = (organization = "org", requested = EVERY_RESOURCE_TYPE) => run("deviceSignIn:start", { owner: "owner", organization, requested });
  const uses = [{ organization: "org", reach: ["acme"] }, { organization: "org2", reach: ["freebies"] }];
  const poll = (requestId: string, owner = "owner", available = uses) => run("deviceSignIn:poll", { owner, requestId, uses: available });
  const permitPoll = () => t.run(async ({ db }) => {
    const row = await db.query("deviceSignIns").unique();
    if (row?.state.status !== "waiting") throw new Error("Expected pending authorization");
    await db.patch(row._id, { state: { ...row.state, pollAt: Date.now() - 1 } });
  });

  test("shows only the user code, binds polling to the starting account and organization, and seals approval once", async () => {
    const begun = await start();
    expect(begun).toMatchObject({ status: "started", userCode: USER_CODE, verificationUrl: "https://github.com/login/device", pollAfterMs: 5000 });
    expect(JSON.stringify(begun)).not.toContain(DEVICE_CODE);
    const row = await t.run(({ db }) => db.query("deviceSignIns").unique());
    expect(JSON.stringify(row)).not.toContain(DEVICE_CODE);
    expect(await start()).toMatchObject({ status: "started", requestId: begun.requestId });
    expect(await start("org2")).toMatchObject({ status: "refused" });
    expect(await poll(begun.requestId, "different-owner")).toMatchObject({ status: "refused" });
    expect(await poll(begun.requestId, "owner", uses.slice(1))).toMatchObject({ status: "refused" });
    const present = (organization: string) => t.query(makeFunctionReference<"query">("deviceSignIn:present"), { owner: "owner", organization, requestId: begun.requestId });
    expect(await present("org")).toMatchObject({ status: "started", userCode: USER_CODE });
    expect(await present("org2")).toBeNull();
    expect(await run("deviceSignIn:poll", { owner: "owner", organization: "org2", requestId: begun.requestId, uses })).toMatchObject({ status: "refused" });
    expect(await poll(begun.requestId)).toMatchObject({ status: "pending" });
    expect(github.requests("POST")).toEqual(["/login/device/code"]);
    expect(new URLSearchParams(github.seen[0]?.body).get("scope")).toBe("repo read:org offline_access");

    await permitPoll();
    expect(await poll(begun.requestId)).toEqual({ status: "pending", pollAfterMs: 5000 });
    await permitPoll();
    github.deviceResult = "slow_down";
    expect(await poll(begun.requestId)).toEqual({ status: "pending", pollAfterMs: 10000 });
    expect(await poll(begun.requestId)).toMatchObject({ status: "pending" });
    expect(github.requests("POST")).toEqual(["/login/device/code", "/login/oauth/access_token", "/login/oauth/access_token"]);

    await permitPoll();
    github.deviceResult = "approved";
    const concurrent = await Promise.all([poll(begun.requestId), poll(begun.requestId)]);
    expect(concurrent).toContainEqual(expect.objectContaining({ status: "connected", account: "Person", connectionId: expect.any(String) }));
    expect(concurrent.every(({ status }) => status === "connected" || status === "pending")).toBe(true);
    expect(await poll(begun.requestId)).toEqual(expect.objectContaining({ status: "connected", account: "Person", connectionId: expect.any(String) }));
    const recorded = await t.run(async ({ db }) => ({ request: await db.query("deviceSignIns").unique(), uses: await db.query("connectionUses").collect() }));
    expect(recorded.uses.map(({ organization }) => organization).sort()).toEqual(["org", "org2"]);
    expect(recorded.request?.state).toEqual({ status: "finished", result: { status: "connected", account: "Person", connectionId: expect.any(String) } });
    expect(github.requests("POST").filter((path) => path === "/login/oauth/access_token")).toHaveLength(3);
    expect(github.ended).toEqual(["issued-token-1"]);
  });

  test.each([
    ["access_denied", "denied"],
    ["expired_token", "expired"],
  ] as const)("reports GitHub %s without replacing a connection", async (gitHubAnswer, expected) => {
    const begun = await start();
    await permitPoll();
    github.deviceResult = gitHubAnswer;
    expect(await poll(begun.requestId)).toMatchObject({ status: expected });
    expect(github.ended).toEqual([]);
  });

  test("refuses a verification page outside GitHub", async () => {
    github.deviceVerificationUrl = "https://example.test/login/device";
    expect(await start()).toMatchObject({ status: "refused" });
    expect(await t.run(({ db }) => db.query("deviceSignIns").unique())).toBeNull();
  });

  test("connects a fresh organization with wildcard reach and only its requested resources", async () => {
    t = convexTest(schema, modules);
    const begun = await start("fresh", [SITE]);
    expect(begun.status).toBe("started");
    expect(new URLSearchParams(github.seen[0]?.body).get("scope")).toBe("repo offline_access");
    await permitPoll();
    const freshUse = [{ organization: "fresh", reach: ["*"] }];
    expect(await poll(begun.requestId, "owner", freshUse)).toEqual({ status: "pending", pollAfterMs: 5000 });

    await permitPoll();
    github.deviceResult = "approved";
    github.grantedScope = "repo";
    const result = await poll(begun.requestId, "owner", freshUse);
    expect(result).toEqual({ status: "connected", account: "Person", connectionId: expect.any(String) });
    const list = makeFunctionReference<"query">("connection:forOrganization");
    expect(await t.query(list, { organization: "fresh" })).toEqual([
      expect.objectContaining({ connection: result.connectionId, resources: [SITE] }),
    ]);
    for (const organization of ["other", "account:owner"]) {
      expect(await t.query(list, { organization })).toEqual([]);
    }
    await t.run(async ({ db }) => {
      expect(await db.query("connections").unique()).toMatchObject({ organization: "fresh", reach: ["*"] });
      expect(await db.query("connectionUses").collect()).toEqual([]);
    });
  });

  test.each([
    { name: "a different organization", available: [{ organization: "other", reach: ["*"] }] },
    { name: "multiple organizations", available: [{ organization: "org", reach: ["*"] }, { organization: "org2", reach: ["freebies"] }] },
    { name: "wildcard mixed with a name", available: [{ organization: "org", reach: ["*", "acme"] }] },
  ])("refuses wildcard device sign-in for $name before exchanging the code", async ({ available }) => {
    const begun = await start();
    await permitPoll();
    github.deviceResult = "approved";
    expect(await poll(begun.requestId, "owner", available)).toMatchObject({ status: "refused" });
    expect(github.requests("POST")).toEqual(["/login/device/code"]);
    expect(github.ended).toEqual([]);
  });

  test("requests repo for Pages and enables only Pages even though repo covers repositories", async () => {
    const begun = await start("org", [SITE]);
    expect(begun.status).toBe("started");
    expect(new URLSearchParams(github.seen[0]?.body).get("scope")).toBe("repo offline_access");
    await permitPoll();
    github.deviceResult = "approved";
    github.grantedScope = "repo";
    expect(await poll(begun.requestId)).toMatchObject({ status: "connected", connectionId: connection });
    const connected = await t.query(makeFunctionReference<"query">("connection:forOrganization"), { organization: "org" });
    expect(connected).toEqual([expect.objectContaining({ connection, resources: [SITE] })]);
  });
});

describe("the replacement warning", () => {
  const request = makeFunctionReference<"query">("connection:request");
  const replacing = () => ({ connection, organization: "org" });

  test("names every enabled type omitted from the selection, even when it uses the same GitHub scope", async () => {
    const selected = { requested: [SITE] };
    const first = await t.query(request, selected);
    const replacement = await t.query(request, { ...selected, replacing: replacing() });
    expect(first).toMatchObject({ status: "ready", request: { scopes: ["repo"], parameters: {} } });
    expect(replacement).toEqual({
      ...first,
      warning: `${first.warning} If you replace this sign-in, you’ll lose access to ${gitHost.resourceTypes.organization.label} and ${gitHost.resourceTypes.repository.label}.`,
    });
  });

  test("adds no warning when all enabled types are selected again", async () => {
    const selected = { requested: [ORGANIZATION, REPOSITORY, SITE] };
    expect(await t.query(request, { ...selected, replacing: replacing() })).toEqual(await t.query(request, selected));
  });

  test("names Pages sites when they are omitted, even though repositories also use repo", async () => {
    const selected = { requested: [ORGANIZATION, REPOSITORY] };
    const first = await t.query(request, selected);
    const replacement = await t.query(request, { ...selected, replacing: replacing() });
    expect(replacement).toEqual({
      ...first,
      warning: `${first.warning} If you replace this sign-in, you’ll lose access to ${staticSiteHost.resourceTypes.site.label}.`,
    });
  });

  test("uses the resources enabled on the current connection after a narrower sign-in", async () => {
    github.grantedScope = "repo";
    const replaced = await run("connection:connectShared", {
      owner: "owner",
      uses: [{ organization: "org", reach: ["acme"] }],
      requested: [SITE],
      blob: BROUGHT,
    });
    expect(replaced).toMatchObject({ status: "connected", connection });
    const selected = { requested: [REPOSITORY] };
    const first = await t.query(request, selected);
    const replacement = await t.query(request, { ...selected, replacing: replacing() });
    expect(replacement).toEqual({
      ...first,
      warning: `${first.warning} If you replace this sign-in, you’ll lose access to ${staticSiteHost.resourceTypes.site.label}.`,
    });
  });
});

test("the mounted site provider provisions only the authorized ID and checks access again on retry", async () => {
  const type = staticSiteHost.resourceTypes.site;
  const operation = type.operations.provision;
  expect(operation.args).toEqual({});
  expect(operation.requires).toBe("administer");
  expect(operation.idempotent).toBe(true);
  expect(operation.returns.fields.resource).toBe(type.resource);

  const mounted = t.registerComponent<StaticSiteHostComponentApi<"github">>("github", schema, modules);
  github.grantedScope = "repo";
  const caller = { organization: "org", holder: "account:person" };
  const connected = await t.action(mounted.connection.connect, {
    organization: caller.organization, reach: ["acme"], requested: [SITE], blob: BROUGHT,
  });
  if (connected.status !== "connected") throw new Error(connected.reason);
  github.add({ owner: "acme", name: "docs" });
  github.seen = [];
  const id = "acme/docs";
  const target = { connection: connected.connection, caller, id };
  const provision = () => t.action(mounted.sites.provision, target);
  const grant = { resourceType: "site", instance: id, permission: "administer" };
  const replaceGrants = (grants: Array<typeof grant & { immutableId?: string }>) =>
    t.mutation(mounted.connection.allow, { connection: target.connection, ...caller, grants });
  const denied = { status: "refused" };
  expect(await provision()).toMatchObject(denied);
  await replaceGrants([{ ...grant, permission: "publish" }]);
  expect(await provision()).toMatchObject(denied);
  await replaceGrants([{ ...grant, immutableId: "1000" }]);
  expect(await provision()).toMatchObject({ ...denied, reason: expect.stringContaining("immutable ID grant") });
  await replaceGrants([grant, { ...grant, instance: "other/docs" }]);
  expect(await t.action(mounted.sites.provision, { ...target, id: "other/docs" })).toMatchObject(denied);
  expect(await t.action(mounted.sites.provision, { ...target, id: "acme/other" })).toMatchObject(denied);
  expect(await t.action(mounted.sites.provision, { ...target, connection: "unknown" })).toMatchObject(denied);
  for (const extra of [{ spec: { repository: { owner: "other", name: "docs" } } }, { connectionId: "other" }]) {
    await expect(t.action(mounted.sites.provision, { ...target, ...extra })).rejects.toThrow("Unexpected field");
  }
  expect(github.seen).toEqual([]);

  const ready = { status: "ready", resource: { id, url: "https://acme.github.io/docs/", domain: null, revision: null } };
  expect(await provision()).toEqual(ready);
  expect(await provision()).toEqual(ready);
  expect(github.seen.map(({ method, path }) => `${method} ${path}`)).toEqual([
    "GET /repos/acme/docs/pages", "GET /repos/acme/docs", "POST /repos/acme/docs/pages",
    "GET /repos/acme/docs/pages", "GET /repos/acme/docs/pages",
  ]);
  await replaceGrants([]);
  github.seen = [];
  expect(await provision()).toMatchObject(denied);
  expect(github.seen).toEqual([]);
});

describe("a job", () => {
  const files = [{ path: "package.json", contents: "e30K" }, { path: "bun.lock", contents: "e30K" }];
  const sourceArgs = { id: "acme/site", repositoryImmutableId: "1000", ownerImmutableId: "84", branch: "main", expectedHead: SOURCE_HEAD, title: "Install a workflow", files };
  const commitSource = (changes: Record<string, unknown> = {}) =>
    run("repositories:commitSource", { connection, caller: JOB, ...sourceArgs, ...changes });

  test("only the exact pinned write-source grant can append the prepared commit", async () => {
    github.add({ owner: "acme", name: "site" });
    for (const grant of [{ permission: "administer" }, { permission: "write-source" }, { permission: "write-source", immutableId: "1001" }]) {
      await allow([{ instance: "acme/site", ...grant }]);
      expect(await commitSource()).toMatchObject({ status: "refused" });
      expect(github.seen).toEqual([]);
    }
    await allow([{ instance: "acme/site", permission: "write-source", immutableId: "1000" }]);
    expect(await commitSource()).toEqual({ status: "committed", commit: SOURCE_COMMIT });
    expect(github.requests("POST")).toEqual(["/graphql", "/graphql"]);
    const write = JSON.parse(github.seen.at(-1)!.body);
    expect(write.variables.input).toEqual({
      branch: { id: "branch-1000" }, expectedHeadOid: SOURCE_HEAD, message: { headline: "Install a workflow" },
      fileChanges: { additions: files },
    });
  });

  test("a reused repository name or changed immutable owner stops before the branch request", async () => {
    const replacement = github.add({ owner: "acme", name: "site", id: 1001 });
    await allow([{ instance: "acme/site", permission: "write-source", immutableId: "1000" }]);
    expect(await commitSource()).toEqual({ status: "missing" });
    replacement.id = 1000;
    expect(await commitSource({ ownerImmutableId: "85" })).toEqual({ status: "missing" });
    expect(github.requests("POST")).toEqual([]);
  });

  test("a GraphQL stale-head error returns conflict and an unrelated mutation error stays refused", async () => {
    github.add({ owner: "acme", name: "site" });
    await allow([{ instance: "acme/site", permission: "write-source", immutableId: "1000" }]);
    expect(await commitSource({ expectedHead: SOURCE_COMMIT })).toEqual({ status: "conflict" });
    expect(github.requests("POST")).toEqual(["/graphql"]);
    github.changeSourceHeadBeforeWrite = true;
    expect(await commitSource()).toEqual({ status: "conflict" });
    expect(github.requests("POST")).toEqual(["/graphql", "/graphql", "/graphql"]);
    expect(github.sourceHead).toBe("c".repeat(40));

    github.changeSourceHeadBeforeWrite = false;
    github.sourceHead = SOURCE_HEAD;
    github.sourceCommitForbidden = true;
    expect(await commitSource()).toMatchObject({ status: "refused" });
    expect(github.requests("POST")).toHaveLength(5);
    expect(github.sourceHead).toBe(SOURCE_HEAD);
  });

  test("dispatches lock preparation only with this organization's pinned write grant", async () => {
    github.add({ owner: "acme", name: "site" });
    const dispatch = () => run("repositories:dispatchLockPreparation", {
      connection, caller: JOB, id: "acme/site", repositoryImmutableId: "1000", ownerImmutableId: "84",
      branch: "main", expectedHead: SOURCE_HEAD, package: "jive-agentic-workflow-skill-refinement", version: "0.1.2",
    });
    await allow([{ instance: "acme/site", permission: "read", immutableId: "1000" }]);
    expect(await dispatch()).toMatchObject({ status: "refused" });
    expect(github.seen).toEqual([]);
    await allow([{ instance: "acme/site", permission: "write-source", immutableId: "1000" }]);
    expect(await dispatch()).toEqual({ status: "dispatched", runId: "321" });
  });

  test("invalid additions are refused without sending source to GitHub", async () => {
    github.add({ owner: "acme", name: "site" });
    await allow([{ instance: "acme/site", permission: "write-source", immutableId: "1000" }]);
    for (const invalid of [[files[0], files[0]], [{ ...files[0], path: "../package.json" }], [{ ...files[0], contents: "not-base64" }]]) {
      expect(await commitSource({ files: invalid })).toMatchObject({ status: "refused" });
    }
    expect(github.seen).toEqual([]);
  });

  test("with a read grant gets an archive link for that repository, and no other", async () => {
    github.add({ owner: "acme", name: "site" });
    github.add({ owner: "acme", name: "other" });
    await allow([{ instance: "acme/site", permission: "read" }]);
    const link = (id: string) => run("repositories:archiveLink", { connection, caller: JOB, id, ref: "main" });
    expect(await link("Acme/Site")).toMatchObject({ status: "issued" });
    github.seen = [];
    expect(await link("acme/other")).toMatchObject({ status: "refused" });
    expect(github.seen).toEqual([]);
  });

  test("with a read grant gets the check runs of that repository, and no other", async () => {
    github.add({ owner: "acme", name: "site" });
    github.add({ owner: "acme", name: "other" });
    github.checkRuns.set("acme/site@main", [{ id: 1, name: "build", status: "completed", conclusion: "success" }]);
    await allow([{ instance: "acme/site", permission: "read" }]);
    const runsOf = (id: string) => run("repositories:checkRuns", { connection, caller: JOB, id, ref: "main" });
    expect(await runsOf("Acme/Site")).toEqual({ status: "found", runs: [{ name: "build", status: "completed", conclusion: "success", title: null, summary: null }] });
    github.seen = [];
    expect(await runsOf("acme/other")).toMatchObject({ status: "refused" });
    expect(github.seen).toEqual([]);
  });

  test("with a grant of another permission reads no check runs, and GitHub isn't asked", async () => {
    github.add({ owner: "acme", name: "site" });
    for (const permission of ["provision", "administer", "write-source"]) {
      await allow([{ instance: "acme/site", permission }]);
      expect(await run("repositories:checkRuns", { connection, caller: JOB, id: "acme/site", ref: "main" }))
        .toMatchObject({ status: "refused", reason: expect.stringContaining('no grant of "read"') });
    }
    expect(github.seen).toEqual([]);
  });

  test("with no grant gets nothing from any function, and GitHub isn't asked", async () => {
    github.add({ owner: "acme", name: "site" });
    for (const [name, args] of [
      ["repositories:create", { spec: { organization: "acme", name: "new", visibility: "public", defaultBranch: "main" } }],
      ["repositories:get", { id: "acme/site" }],
      ["repositories:list", { parent: { organization: "acme" } }],
      ["repositories:update", { id: "acme/site", changes: { name: "x" } }],
      ["repositories:remove", { id: "acme/site" }],
      ["repositories:archiveLink", { id: "acme/site", ref: "main" }],
      ["repositories:checkRuns", { id: "acme/site", ref: "main" }],
      ["organizations:get", { id: "acme" }],
      ["organizations:list", { parent: {} }],
    ] as const) expect(await run(name, { connection, caller: JOB, ...args })).toMatchObject({ status: "refused" });
    expect(github.seen).toEqual([]);
  });

  test("that may provision can't make a repository public or rename it", async () => {
    github.add({ owner: "acme", name: "site", visibility: "private" });
    await allow([{ instance: "*", permission: "provision" }, { instance: "*", permission: "read" }]);
    for (const changes of [{ visibility: "public" }, { name: "other" }]) {
      expect(await run("repositories:update", { connection, caller: JOB, id: "acme/site", changes })).toMatchObject({ status: "refused" });
    }
    expect(github.requests("PATCH")).toEqual([]);
  });

  test("gets no credential", async () => {
    await allow([{ instance: "acme/site", permission: "read" }]);
    expect(await run("connection:issue", {
      connection, caller: JOB, grant: { resourceType: "repository", instance: "acme/site", permission: "read" },
      job: { repository: { id: "1", owner: "acme", name: "site" }, environment: "latest", step: "build", idToken: null },
    })).toMatchObject({ status: "refused" });
    expect(github.seen).toEqual([]);
  });

  test("with every grant acts in no organization outside the connection's reach", async () => {
    github.add({ owner: "freebies", name: "site" });
    await allow([{ instance: "*", permission: "read" }, { instance: "*", permission: "provision" }, { instance: "*", permission: "administer" }]);
    expect(await run("repositories:archiveLink", { connection, caller: JOB, id: "freebies/site", ref: "main" })).toMatchObject({ status: "refused" });
    expect(await run("repositories:create", { connection, caller: JOB, spec: { organization: "freebies", name: "new", visibility: "public", defaultBranch: "main" } })).toMatchObject({ status: "refused" });
    expect(github.seen).toEqual([]);
  });

  test("provisions a protected repository", async () => {
    await allow([{ instance: "acme/new", permission: "provision" }]);
    expect(await run("repositories:create", { connection, caller: JOB, spec: { organization: "acme", name: "new", visibility: "public", defaultBranch: "main" } }))
      .toMatchObject({ status: "ready", resource: { id: "acme/new", protected: true } });
  });

  test("returns the repository and owner IDs through the read grant", async () => {
    github.add({ owner: "acme", name: "site" });
    await allow([{ instance: "acme/site", permission: "read" }]);

    expect(await run("repositories:get", { connection, caller: JOB, id: "acme/site" }))
      .toMatchObject({ status: "found", resource: { immutableId: "1000", ownerImmutableId: "84" } });
  });

  test("a missing repository and a permanent move both leave the requested name missing", async () => {
    await allow([{ instance: "acme/site", permission: "read" }]);
    const get = () => run("repositories:get", { connection, caller: JOB, id: "acme/site" });
    expect(await get()).toEqual({ status: "missing" });
    github.renamed.set("acme/site", "acme/new");
    expect(await get()).toEqual({ status: "missing" });
    expect(github.requests("GET")).toEqual(["/repos/acme/site", "/repos/acme/site"]);
  });

  test.each([
    { name: "a temporary move", status: 302, path: "/repositories/7" },
    { name: "see other", status: 303, path: "/repositories/7" },
    { name: "a not-modified response", status: 304, path: null },
    { name: "a temporary redirect", status: 307, path: "/repositories/7" },
    { name: "an undocumented permanent redirect", status: 308, path: "/repositories/7" },
    { name: "a move with no location", status: 301, path: null },
    { name: "a move to sign-in", status: 301, path: "/login" },
    { name: "a move with an invalid ID", status: 301, path: "/repositories/0" },
    { name: "a move to a different endpoint", status: 301, path: "/repositories/7/commits" },
    { name: "a move with a query", status: 301, path: "/repositories/7?token=private-location" },
  ])("returns an uncoded refusal for $name without following it", async ({ status, path }) => {
    await allow([{ instance: "acme/site", permission: "read" }]);
    github.repositoryLookup = () => new Response(status === 304 ? null : JSON.stringify({ message: "private-body", code: "accessDenied" }), {
      status, headers: path === null ? {} : { location: github.address + path },
    });
    const answer = await run("repositories:get", { connection, caller: JOB, id: "acme/site" });
    expect(answer).toEqual({ status: "refused", reason: expect.stringContaining(`HTTP ${status}`) });
    expect(answer.reason).not.toContain("private-");
    expect(github.requests("GET")).toEqual(["/repos/acme/site"]);
  });
});

describe("immutable ID grants", () => {
  const link = () => run("repositories:archiveLink", { connection, caller: JOB, id: "acme/site", ref: "main" });

  test("requires explicit archive pins and still refuses pinned updates", async () => {
    const { id } = github.add({ owner: "acme", name: "site" });
    await allow([
      { instance: "acme/site", permission: "read", immutableId: String(id) },
      { instance: "acme/site", permission: "administer", immutableId: String(id) },
    ]);
    for (const answer of [
      await link(),
      await run("repositories:update", { connection, caller: JOB, id: "acme/site", changes: { protected: true } }),
    ]) {
      expect(answer).toMatchObject({ status: "refused", reason: expect.stringContaining("immutable ID grant") });
    }
    expect(github.seen).toEqual([]);
  });

  const pinnedLink = (ref = SOURCE_HEAD, pin = { repositoryImmutableId: "1000", ownerImmutableId: "84" }) =>
    run("repositories:archiveLink", { connection, caller: JOB, id: "acme/site", ref, pin });
  const grantRead = (immutableId: string) => allow([{ instance: "acme/site", permission: "read", immutableId }]);
  const get = () => run("repositories:get", { connection, caller: JOB, id: "ACME/Site" });
  const numbered = "/repositories/1000";
  const rules = numbered + "/rules/branches/main";
  const protection = numbered + "/branches/main/protection";
  const requests = () => github.seen.map(({ method, path }) => `${method} ${path}`);

  test("an exact read grant returns the normal repository projection using only its number for repository and protection reads", async () => {
    github.add({
      owner: "Acme", name: "Site", visibility: "private",
      rulesets: [{ id: 7, enforcement: "active", bypass_actors: [], rules: [{ type: "deletion" }, { type: "non_fast_forward" }] }],
    });
    github.sourceWritable = false;
    await allow([
      { instance: "Acme/site", permission: "read", immutableId: "1000" },
      { instance: "acme/other", permission: "read", immutableId: "1001" },
      { instance: "acme/site", permission: "administer", immutableId: "1002" },
    ]);
    expect(await get()).toEqual({ status: "found", resource: {
      id: "acme/site", organization: "Acme", name: "Site", immutableId: "1000", ownerImmutableId: "84",
      visibility: "private", defaultBranch: "main", protected: true, url: "https://github.com/Acme/Site",
    } });
    expect(requests()).toEqual(["GET /user", "GET " + numbered, "GET " + rules, "GET " + numbered + "/rulesets/7", "GET " + numbered]);
  });

  test("a pinned grant applies only to this holder, organization, reach, name and read permission", async () => {
    const grant = { instance: "acme/site", permission: "read", immutableId: "1000" };
    const denied = { status: "refused", code: "accessDenied" };
    await allow([grant]);
    expect(await run("repositories:list", { connection, caller: JOB, parent: { organization: "acme" } }))
      .toMatchObject({ status: "refused" });
    for (const caller of [{ ...JOB, holder: "repository:2" }, { ...JOB, organization: "org2" }]) {
      expect(await run("repositories:get", { connection, caller, id: grant.instance })).toMatchObject(denied);
    }
    expect(await run("repositories:get", { connection, caller: JOB, id: "acme/other" })).toMatchObject(denied);
    await allow([{ ...grant, instance: "freebies/site" }]);
    expect(await run("repositories:get", { connection, caller: JOB, id: "freebies/site" })).toMatchObject(denied);
    for (const permission of ["administer", "provision", "write-source"]) {
      await allow([{ ...grant, permission }]);
      expect(await get()).toMatchObject(denied);
    }
    await allow([]);
    expect(await get()).toMatchObject(denied);
    expect(github.seen).toEqual([]);
  });

  test("ambiguous read grants never cause probes of candidate repositories", async () => {
    await allow(["1000", "1001"].map(immutableId => ({ instance: "acme/site", permission: "read", immutableId })));
    expect(await get()).toEqual({ status: "refused", reason: expect.stringContaining("immutable ID grant") });
    expect(github.seen).toEqual([]);
  });

  test.each([
    { name: "a changed connected account", accountId: 43, scope: "repo" },
    { name: "a lost repository scope", accountId: 42, scope: "read:org" },
  ])("a pinned read stops before querying the repository after $name", async ({ accountId, scope }) => {
    await grantRead("1000");
    github.accountRequest = () => Response.json({ id: accountId }, { headers: { "X-OAuth-Scopes": scope } });
    expect(await get()).toEqual({ status: "refused", reason: expect.any(String) });
    expect(requests()).toEqual(["GET /user"]);
  });

  test.each([
    { name: "rename", owner: "acme", repo: "moved" },
    { name: "transfer", owner: "elsewhere", repo: "site" },
  ])("a $name followed by reuse of the original name never reads the replacement", async ({ owner, repo }) => {
    github.add({ owner, name: repo });
    github.add({ owner: "acme", name: "site" });
    await grantRead("1000");
    expect(await get()).toEqual({ status: "missing" });
    expect(requests()).toEqual(["GET /user", "GET " + numbered]);
  });

  test.each([
    { name: "another repository ID", change: { id: 1001 }, status: "missing" },
    { name: "another full name", change: { full_name: "acme/other" }, status: "missing" },
    { name: "another owner", change: { owner: { id: 84, login: "other" } }, status: "missing" },
    { name: "another short name", change: { name: "other" }, status: "missing" },
    { name: "another URL", change: { html_url: "https://github.com/other/site" }, status: "missing" },
    { name: "no read permission", change: { permissions: { pull: false, push: true } }, status: "refused" },
    { name: "no permission evidence", change: { permissions: {} }, status: "refused" },
    { name: "an invalid owner ID", change: { owner: { id: 0, login: "acme" } }, status: "refused" },
  ])("a numbered response with $name cannot authorize any branch request", async ({ change, status }) => {
    github.add({ owner: "acme", name: "site" });
    await grantRead("1000");
    github.numberedRequest = async ({ response }) => Response.json({ ...await response.json(), ...change });
    expect(await get()).toEqual(status === "missing" ? { status } : { status, reason: expect.any(String) });
    expect(requests()).toEqual(["GET /user", "GET " + numbered]);
  });

  test.each([{ status: 301 }, { status: 307 }, { status: 403 }, { status: 500 }])(
    "a numbered lookup with HTTP $status is inconclusive and cannot redirect the caller", async ({ status }) => {
      await grantRead("1000");
      github.numberedRequest = () => Response.json({ message: "private-body", code: "accessDenied" }, {
        status, headers: { location: github.address + "/repositories/1001" },
      });
      expect(await get()).toEqual({ status: "refused", reason: `GitHub could not confirm the pinned repository (HTTP ${status})` });
      expect(requests()).toEqual(["GET /user", "GET " + numbered]);
    },
  );

  test("a deleted repository is missing even if another repository has the granted name", async () => {
    github.add({ id: 1001, owner: "acme", name: "site" });
    await grantRead("1000");
    expect(await get()).toEqual({ status: "missing" });
    expect(requests()).toEqual(["GET /user", "GET " + numbered]);
  });

  test("a redirect during protection checks never supplies a branch result or a new destination", async () => {
    github.add({ owner: "acme", name: "site" });
    await grantRead("1000");
    github.numberedRequest = ({ url, response }) => url.pathname === rules
      ? Response.json({ message: "private-body" }, { status: 301, headers: { location: github.address + "/repos/acme/site" } })
      : response;
    expect(await get()).toEqual({ status: "refused", reason: "GitHub could not confirm branch protection (HTTP 301)" });
    expect(requests()).toEqual(["GET /user", "GET " + numbered, "GET " + rules]);
  });

  test.each([
    { name: "first repository lookup", paths: [numbered] },
    { name: "rules lookup", paths: [numbered, rules] },
    { name: "final repository lookup", paths: [numbered, rules, protection, numbered] },
  ])("revocation during the $name withholds the result and stops further requests", async ({ paths }) => {
    github.add({ owner: "acme", name: "site" });
    await grantRead("1000");
    let reads = 0;
    github.numberedRequest = async ({ response }) => {
      if (++reads === paths.length) await allow([]);
      return response;
    };
    expect(await get()).toEqual({ status: "refused", reason: expect.any(String) });
    expect(requests()).toEqual(["GET /user", ...paths.map(path => "GET " + path)]);
  });

  test.each([
    { name: "a different pin", grant: { immutableId: "1001" } },
    { name: "a name grant", grant: {} },
  ])("replacing the pin with $name during the account check cannot authorize the in-flight read", async ({ grant }) => {
    await grantRead("1000");
    github.accountRequest = async () => {
      await allow([{ instance: "acme/site", permission: "read", ...grant }]);
      return Response.json({ id: 42 }, { headers: { "X-OAuth-Scopes": "repo" } });
    };
    expect(await get()).toEqual({ status: "refused", reason: expect.any(String) });
    expect(requests()).toEqual(["GET /user"]);
  });

  test.each([
    { name: "owner ID", change: { owner: { login: "acme", id: 85 } }, status: "missing" },
    { name: "repository ID", change: { id: 1001 }, status: "missing" },
    { name: "default branch", change: { default_branch: "next" }, status: "refused" },
    { name: "permission", change: { permissions: { pull: false } }, status: "refused" },
  ])("a changed $name during protection reads invalidates the pinned result", async ({ change, status }) => {
    github.add({ owner: "acme", name: "site" });
    await grantRead("1000");
    let lookups = 0;
    github.numberedRequest = async ({ url, response }) => url.pathname === numbered && ++lookups === 2
      ? Response.json({ ...await response.json(), ...change }) : response;
    expect(await get()).toEqual(status === "missing" ? { status } : { status, reason: expect.any(String) });
    expect(requests()).toEqual(["GET /user", "GET " + numbered, "GET " + rules, "GET " + protection, "GET " + numbered]);
  });

  test("issues only a five-minute private archive for the verified pin and commit", async () => {
    github.add({ owner: "acme", name: "site", visibility: "private" });
    await grantRead("1000");
    const before = Date.now();
    const answer = await pinnedLink();
    expect(answer).toEqual({
      status: "issued", url: `https://codeload.github.com/acme/site/legacy.tar.gz/${SOURCE_HEAD}?token=ARCHIVE`,
      expiresAt: expect.any(Number),
    });
    expect(answer.expiresAt).toBeGreaterThanOrEqual(before + 300_000);
    expect(answer.expiresAt).toBeLessThanOrEqual(Date.now() + 300_000);
    expect(github.requests("GET")).toEqual(["/repositories/1000", `/repositories/1000/commits/${SOURCE_HEAD}`, `/repositories/1000/tarball/${SOURCE_HEAD}`]);
  });

  test("a wrong repository pin, renamed repository or changed owner sends no archive request", async () => {
    github.add({ owner: "acme", name: "other" });
    const target = github.add({ owner: "acme", name: "site" });
    await grantRead("1000");
    expect(await pinnedLink(SOURCE_HEAD, { repositoryImmutableId: "1001", ownerImmutableId: "84" })).toMatchObject({ status: "refused" });
    expect(github.seen).toEqual([]);
    expect(await pinnedLink()).toEqual({ status: "missing" });
    await grantRead(String(target.id));
    expect(await pinnedLink(SOURCE_HEAD, { repositoryImmutableId: String(target.id), ownerImmutableId: "85" })).toEqual({ status: "missing" });
    expect(github.requests("GET")).toEqual(["/repositories/1000", "/repositories/1001"]);
  });

  test("a branch, absent commit or redirect for a different commit never issues a pinned archive", async () => {
    github.add({ owner: "acme", name: "site", visibility: "private" });
    await grantRead("1000");
    expect(await pinnedLink("main")).toMatchObject({ status: "refused" });
    expect(github.seen).toEqual([]);
    expect(await pinnedLink(SOURCE_COMMIT)).toEqual({ status: "missing" });
    expect(github.requests("GET")).toEqual(["/repositories/1000", `/repositories/1000/commits/${SOURCE_COMMIT}`]);
    github.archiveLocation = () => `https://codeload.github.com/acme/site/legacy.tar.gz/${SOURCE_COMMIT}?token=ARCHIVE`;
    expect(await pinnedLink()).toEqual({ status: "missing" });
  });

  test("a pinned private archive needs a download token and never returns the connector bearer", async () => {
    github.add({ owner: "acme", name: "site", visibility: "private" });
    await grantRead("1000");
    const url = `https://codeload.github.com/acme/site/legacy.tar.gz/${SOURCE_HEAD}`;
    github.archiveLocation = () => url;
    expect(await pinnedLink()).toEqual({ status: "missing" });
    github.archiveLocation = () => `${url}?token=issued%2Dtoken%2D1`;
    const answer = await pinnedLink();
    expect(answer).toMatchObject({ status: "refused" });
    expect(JSON.stringify(answer)).not.toContain("issued-token");
  });

  test.each([{ instance: "acme/site" }, { instance: "*" }])("an unpinned grant on $instance permits the name even alongside a stale pin", async ({ instance }) => {
    github.add({ owner: "acme", name: "site" });
    await allow([
      { instance: "acme/site", permission: "read", immutableId: "999" },
      { instance, permission: "read" },
    ]);
    expect(await get()).toMatchObject({ status: "found", resource: { id: "acme/site", immutableId: "1000" } });
    expect(requests()).toEqual(["GET /repos/acme/site", "GET /repos/acme/site/rules/branches/main", "GET /repos/acme/site/branches/main/protection"]);
    expect((await link()).status).toBe("issued");
  });

  test("read check runs only with the pin the grant names, at the repository's owner and name", async () => {
    github.add({ owner: "acme", name: "site" });
    github.checkRuns.set(`acme/site@${SOURCE_HEAD}`, [{ id: 1, name: "build", status: "completed", conclusion: "success" }]);
    await grantRead("1000");
    const runsOf = (pin?: { readonly repositoryImmutableId: string; readonly ownerImmutableId: string }) =>
      run("repositories:checkRuns", { connection, caller: JOB, id: "acme/site", ref: SOURCE_HEAD, ...(pin === undefined ? {} : { pin }) });
    expect(await runsOf()).toMatchObject({ status: "refused", reason: expect.stringContaining("immutable ID grant") });
    expect(github.seen).toEqual([]);
    expect(await runsOf({ repositoryImmutableId: "1000", ownerImmutableId: "84" })).toMatchObject({ status: "found", runs: [{ name: "build" }] });
    expect(github.requests("GET")).toEqual(["/repositories/1000", `/repos/acme/site/commits/${SOURCE_HEAD}/check-runs`]);
  });

  test("a pinned repository now under another owner is missing, and no check runs are read at its old name", async () => {
    github.add({ owner: "other", name: "site" });
    github.add({ owner: "acme", name: "site" });
    github.checkRuns.set(`acme/site@${SOURCE_HEAD}`, [{ id: 1, name: "build", status: "completed", conclusion: "success" }]);
    await grantRead("1000");
    const pin = { repositoryImmutableId: "1000", ownerImmutableId: "84" };
    expect(await run("repositories:checkRuns", { connection, caller: JOB, id: "acme/site", ref: SOURCE_HEAD, pin })).toEqual({ status: "missing" });
    expect(github.requests("GET")).toEqual(["/repositories/1000"]);
  });

  test("refuses a pinned organization read before querying GitHub", async () => {
    await allow([{ resourceType: "organization", instance: "acme", permission: "read", immutableId: "999" }]);
    const answer = await run("organizations:get", { connection, caller: JOB, id: "acme" });
    expect(answer).toMatchObject({ status: "refused", reason: expect.stringContaining("immutable ID grant") });
    expect(github.seen).toEqual([]);
  });
});

test("another organization's caller holding the same grant gets nothing, and GitHub isn't asked", async () => {
  github.add({ owner: "acme", name: "site" });
  await allow([{ instance: "acme/site", permission: "read" }]);
  expect(await run("repositories:get", { connection, caller: { ...JOB, organization: "other" }, id: "acme/site" })).toMatchObject({ status: "refused" });
  expect(github.seen).toEqual([]);
});

describe("the credential", () => {
  test("is sealed at rest, and in no function's answer", async () => {
    const stored = await t.run(async (ctx) => await ctx.db.query("connections").collect());
    expect(JSON.stringify(stored)).not.toContain("issued-token");
    expect(JSON.stringify(stored)).not.toContain("refresh-token");
    expect(JSON.stringify(await t.query(makeFunctionReference<"query">("connection:status"), { connection, organization: "org" }))).not.toContain("token");
  });

  test("due to end is renewed once, whoever asks at the same time", async () => {
    github.add({ owner: "acme", name: "site" });
    await allow([{ instance: "acme/site", permission: "read" }]);
    await t.run(async (ctx) => { for (const one of await ctx.db.query("connections").collect()) await ctx.db.patch(one._id, { expiresAt: Date.now() + 1000 }); });
    const answers = await Promise.all(["main", "v1", "v2"].map((ref) => run("repositories:archiveLink", { connection, caller: JOB, id: "acme/site", ref })));
    expect(answers.map(({ status }) => status)).toEqual(["issued", "issued", "issued"]);
    expect(github.requests("POST")).toEqual(["/login/oauth/access_token"]);
  });

  test("one organization can disconnect without ending the other organization's sign-in", async () => {
    github.add({ owner: "freebies", name: "site" });
    await t.mutation(makeFunctionReference<"mutation">("connection:allow"), {
      connection, organization: "org2", holder: JOB.holder,
      grants: [{ resourceType: "repository", instance: "freebies/site", permission: "read" }],
    });
    expect(await run("connection:disconnect", { connection, organization: "org" })).toMatchObject({ status: "disconnected" });
    expect(github.requests("DELETE")).toEqual([]);
    const caller = { ...JOB, organization: "org2" };
    expect(await run("repositories:archiveLink", { connection, caller, id: "freebies/site", ref: "main" })).toMatchObject({ status: "issued" });
    expect(await run("connection:disconnect", { connection, organization: "org2" })).toMatchObject({ status: "disconnected" });
    expect(await run("repositories:archiveLink", { connection, caller, id: "freebies/site", ref: "main" })).toMatchObject({ status: "refused" });
  });

  test("a refused renewal releases its lock through the component's exported mutation", async () => {
    github.add({ owner: "acme", name: "site" });
    await allow([{ instance: "acme/site", permission: "read" }]);
    await t.run(async (ctx) => {
      for (const one of await ctx.db.query("connections").collect()) await ctx.db.patch(one._id, { expiresAt: Date.now() + 1000 });
    });
    github.grantedScope = "repo,read:org,delete_repo";
    const answer = await run("repositories:archiveLink", { connection, caller: JOB, id: "acme/site", ref: "main" });
    expect(answer.status).toBe("refused");
    expect(JSON.stringify(answer)).not.toContain("issued-token");
    expect(JSON.stringify(answer)).not.toContain("refresh-token");
    const stored = await t.run(async (ctx) => await ctx.db.query("connections").collect());
    expect(stored[0]!.refreshLockedUntil).toBe(0);
    expect(github.requests("GET")).toEqual([]);
  });

  test("isn't connected from a code GitHub refuses", async () => {
    const refused = await run("connection:connectShared", { owner: "another-owner", uses: [{ organization: "other", reach: ["acme"] }], requested: EVERY_RESOURCE_TYPE, blob: JSON.stringify({ code: "no", codeVerifier: VERIFIER, redirectUri: REDIRECT }) });
    expect(refused).toMatchObject({ status: "refused" });
  });
});
