import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, rm } from "node:fs/promises";
import { convexTest, type TestConvex } from "convex-test";
import { makeFunctionReference } from "convex/server";
import { Array as Arr, Option, Schema } from "effect";
import { gitHost } from "jive-resource-provider-git-host";
import { staticSiteHost } from "jive-resource-provider-static-site-host";
import { EVERY_RESOURCE_TYPE } from "../src/component/github/credential";
import { DEPLOY_KEY_TITLE_PREFIX, DEPLOY_KEY_TTL_MS } from "../src/component/github/deployKeys";
import schema from "../src/component/schema";
import {
  CHECK_RUN,
  CODE,
  DEVICE_CODE,
  FakeGitHub,
  PULL_REQUEST as PULL_REQUEST_7,
  REDIRECT,
  SOURCE_COMMIT,
  SOURCE_HEAD,
  USER_CODE,
  VERIFIER,
} from "./fake-github";
import { withoutDomain } from "./json";

/** The component's own functions on an in-memory Convex: the check in front of GitHub, and GitHub behind it. */

const modules = {
  "/convex/_generated/api.js": async () => ({}),
  "/convex/connection.ts": () => import("../src/component/connection"),
  "/convex/deployKeys.ts": () => import("../src/component/deployKeys"),
  "/convex/deviceSignIn.ts": () => import("../src/component/deviceSignIn"),
  "/convex/organizations.ts": () => import("../src/component/organizations"),
  "/convex/pullRequests.ts": () => import("../src/component/pullRequests"),
  "/convex/repositories.ts": () => import("../src/component/repositories"),
  "/convex/sites.ts": () => import("../src/component/sites"),
};
const ENVIRONMENT = ["CONNECTION_KEY", "GITHUB_API_URL", "GITHUB_WEB_URL"] as const;
const before = ENVIRONMENT.map((name) => ({ name, maybeValue: Option.fromUndefinedOr(process.env[name]) }));
const JOB = { holder: "repository:1", organization: "org" };
const BROUGHT = JSON.stringify({ code: CODE, codeVerifier: VERIFIER, redirectUri: REDIRECT });
const ORGANIZATION = { provider: "git-host", resourceType: "organization" };
const REPOSITORY = { provider: "git-host", resourceType: "repository" };
const PULL_REQUEST = { provider: "git-host", resourceType: "pullRequest" };
const SITE = { provider: "static-site-host", resourceType: "site" };

let github: FakeGitHub;
let t: TestConvex<typeof schema>;
let connection: string;

const run = (name: string, args: Readonly<Record<string, unknown>>): Promise<unknown> => t.action(makeFunctionReference<"action">(name), args);
const ask = (name: string, args: Readonly<Record<string, unknown>>): Promise<unknown> => t.query(makeFunctionReference<"query">(name), args);
/** Reads what a test needs from an answer, which fails when the answer is another. */
const connected = Schema.decodeUnknownSync(Schema.Struct({ status: Schema.Literal("connected"), connection: Schema.String }));
const started = Schema.decodeUnknownSync(Schema.Struct({ status: Schema.Literal("started"), requestId: Schema.String }));
const issued = Schema.decodeUnknownSync(Schema.Struct({ status: Schema.Literal("issued"), url: Schema.String, expiresAt: Schema.Number }));
const statuses = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ status: Schema.String })));
/** Grants on repositories, unless one names another type. */
const allow = (grants: ReadonlyArray<Readonly<Record<string, string>>>) =>
  t.mutation(makeFunctionReference<"mutation">("connection:allow"), {
    connection,
    organization: "org",
    holder: JOB.holder,
    grants: grants.map((grant) => ({ resourceType: "repository", ...grant })),
  });

beforeEach(async () => {
  github = new FakeGitHub();
  process.env["CONNECTION_KEY"] = `1:${btoa(String.fromCharCode(...new Uint8Array(32).fill(7)))}`;
  process.env["GITHUB_API_URL"] = github.address;
  process.env["GITHUB_WEB_URL"] = github.address;
  t = convexTest(schema, modules);
  const answer = await run("connection:connectShared", {
    owner: "owner",
    uses: [
      { organization: "org", reach: ["acme"] },
      { organization: "org2", reach: ["freebies"] },
    ],
    blob: BROUGHT,
    requested: EVERY_RESOURCE_TYPE,
  });
  connection = connected(answer).connection;
  github.seen = [];
});
afterEach(() => github.stop());
afterAll(() => {
  for (const { name, maybeValue } of before) {
    delete process.env[name];
    if (Option.isSome(maybeValue)) process.env[name] = maybeValue.value;
  }
});

describe("GitHub device authorization", () => {
  const start = (organization = "org", requested = EVERY_RESOURCE_TYPE) => run("deviceSignIn:start", { owner: "owner", organization, requested });
  const uses = [
    { organization: "org", reach: ["acme"] },
    { organization: "org2", reach: ["freebies"] },
  ];
  const poll = (
    requestId: string,
    owner = "owner",
    available: ReadonlyArray<{ readonly organization: string; readonly reach: ReadonlyArray<string> }> = uses,
  ) => run("deviceSignIn:poll", { owner, requestId, uses: available });
  const permitPoll = () =>
    t.run(async ({ db }) => {
      const { _id, state } = Option.getOrThrow(Option.fromNullOr(await db.query("deviceSignIns").withIndex("by_creation_time").unique()));
      if (state.status !== "waiting") throw new Error("Expected pending authorization");
      await db.patch(_id, { state: { ...state, pollAt: Date.now() - 1 } });
    });
  /** The scopes of each request for a device code. */
  const scopesAsked = () => github.seen.filter(({ path }) => path === "/login/device/code").flatMap(({ body }) => new URLSearchParams(body).getAll("scope"));

  test("shows only the user code, binds polling to the starting account and organization, and seals approval once", async () => {
    const answer = await start();
    expect(answer).toMatchObject({ status: "started", userCode: USER_CODE, verificationUrl: "https://github.com/login/device", pollAfterMs: 5000 });
    expect(JSON.stringify(answer)).not.toContain(DEVICE_CODE);
    const begun = started(answer);
    const rows = await t.run(({ db }) => db.query("deviceSignIns").withIndex("by_creation_time").take(256));
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain(DEVICE_CODE);
    expect(await start()).toMatchObject({ status: "started", requestId: begun.requestId });
    expect(await start("org2")).toMatchObject({ status: "refused" });
    expect(await poll(begun.requestId, "different-owner")).toMatchObject({ status: "refused" });
    expect(await poll(begun.requestId, "owner", uses.slice(1))).toMatchObject({ status: "refused" });
    const present = (organization: string) => ask("deviceSignIn:present", { owner: "owner", organization, requestId: begun.requestId });
    expect(await present("org")).toMatchObject({ status: "started", userCode: USER_CODE });
    expect(await present("org2")).toBeNull();
    expect(await run("deviceSignIn:poll", { owner: "owner", organization: "org2", requestId: begun.requestId, uses })).toMatchObject({ status: "refused" });
    expect(await poll(begun.requestId)).toMatchObject({ status: "pending" });
    expect(github.requests("POST")).toEqual(["/login/device/code"]);
    expect(scopesAsked()).toEqual(["repo read:org offline_access"]);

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
    expect(statuses(concurrent).every(({ status }) => status === "connected" || status === "pending")).toBe(true);
    expect(await poll(begun.requestId)).toEqual(expect.objectContaining({ status: "connected", account: "Person", connectionId: expect.any(String) }));
    const recorded = await t.run(async ({ db }) => ({
      requests: await db.query("deviceSignIns").withIndex("by_creation_time").take(256),
      uses: await db.query("connectionUses").withIndex("by_creation_time").take(256),
    }));
    expect(recorded.uses.map(({ organization }) => organization).sort()).toEqual(["org", "org2"]);
    expect(recorded.requests.map(({ state }) => state)).toEqual([
      { status: "finished", result: { status: "connected", account: "Person", connectionId: expect.any(String) } },
    ]);
    expect(github.requests("POST").filter((path) => path === "/login/oauth/access_token")).toHaveLength(3);
    expect(github.ended).toEqual(["issued-token-1"]);
  });

  test.each([
    ["access_denied", "denied"],
    ["expired_token", "expired"],
  ] as const)("reports GitHub %s without replacing a connection", async (gitHubAnswer, expected) => {
    const begun = started(await start());
    await permitPoll();
    github.deviceResult = gitHubAnswer;
    expect(await poll(begun.requestId)).toMatchObject({ status: expected });
    expect(github.ended).toEqual([]);
  });

  test("refuses a verification page outside GitHub", async () => {
    github.deviceVerificationUrl = "https://example.test/login/device";
    expect(await start()).toMatchObject({ status: "refused" });
    expect(await t.run(({ db }) => db.query("deviceSignIns").withIndex("by_creation_time").take(256))).toEqual([]);
  });

  test("connects a fresh organization with wildcard reach and only its requested resources", async () => {
    t = convexTest(schema, modules);
    const begun = started(await start("fresh", [SITE]));
    expect(scopesAsked()).toEqual(["repo offline_access"]);
    await permitPoll();
    const freshUse = [{ organization: "fresh", reach: ["*"] }];
    expect(await poll(begun.requestId, "owner", freshUse)).toEqual({ status: "pending", pollAfterMs: 5000 });

    await permitPoll();
    github.deviceResult = "approved";
    github.grantedScope = "repo";
    const result = await poll(begun.requestId, "owner", freshUse);
    expect(result).toEqual({ status: "connected", account: "Person", connectionId: expect.any(String) });
    const { connectionId } = Schema.decodeUnknownSync(Schema.Struct({ connectionId: Schema.String }))(result);
    const list = "connection:forOrganization";
    expect(await ask(list, { organization: "fresh" })).toEqual([expect.objectContaining({ connection: connectionId, resources: [SITE] })]);
    for (const organization of ["other", "account:owner"]) {
      expect(await ask(list, { organization })).toEqual([]);
    }
    await t.run(async ({ db }) => {
      expect(await db.query("connections").withIndex("by_creation_time").take(256)).toEqual([expect.objectContaining({ organization: "fresh", reach: ["*"] })]);
      expect(await db.query("connectionUses").withIndex("by_creation_time").take(256)).toEqual([]);
    });
  });

  test.each([
    { name: "a different organization", available: [{ organization: "other", reach: ["*"] }] },
    {
      name: "multiple organizations",
      available: [
        { organization: "org", reach: ["*"] },
        { organization: "org2", reach: ["freebies"] },
      ],
    },
    { name: "wildcard mixed with a name", available: [{ organization: "org", reach: ["*", "acme"] }] },
  ])("refuses wildcard device sign-in for $name before exchanging the code", async ({ available }) => {
    const begun = started(await start());
    await permitPoll();
    github.deviceResult = "approved";
    expect(await poll(begun.requestId, "owner", available)).toMatchObject({ status: "refused" });
    expect(github.requests("POST")).toEqual(["/login/device/code"]);
    expect(github.ended).toEqual([]);
  });

  test("requests repo for Pages and enables only Pages even though repo covers repositories", async () => {
    const begun = started(await start("org", [SITE]));
    expect(scopesAsked()).toEqual(["repo offline_access"]);
    await permitPoll();
    github.deviceResult = "approved";
    github.grantedScope = "repo";
    expect(await poll(begun.requestId)).toMatchObject({ status: "connected", connectionId: connection });
    expect(await ask("connection:forOrganization", { organization: "org" })).toEqual([expect.objectContaining({ connection, resources: [SITE] })]);
  });
});

describe("the replacement warning", () => {
  const Asked = Schema.Struct({
    status: Schema.Literal("ready"),
    request: Schema.Struct({ scopes: Schema.Array(Schema.String), parameters: Schema.Struct({}) }),
    warning: Schema.String,
  });
  const request = async (args: Readonly<Record<string, unknown>>) =>
    Schema.decodeUnknownSync(Asked, { onExcessProperty: "error" })(await ask("connection:request", args));
  const replacing = () => ({ connection, organization: "org" });

  test("names every enabled type omitted from the selection, even when it uses the same GitHub scope", async () => {
    const selected = { requested: [SITE] };
    const first = await request(selected);
    const replacement = await request({ ...selected, replacing: replacing() });
    expect(first).toMatchObject({ status: "ready", request: { scopes: ["repo"], parameters: {} } });
    expect(replacement).toEqual({
      ...first,
      warning: `${first.warning} If you replace this sign-in, you’ll lose access to ${gitHost.resourceTypes.organization.label}, ${gitHost.resourceTypes.repository.label}, and ${gitHost.resourceTypes.pullRequest.label}.`,
    });
  });

  test("adds no warning when all enabled types are selected again", async () => {
    const selected = { requested: EVERY_RESOURCE_TYPE };
    expect(await request({ ...selected, replacing: replacing() })).toEqual(await request(selected));
  });

  test("names Pages sites when they are omitted, even though repositories also use repo", async () => {
    const selected = { requested: [ORGANIZATION, REPOSITORY, PULL_REQUEST] };
    const first = await request(selected);
    const replacement = await request({ ...selected, replacing: replacing() });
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
    const first = await request(selected);
    const replacement = await request({ ...selected, replacing: replacing() });
    expect(replacement).toEqual({
      ...first,
      warning: `${first.warning} If you replace this sign-in, you’ll lose access to ${staticSiteHost.resourceTypes.site.label}.`,
    });
  });
});

describe("a job", () => {
  const file = { path: "package.json", contents: "e30K" };
  const files = [file, { path: "bun.lock", contents: "e30K" }];
  const sourceArgs = {
    id: "acme/site",
    repositoryImmutableId: "1000",
    ownerImmutableId: "84",
    branch: "main",
    expectedHead: SOURCE_HEAD,
    title: "Install a workflow",
    files,
  };
  const commitSource = (changes: Record<string, unknown> = {}) => run("repositories:commitSource", { connection, caller: JOB, ...sourceArgs, ...changes });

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
    expect(github.bodies("POST").at(-1)).toMatchObject({
      variables: {
        input: {
          branch: { id: "branch-1000" },
          expectedHeadOid: SOURCE_HEAD,
          message: { headline: "Install a workflow" },
          fileChanges: { additions: files },
        },
      },
    });
  });

  test("a reused repository name or changed immutable owner stops before the branch request", async () => {
    const replacement = github.add({ owner: "acme", name: "site" });
    replacement.id = 1001;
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
    const dispatch = () =>
      run("repositories:dispatchLockPreparation", {
        connection,
        caller: JOB,
        id: "acme/site",
        repositoryImmutableId: "1000",
        ownerImmutableId: "84",
        branch: "main",
        expectedHead: SOURCE_HEAD,
        package: "jive-agentic-workflow-skill-refinement",
        version: "0.1.2",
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
    for (const invalid of [[file, file], [{ ...file, path: "../package.json" }], [{ ...file, contents: "not-base64" }]]) {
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
    github.checkRuns.set("acme/site@main", [CHECK_RUN]);
    await allow([{ instance: "acme/site", permission: "read" }]);
    const runsOf = (id: string) => run("repositories:checkRuns", { connection, caller: JOB, id, ref: "main" });
    // Convex answers an object's keys in the order of their names.
    expect(JSON.stringify(await runsOf("Acme/Site"))).toBe(
      '{"runs":[{"conclusion":"success","name":"build","status":"completed","summary":null,"title":null}],"status":"found"}',
    );
    github.seen = [];
    expect(await runsOf("acme/other")).toMatchObject({ status: "refused" });
    expect(github.seen).toEqual([]);
  });

  test("with a grant of another permission reads no check runs, and GitHub isn't asked", async () => {
    github.add({ owner: "acme", name: "site" });
    for (const permission of ["provision", "administer", "write-source"]) {
      await allow([{ instance: "acme/site", permission }]);
      expect(await run("repositories:checkRuns", { connection, caller: JOB, id: "acme/site", ref: "main" })).toMatchObject({
        status: "refused",
        reason: expect.stringContaining('no grant of "read"'),
      });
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
      ["sites:setup", { id: "acme/site", repository: { provider: "git-host", resourceType: "repository", id: "acme/site" } }],
    ] as const)
      expect(await run(name, { connection, caller: JOB, ...args })).toMatchObject({ status: "refused" });
    expect(github.seen).toEqual([]);
  });

  test("that may provision can't make a repository public or rename it", async () => {
    github.add({ owner: "acme", name: "site" }).visibility = "private";
    await allow([
      { instance: "*", permission: "provision" },
      { instance: "*", permission: "read" },
    ]);
    for (const changes of [{ visibility: "public" }, { name: "other" }]) {
      expect(await run("repositories:update", { connection, caller: JOB, id: "acme/site", changes })).toMatchObject({ status: "refused" });
    }
    expect(github.requests("PATCH")).toEqual([]);
  });

  test("gets no credential", async () => {
    await allow([{ instance: "acme/site", permission: "read" }]);
    expect(
      await run("connection:issue", {
        connection,
        caller: JOB,
        grant: { resourceType: "repository", instance: "acme/site", permission: "read" },
        job: { repository: { id: "1", owner: "acme", name: "site" }, environment: "latest", step: "build", idToken: JSON.parse("null") },
      }),
    ).toMatchObject({ status: "refused" });
    expect(github.seen).toEqual([]);
  });

  test("with every grant acts in no organization outside the connection's reach", async () => {
    github.add({ owner: "freebies", name: "site" });
    await allow([
      { instance: "*", permission: "read" },
      { instance: "*", permission: "provision" },
      { instance: "*", permission: "administer" },
    ]);
    expect(await run("repositories:archiveLink", { connection, caller: JOB, id: "freebies/site", ref: "main" })).toMatchObject({ status: "refused" });
    expect(
      await run("repositories:create", {
        connection,
        caller: JOB,
        spec: { organization: "freebies", name: "new", visibility: "public", defaultBranch: "main" },
      }),
    ).toMatchObject({ status: "refused" });
    expect(github.seen).toEqual([]);
  });

  test("provisions a protected repository", async () => {
    await allow([{ instance: "acme/new", permission: "provision" }]);
    expect(
      await run("repositories:create", { connection, caller: JOB, spec: { organization: "acme", name: "new", visibility: "public", defaultBranch: "main" } }),
    ).toMatchObject({ status: "ready", resource: { id: "acme/new", protected: true } });
  });

  test("returns the repository and owner IDs through the read grant", async () => {
    github.add({ owner: "acme", name: "site" });
    await allow([{ instance: "acme/site", permission: "read" }]);

    expect(await run("repositories:get", { connection, caller: JOB, id: "acme/site" })).toMatchObject({
      status: "found",
      resource: { immutableId: "1000", ownerImmutableId: "84" },
    });
  });
});

describe("pull requests", () => {
  const opening = { organization: "acme", repository: "site", head: "fix-links", base: "main", title: "Fix links", body: "", draft: false };
  const pullRequestGrant = (instance: string, permission: string) => ({ resourceType: "pullRequest", instance, permission });

  test("a write-source grant on the repository's id opens one there, and in no other repository", async () => {
    github.add({ owner: "acme", name: "site" });
    github.add({ owner: "acme", name: "other" });
    await allow([pullRequestGrant("acme/site", "write-source")]);
    expect(await run("pullRequests:create", { connection, caller: JOB, spec: opening })).toMatchObject({
      status: "ready",
      resource: { id: "acme/site/1", state: "open" },
    });
    github.seen = [];
    expect(await run("pullRequests:create", { connection, caller: JOB, spec: { ...opening, repository: "other" } })).toMatchObject({
      status: "refused",
      reason: expect.stringContaining('no grant of "write-source" on the pullRequest "acme/other"'),
    });
    expect(github.seen).toEqual([]);
  });

  test("a grant on the repository opens none, and opening one grants nothing on it", async () => {
    github.add({ owner: "acme", name: "site" });
    await allow([
      { instance: "acme/site", permission: "write-source" },
      { instance: "acme/site", permission: "read" },
    ]);
    expect(await run("pullRequests:create", { connection, caller: JOB, spec: opening })).toMatchObject({ status: "refused" });
    await allow([pullRequestGrant("acme/site", "write-source")]);
    expect(await run("pullRequests:create", { connection, caller: JOB, spec: opening })).toMatchObject({ status: "ready" });
    github.seen = [];
    expect(await run("pullRequests:get", { connection, caller: JOB, id: "acme/site/1" })).toMatchObject({ status: "refused" });
    expect(await run("pullRequests:update", { connection, caller: JOB, id: "acme/site/1", changes: { state: "closed" } })).toMatchObject({ status: "refused" });
    expect(github.seen).toEqual([]);
  });

  test("reads, lists and closes with the grants each needs", async () => {
    github.add({ owner: "acme", name: "site" });
    github.pullRequests.push({ ...PULL_REQUEST_7, number: 7 });
    await allow([pullRequestGrant("acme/site/7", "read"), pullRequestGrant("acme/site/7", "write-source")]);
    expect(await run("pullRequests:get", { connection, caller: JOB, id: "Acme/Site/7" })).toMatchObject({ status: "found", resource: { id: "acme/site/7" } });
    expect(await run("pullRequests:list", { connection, caller: JOB, parent: { organization: "acme", repository: "site" } })).toMatchObject({
      status: "refused",
    });
    expect(await run("pullRequests:update", { connection, caller: JOB, id: "acme/site/7", changes: { state: "closed" } })).toMatchObject({
      status: "ready",
      resource: { state: "closed" },
    });
    await allow([pullRequestGrant("*", "read")]);
    expect(await run("pullRequests:list", { connection, caller: JOB, parent: { organization: "acme", repository: "site", head: "fix-links" } })).toEqual({
      status: "listed",
      resources: [],
    });
  });

  test("a connection whose sign-in didn't enable pull requests serves none", async () => {
    t = convexTest(schema, modules);
    github.add({ owner: "acme", name: "site" });
    github.grantedScope = "repo";
    const answer = connected(
      await run("connection:connectShared", { owner: "owner", uses: [{ organization: "org", reach: ["acme"] }], blob: BROUGHT, requested: [REPOSITORY] }),
    );
    await t.mutation(makeFunctionReference<"mutation">("connection:allow"), {
      connection: answer.connection,
      organization: "org",
      holder: JOB.holder,
      grants: [pullRequestGrant("acme/site", "write-source")],
    });
    github.seen = [];
    expect(await run("pullRequests:create", { connection: answer.connection, caller: JOB, spec: opening })).toMatchObject({
      status: "refused",
      reason: expect.stringContaining("isn't enabled on this connection"),
    });
    expect(github.seen).toEqual([]);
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
    for (const answer of [await link(), await run("repositories:update", { connection, caller: JOB, id: "acme/site", changes: { protected: true } })]) {
      expect(answer).toMatchObject({ status: "refused", reason: expect.stringContaining("immutable ID grant") });
    }
    expect(github.seen).toEqual([]);
  });

  const pinnedLink = (ref = SOURCE_HEAD, pin = { repositoryImmutableId: "1000", ownerImmutableId: "84" }) =>
    run("repositories:archiveLink", { connection, caller: JOB, id: "acme/site", ref, pin });
  const grantRead = (immutableId: string) => allow([{ instance: "acme/site", permission: "read", immutableId }]);

  test("issues only a five-minute private archive for the verified pin and commit", async () => {
    github.add({ owner: "acme", name: "site" }).visibility = "private";
    await grantRead("1000");
    const before = Date.now();
    const answer = await pinnedLink();
    expect(answer).toEqual({
      status: "issued",
      url: `https://codeload.github.com/acme/site/legacy.tar.gz/${SOURCE_HEAD}?token=ARCHIVE`,
      expiresAt: expect.any(Number),
    });
    expect(issued(answer).expiresAt).toBeGreaterThanOrEqual(before + 300_000);
    expect(issued(answer).expiresAt).toBeLessThanOrEqual(Date.now() + 300_000);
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
    github.add({ owner: "acme", name: "site" }).visibility = "private";
    await grantRead("1000");
    expect(await pinnedLink("main")).toMatchObject({ status: "refused" });
    expect(github.seen).toEqual([]);
    expect(await pinnedLink(SOURCE_COMMIT)).toEqual({ status: "missing" });
    expect(github.requests("GET")).toEqual(["/repositories/1000", `/repositories/1000/commits/${SOURCE_COMMIT}`]);
    github.archiveLocation = () => `https://codeload.github.com/acme/site/legacy.tar.gz/${SOURCE_COMMIT}?token=ARCHIVE`;
    expect(await pinnedLink()).toEqual({ status: "missing" });
  });

  test("a pinned private archive needs a download token and never returns the connector bearer", async () => {
    github.add({ owner: "acme", name: "site" }).visibility = "private";
    await grantRead("1000");
    const url = `https://codeload.github.com/acme/site/legacy.tar.gz/${SOURCE_HEAD}`;
    github.archiveLocation = () => url;
    expect(await pinnedLink()).toEqual({ status: "missing" });
    github.archiveLocation = () => `${url}?token=issued%2Dtoken%2D1`;
    const answer = await pinnedLink();
    expect(answer).toMatchObject({ status: "refused" });
    expect(JSON.stringify(answer)).not.toContain("issued-token");
  });

  test("an unpinned grant permits the name even alongside a stale pin", async () => {
    github.add({ owner: "acme", name: "site" });
    await allow([
      { instance: "acme/site", permission: "read", immutableId: "999" },
      { instance: "acme/site", permission: "read" },
    ]);
    expect(await link()).toMatchObject({ status: "issued" });
  });

  test("read check runs only with the pin the grant names, at the repository's owner and name", async () => {
    github.add({ owner: "acme", name: "site" });
    github.checkRuns.set(`acme/site@${SOURCE_HEAD}`, [CHECK_RUN]);
    await grantRead("1000");
    const read = { connection, caller: JOB, id: "acme/site", ref: SOURCE_HEAD };
    expect(await run("repositories:checkRuns", read)).toMatchObject({ status: "refused", reason: expect.stringContaining("immutable ID grant") });
    expect(github.seen).toEqual([]);
    expect(await run("repositories:checkRuns", { ...read, pin: { repositoryImmutableId: "1000", ownerImmutableId: "84" } })).toMatchObject({
      status: "found",
      runs: [{ name: "build" }],
    });
    expect(github.requests("GET")).toEqual(["/repositories/1000", `/repos/acme/site/commits/${SOURCE_HEAD}/check-runs`]);
  });

  test("a pinned repository now under another owner is missing, and no check runs are read at its old name", async () => {
    github.add({ owner: "other", name: "site" });
    github.add({ owner: "acme", name: "site" });
    github.checkRuns.set(`acme/site@${SOURCE_HEAD}`, [CHECK_RUN]);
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
    const stored = await t.run(async (ctx) => await ctx.db.query("connections").withIndex("by_creation_time").take(256));
    expect(JSON.stringify(stored)).not.toContain("issued-token");
    expect(JSON.stringify(stored)).not.toContain("refresh-token");
    expect(JSON.stringify(await ask("connection:status", { connection, organization: "org" }))).not.toContain("token");
  });

  test("due to end is renewed once, whoever asks at the same time", async () => {
    github.add({ owner: "acme", name: "site" });
    await allow([{ instance: "acme/site", permission: "read" }]);
    await t.run(async (ctx) => {
      for (const one of await ctx.db.query("connections").withIndex("by_creation_time").take(256))
        await ctx.db.patch(one._id, { expiresAt: Date.now() + 1000 });
    });
    const answers = await Promise.all(["main", "v1", "v2"].map((ref) => run("repositories:archiveLink", { connection, caller: JOB, id: "acme/site", ref })));
    expect(statuses(answers).map(({ status }) => status)).toEqual(["issued", "issued", "issued"]);
    expect(github.requests("POST")).toEqual(["/login/oauth/access_token"]);
  });

  test("one organization can disconnect without ending the other organization's sign-in", async () => {
    github.add({ owner: "freebies", name: "site" });
    await t.mutation(makeFunctionReference<"mutation">("connection:allow"), {
      connection,
      organization: "org2",
      holder: JOB.holder,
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
      for (const one of await ctx.db.query("connections").withIndex("by_creation_time").take(256))
        await ctx.db.patch(one._id, { expiresAt: Date.now() + 1000 });
    });
    github.grantedScope = "repo,read:org,delete_repo";
    const answer = await run("repositories:archiveLink", { connection, caller: JOB, id: "acme/site", ref: "main" });
    expect(answer).toMatchObject({ status: "refused" });
    expect(JSON.stringify(answer)).not.toContain("issued-token");
    expect(JSON.stringify(answer)).not.toContain("refresh-token");
    const stored = await t.run(async (ctx) => await ctx.db.query("connections").withIndex("by_creation_time").take(256));
    expect(stored).toEqual([expect.objectContaining({ refreshLockedUntil: 0 })]);
    expect(github.requests("GET")).toEqual([]);
  });

  test("isn't connected from a code GitHub refuses", async () => {
    const refused = await run("connection:connectShared", {
      owner: "another-owner",
      uses: [{ organization: "other", reach: ["acme"] }],
      requested: EVERY_RESOURCE_TYPE,
      blob: JSON.stringify({ code: "no", codeVerifier: VERIFIER, redirectUri: REDIRECT }),
    });
    expect(refused).toMatchObject({ status: "refused" });
  });

  describe("the account's status", () => {
    const Accounts = Schema.Tuple([Schema.Struct({ status: Schema.Unknown })]);
    const status = async () => Schema.decodeUnknownSync(Accounts)(await ask("connection:forOrganization", { organization: "org" }))[0].status;
    const read = () => run("repositories:archiveLink", { connection, caller: JOB, id: "acme/site", ref: "main" });
    const signInAgain = () =>
      run("connection:connectShared", {
        owner: "owner",
        uses: [{ organization: "org", reach: ["acme"] }],
        blob: BROUGHT,
        requested: EVERY_RESOURCE_TYPE,
      });
    const endsSoon = () =>
      t.run(async (ctx) => {
        for (const one of await ctx.db.query("connections").withIndex("by_creation_time").take(256))
          await ctx.db.patch(one._id, { expiresAt: Date.now() + 1000 });
      });
    const completeSshKey = async () => {
      const sshPublicKey = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAILpL02tMiElRZxoVJGXM0cuw/iZybuLHh2fTo6k5a8Gf jive.sh";
      const keyBody = sshPublicKey.slice(0, sshPublicKey.lastIndexOf(" "));
      github.userKeys = [{ id: 1, key: keyBody }];
      github.userSigningKeys = [{ id: 2, key: keyBody, title: "Jive - org" }];
      expect(await run("connection:completeSetupStep", { connection, organization: "org", step: "sshKey", sshPublicKey })).toEqual({ status: "completed" });
    };
    beforeEach(async () => {
      github.add({ owner: "acme", name: "site" });
      await allow([
        { instance: "acme/site", permission: "read" },
        { instance: "acme/site", permission: "publish", resourceType: "site" },
      ]);
    });

    test("is expired once GitHub answers 401 Bad credentials, until the person signs in again", async () => {
      expect(await status()).toEqual({ _tag: "SetupIncomplete", missing: ["sshKey"] });
      await completeSshKey();
      expect(await status()).toEqual({ _tag: "Connected" });
      github.tokens.clear();
      expect(await read()).toMatchObject({ status: "refused", reason: expect.stringContaining("sign in again") });
      expect(await status()).toEqual({ _tag: "SignInExpired" });
      expect(await signInAgain()).toMatchObject({ status: "connected", connection });
      expect(await status()).toEqual({ _tag: "Connected" });
    });

    test("is expired once GitHub refuses a site call's token", async () => {
      github.tokens.clear();
      expect(await run("sites:get", { connection, caller: JOB, id: "acme/site" })).toMatchObject({ status: "refused" });
      expect(await status()).toEqual({ _tag: "SignInExpired" });
    });

    test("is expired once GitHub answers a renewal bad_refresh_token", async () => {
      await endsSoon();
      github.refreshTokens.clear();
      expect(await read()).toMatchObject({ status: "refused", reason: expect.stringContaining("sign in again") });
      expect(await status()).toEqual({ _tag: "SignInExpired" });
    });

    test.each([
      { name: "a missing permission", answer: () => Response.json({ message: "Resource not accessible by integration" }, { status: 403 }) },
      { name: "a lockout after others' bad attempts", answer: () => Response.json({ message: "Maximum number of login attempts exceeded" }, { status: 403 }) },
      { name: "a rate limit", answer: () => Response.json({ message: "API rate limit exceeded" }, { status: 429, headers: { "retry-after": "3600" } }) },
      { name: "an outage", answer: () => new Response("Unicorn!", { status: 503 }) },
    ])("stays connected after $name", async ({ answer }) => {
      await completeSshKey();
      github.maybeEveryCall = Option.some(answer);
      expect(await read()).not.toMatchObject({ status: "issued" });
      await run("sites:get", { connection, caller: JOB, id: "acme/site" });
      expect(await status()).toEqual({ _tag: "Connected" });
    });

    test("stays connected when a site is refused, and the caller reads why", async () => {
      await completeSshKey();
      github.maybeEveryCall = Option.some(() => Response.json({ html_url: "https://acme.github.io/site/", build_type: "workflow" }));
      const publish = () => run("sites:publish", { connection, caller: JOB, id: "acme/site", archiveUrl: "http://127.0.0.1:1/archive", message: "Deploy" });
      expect(await publish()).toEqual({
        status: "refused",
        reason: `acme/site's GitHub Pages would not serve what this publishes: its Pages source is GitHub Actions, not the branch gh-pages at /. Set it to "Deploy from a branch", gh-pages, / at https://github.com/acme/site/settings/pages`,
      });
      github.maybeEveryCall = Option.some(() => Response.json({ message: "Server Error" }, { status: 500 }));
      expect(await publish()).toEqual({ status: "refused", reason: "GitHub answered repos/acme/site/pages with HTTP 500: Server Error" });
      expect(await status()).toEqual({ _tag: "Connected" });
    });

    test("stays connected when GitHub can't be reached, on a call or a renewal", async () => {
      await completeSshKey();
      github.stop();
      expect(await read()).toMatchObject({ status: "refused" });
      await endsSoon();
      expect(await read()).toMatchObject({ status: "refused" });
      expect(await status()).toEqual({ _tag: "Connected" });
    });
  });

  test("connection.schema describes the git-host and static-site-host providers, including site.setup", async () => {
    expect(await ask("connection:schema", {})).toEqual([
      expect.objectContaining({
        provider: "git-host",
        resourceTypes: [
          expect.objectContaining({ name: "organization", module: "organizations" }),
          expect.objectContaining({ name: "repository", module: "repositories" }),
          expect.objectContaining({ name: "pullRequest", module: "pullRequests" }),
        ],
      }),
      expect.objectContaining({
        provider: "static-site-host",
        resourceTypes: [
          expect.objectContaining({
            name: "site",
            module: "sites",
            setup: {
              requires: "administer",
              resourceArguments: [{ argument: "repository", provider: "git-host", resourceType: "repository", optional: false }],
              args: {
                domain: {
                  optional: true,
                  fieldType: { type: "union", value: [{ type: "string" }, { type: "null" }] },
                },
              },
              returns: expect.objectContaining({ type: "union" }),
            },
          }),
        ],
      }),
    ]);
  });
});

describe("sites.setup", () => {
  const repository = { provider: "git-host", resourceType: "repository", id: "acme/site", system: "github" };
  const setupSite = (args: Readonly<Record<string, unknown>> = {}) => run("sites:setup", { connection, caller: JOB, id: "acme/site", repository, ...args });

  test("refuses callers without a site administer grant before calling GitHub", async () => {
    github.add({ owner: "acme", name: "site" });
    expect(await setupSite()).toMatchObject({ status: "refused", reason: expect.stringContaining('no grant of "administer"') });
    await allow([
      { resourceType: "site", instance: "acme/site", permission: "publish" },
      { resourceType: "repository", instance: "acme/site", permission: "administer" },
    ]);
    expect(await setupSite()).toMatchObject({ status: "refused", reason: expect.stringContaining('no grant of "administer"') });
    await allow([{ resourceType: "site", instance: "acme/site", permission: "administer", immutableId: "1000" }]);
    expect(await setupSite()).toMatchObject({ status: "refused", reason: expect.stringContaining("immutable ID grant") });
    await allow([{ resourceType: "site", instance: "*", permission: "administer" }]);
    expect(await setupSite({ id: "freebies/site", repository: { ...repository, id: "freebies/site" } })).toMatchObject({ status: "refused" });
    expect(github.seen).toEqual([]);
  });

  test("refuses invalid or mismatched linked repository references without calling GitHub", async () => {
    github.add({ owner: "acme", name: "site" });
    await allow([{ resourceType: "site", instance: "acme/site", permission: "administer" }]);
    for (const bad of [
      { ...repository, system: "gitlab" },
      { ...repository, id: "acme/other" },
      { ...repository, id: "not-a-repo" },
      { ...repository, parts: { organization: "other", name: "site" } },
    ]) {
      const answer = await setupSite({ repository: bad });
      expect(answer).toMatchObject({ status: "refused" });
      expect(JSON.stringify(answer)).not.toContain("issued-token");
    }
    expect(github.seen).toEqual([]);
  });

  test("idempotently enables Pages and configures optional custom domain", async () => {
    github.add({ owner: "acme", name: "site" });
    await allow([{ resourceType: "site", instance: "acme/site", permission: "administer" }]);

    const first = await setupSite();
    expect(first).toEqual({
      status: "ready",
      resource: { id: "acme/site", url: "https://acme.github.io/site/", domain: JSON.parse("null"), revision: "2".repeat(40) },
    });
    expect(github.requests("POST")).toEqual([
      "/repos/acme/site/git/trees",
      "/repos/acme/site/git/commits",
      "/repos/acme/site/git/refs",
      "/repos/acme/site/pages",
    ]);

    github.seen = [];
    expect(await setupSite()).toEqual(first);
    expect(github.seen.filter(({ method }) => method !== "GET")).toEqual([]);

    expect(await setupSite({ domain: "docs.acme.test" })).toEqual({
      status: "ready",
      resource: { id: "acme/site", url: "https://acme.github.io/site/", domain: "docs.acme.test", revision: "2".repeat(40) },
    });
    expect(github.requests("PUT")).toEqual(["/repos/acme/site/pages"]);

    // Omitting domain preserves the existing custom domain with zero writes.
    github.seen = [];
    expect(await setupSite()).toEqual({
      status: "ready",
      resource: { id: "acme/site", url: "https://docs.acme.test/", domain: "docs.acme.test", revision: "2".repeat(40) },
    });
    expect(github.seen.filter(({ method }) => method !== "GET")).toEqual([]);

    // Null clears the custom domain; repeating null makes zero writes.
    expect(await setupSite(withoutDomain)).toEqual({
      status: "ready",
      resource: { id: "acme/site", url: "https://docs.acme.test/", domain: JSON.parse("null"), revision: "2".repeat(40) },
    });
    expect(github.requests("PUT")).toEqual(["/repos/acme/site/pages"]);
    github.seen = [];
    expect(await setupSite(withoutDomain)).toEqual({
      status: "ready",
      resource: { id: "acme/site", url: "https://acme.github.io/site/", domain: JSON.parse("null"), revision: "2".repeat(40) },
    });
    expect(github.seen.filter(({ method }) => method !== "GET")).toEqual([]);
  });
});

describe("site publish deploy key issuance", () => {
  const IssuedDeployKey = Schema.decodeUnknownSync(
    Schema.Struct({
      status: Schema.Literal("issued"),
      variables: Schema.Struct({
        GITHUB_PAGES_DEPLOY_KEY: Schema.String,
        GITHUB_PAGES_REPOSITORY: Schema.String,
        GITHUB_PAGES_BRANCH: Schema.String,
      }),
      expiresAt: Schema.Number,
    }),
  );
  const deployJob = (repository = { id: "1000", owner: "acme", name: "site" }) => ({
    repository,
    environment: "Production",
    step: "deploy",
    idToken: JSON.parse("null"),
  });
  const issueSite = (overrides: Readonly<Record<string, unknown>> = {}) =>
    run("connection:issue", {
      connection,
      caller: JOB,
      grant: { resourceType: "site", instance: "acme/site", permission: "publish" },
      job: deployJob(),
      ...overrides,
    });
  const trackedKeys = () => t.run(({ db }) => db.query("deployKeys").withIndex("by_creation_time").take(256));
  const firstTrackedKey = async () => Option.getOrThrow(Arr.head(await trackedKeys()));

  test("issues a single-repo writable OpenSSH Ed25519 deploy key matching the uploaded public key, with no OAuth token leakage", async () => {
    const siteRepo = github.add({ owner: "acme", name: "site" });
    const otherRepo = github.add({ owner: "acme", name: "other" });
    await allow([{ resourceType: "site", instance: "acme/site", permission: "publish" }]);

    const before = Date.now();
    const answer = await issueSite();
    const issuedKey = IssuedDeployKey(answer);
    expect(issuedKey.variables.GITHUB_PAGES_REPOSITORY).toBe("acme/site");
    expect(issuedKey.variables.GITHUB_PAGES_BRANCH).toBe("gh-pages");
    expect(issuedKey.expiresAt).toBeGreaterThanOrEqual(before + DEPLOY_KEY_TTL_MS);
    expect(issuedKey.expiresAt).toBeLessThanOrEqual(Date.now() + DEPLOY_KEY_TTL_MS);

    // Strictly single-repository registration: only acme/site receives a deploy key.
    expect(github.requests("POST")).toEqual(["/repos/acme/site/keys"]);
    expect(siteRepo.deployKeys).toHaveLength(1);
    expect(otherRepo.deployKeys).toEqual([]);
    const registered = Option.getOrThrow(Arr.head(siteRepo.deployKeys));
    expect(registered.read_only).toBe(false);
    expect(registered.title).toBe(`${DEPLOY_KEY_TITLE_PREFIX}${new Date(issuedKey.expiresAt).toISOString()}`);

    // Verify OpenSSH private key parses with real `ssh-keygen -y` and matches uploaded public key byte-for-byte.
    const root = `${import.meta.dir}/../node_modules/.cache/ssh-key-test`;
    const keyPath = `${root}/component-${crypto.randomUUID()}`;
    await mkdir(root, { recursive: true });
    await Bun.write(keyPath, issuedKey.variables.GITHUB_PAGES_DEPLOY_KEY);
    await chmod(keyPath, 0o600);
    try {
      const proc = Bun.spawn(["ssh-keygen", "-y", "-P", "", "-f", keyPath], { stdout: "pipe", stderr: "pipe" });
      const [exitCode, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
      expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
      expect(stdout.trim()).toBe(registered.key.trim());
    } finally {
      await rm(keyPath, { force: true });
    }

    // Stored tracking record holds only non-secret metadata; OAuth token and private key never appear in DB or response.
    const rows = await trackedKeys();
    expect(rows).toHaveLength(1);
    expect(Option.getOrThrow(Arr.head(rows))).toMatchObject({
      connectionId: connection,
      organization: "org",
      repository: "acme/site",
      repositoryImmutableId: "1000",
      ownerImmutableId: "84",
      keyId: 500,
      expiresAt: issuedKey.expiresAt,
    });
    const combined = JSON.stringify([answer, rows]);
    expect(combined).not.toContain("issued-token");
    expect(combined).not.toContain("refresh-token");
    expect(JSON.stringify(rows)).not.toContain("BEGIN OPENSSH PRIVATE KEY");
  });

  test("refuses missing grant, wrong permission, wrong instance, wildcard, and other organization BEFORE calling GitHub", async () => {
    github.add({ owner: "acme", name: "site" });
    github.add({ owner: "acme", name: "other" });

    // No grant at all.
    expect(await issueSite()).toMatchObject({ status: "refused", reason: expect.stringContaining('no grant of "publish"') });

    // Wrong permission on the exact site, and wrong resource type.
    await allow([
      { resourceType: "site", instance: "acme/site", permission: "administer" },
      { resourceType: "repository", instance: "acme/site", permission: "write-source" },
    ]);
    expect(await issueSite()).toMatchObject({ status: "refused", reason: expect.stringContaining('no grant of "publish"') });
    expect(await issueSite({ grant: { resourceType: "site", instance: "acme/site", permission: "administer" } })).toMatchObject({
      status: "refused",
    });

    // Grant on site A cannot issue a key for site B or wildcard.
    await allow([{ resourceType: "site", instance: "acme/site", permission: "publish" }]);
    expect(await issueSite({ grant: { resourceType: "site", instance: "acme/other", permission: "publish" } })).toMatchObject({
      status: "refused",
      reason: expect.stringContaining('no grant of "publish"'),
    });
    expect(await issueSite({ grant: { resourceType: "site", instance: "*", permission: "publish" } })).toMatchObject({
      status: "refused",
    });

    // Another organization's caller holding the same holder name is refused.
    expect(await issueSite({ caller: { ...JOB, organization: "other" } })).toMatchObject({ status: "refused" });

    // Zero GitHub calls across every refused request.
    expect(github.seen).toEqual([]);
  });

  test("enforces pinned immutableId grants before calling GitHub and against live GitHub repository IDs", async () => {
    const repo = github.add({ owner: "acme", name: "site" });
    await allow([{ resourceType: "site", instance: "acme/site", permission: "publish", immutableId: "1000" }]);

    // Mismatched or non-numeric job repository ID is refused BEFORE calling GitHub.
    expect(await issueSite({ job: deployJob({ id: "1001", owner: "acme", name: "site" }) })).toMatchObject({
      status: "refused",
      reason: expect.stringContaining("does not match the pinned site grant"),
    });
    expect(await issueSite({ job: deployJob({ id: "not-a-number", owner: "acme", name: "site" }) })).toMatchObject({
      status: "refused",
      reason: expect.stringContaining("does not match the pinned site grant"),
    });
    expect(github.seen).toEqual([]);

    // Recreated repo with a different GitHub numeric ID is refused BEFORE creating a deploy key.
    repo.id = 1001;
    expect(await issueSite({ job: deployJob({ id: "1000", owner: "acme", name: "site" }) })).toMatchObject({
      status: "refused",
      reason: expect.stringContaining("does not match the pinned site grant"),
    });
    expect(github.requests("POST")).toEqual([]);
    expect(repo.deployKeys).toEqual([]);

    // Matching pin succeeds.
    repo.id = 1000;
    const issuedKey = IssuedDeployKey(await issueSite({ job: deployJob({ id: "1000", owner: "acme", name: "site" }) }));
    expect(issuedKey.variables.GITHUB_PAGES_REPOSITORY).toBe("acme/site");
    expect(repo.deployKeys).toHaveLength(1);
  });

  test("refuses renamed or archived repositories before creating a deploy key", async () => {
    const repo = github.add({ owner: "acme", name: "site" });
    await allow([{ resourceType: "site", instance: "acme/site", permission: "publish" }]);

    repo.archived = true;
    expect(await issueSite()).toMatchObject({ status: "refused", reason: expect.stringContaining("archived") });
    expect(github.requests("POST")).toEqual([]);

    repo.archived = false;
    github.renamed.set("acme/site", "acme/moved");
    expect(await issueSite()).toMatchObject({ status: "refused", reason: expect.stringContaining("not found") });
    expect(github.requests("POST")).toEqual([]);
  });

  test("scheduled revocation deletes the key via maintainStoredResource even after the grant ends, treats 404 as revoked, and retains row on transient error", async () => {
    const repo = github.add({ owner: "acme", name: "site" });
    await allow([{ resourceType: "site", instance: "acme/site", permission: "publish" }]);
    IssuedDeployKey(await issueSite());
    expect(repo.deployKeys).toHaveLength(1);

    // Revoke the caller's grant and expire the key row; scheduled revocation must still clean up via maintainStoredResource.
    await allow([]);
    const tracked = await firstTrackedKey();
    await t.run(({ db }) => db.patch(tracked._id, { expiresAt: Date.now() - 1000 }));

    // Transient 500 keeps the tracking row for retry.
    github.maybeDeployKeyDeleteRefusal = Option.some({ status: 500, message: "Server Error" });
    expect(await run("deployKeys:revoke", { id: String(tracked._id) })).toEqual({ status: "retry" });
    expect(await trackedKeys()).toHaveLength(1);
    expect(repo.deployKeys).toHaveLength(1);

    // Once GitHub recovers, revocation deletes the key and removes the tracking row.
    github.maybeDeployKeyDeleteRefusal = Option.none();
    expect(await run("deployKeys:revoke", { id: String(tracked._id) })).toEqual({ status: "revoked" });
    expect(repo.deployKeys).toEqual([]);
    expect(await trackedKeys()).toEqual([]);

    // Re-issue, delete key directly on GitHub so DELETE returns 404, and verify revocation treats 404 as already revoked.
    await allow([{ resourceType: "site", instance: "acme/site", permission: "publish" }]);
    IssuedDeployKey(await issueSite());
    repo.deployKeys = [];
    const second = await firstTrackedKey();
    await t.run(({ db }) => db.patch(second._id, { expiresAt: Date.now() - 1000 }));
    expect(await run("deployKeys:revoke", { id: String(second._id) })).toEqual({ status: "revoked" });
    expect(await trackedKeys()).toEqual([]);
  });

  test("revocation does not delete a key on a replaced repository with a different immutable ID", async () => {
    const repo = github.add({ owner: "acme", name: "site" });
    await allow([{ resourceType: "site", instance: "acme/site", permission: "publish" }]);
    IssuedDeployKey(await issueSite());
    const tracked = await firstTrackedKey();
    await t.run(({ db }) => db.patch(tracked._id, { expiresAt: Date.now() - 1000 }));

    repo.id = 9999;
    github.seen = [];
    expect(await run("deployKeys:revoke", { id: String(tracked._id) })).toEqual({ status: "revoked" });
    expect(github.requests("DELETE")).toEqual([]);
    expect(await trackedKeys()).toEqual([]);
  });

  test("opportunistically reaps expired deploy keys on subsequent issue calls even if a scheduled job was missed", async () => {
    const repo = github.add({ owner: "acme", name: "site" });
    await allow([{ resourceType: "site", instance: "acme/site", permission: "publish" }]);
    IssuedDeployKey(await issueSite());
    const first = await firstTrackedKey();
    await t.run(({ db }) => db.patch(first._id, { expiresAt: Date.now() - 1000 }));

    // Next issuance reaps key 500 and creates key 501.
    github.seen = [];
    IssuedDeployKey(await issueSite());
    expect(github.requests("DELETE")).toEqual(["/repos/acme/site/keys/500"]);
    expect(repo.deployKeys.map(({ id }) => id)).toEqual([501]);
    const rows = await trackedKeys();
    expect(rows.map(({ keyId }) => keyId)).toEqual([501]);
  });

  test("error messages never leak the connection OAuth token", async () => {
    github.add({ owner: "acme", name: "site" });
    await allow([{ resourceType: "site", instance: "acme/site", permission: "publish" }]);
    github.maybeDeployKeyCreateRefusal = Option.some({ status: 403, message: "Resource not accessible" });
    const refused = await issueSite();
    expect(refused).toMatchObject({ status: "refused" });
    expect(JSON.stringify(refused)).not.toContain("issued-token");
    expect(JSON.stringify(refused)).not.toContain("refresh-token");
  });

  test("sites.publication succeeds for a repository holder with a matching pinned site publish grant", async () => {
    const repo = github.add({ owner: "acme", name: "site" });
    const revision = "d".repeat(40);
    repo.maybePages = Option.some({ build_type: "legacy", source: { branch: "gh-pages", path: "/" }, maybeDomain: Option.none() });
    repo.pagesBuilds.push({ status: "built", commit: revision, maybeError: Option.none() });
    const repoCaller = { holder: "repository:1000", organization: "org" };
    await t.mutation(makeFunctionReference<"mutation">("connection:allow"), {
      connection,
      organization: "org",
      holder: repoCaller.holder,
      grants: [{ resourceType: "site", instance: "acme/site", permission: "publish", immutableId: "1000" }],
    });

    expect(await run("sites:publication", { connection, caller: repoCaller, id: "acme/site", revision })).toEqual({ status: "served" });
    expect(github.requests("GET")).toEqual(["/repos/acme/site", "/repos/acme/site/pages", "/repos/acme/site/pages/builds"]);
  });

  test("sites.publication refuses mismatched live repo ID, renamed redirect, aliased full_name, or non-numeric pin without reading builds", async () => {
    const repo = github.add({ owner: "acme", name: "site" });
    const other = github.add({ owner: "acme", name: "other" });
    const revision = "d".repeat(40);
    repo.maybePages = Option.some({ build_type: "legacy", source: { branch: "gh-pages", path: "/" }, maybeDomain: Option.none() });
    repo.pagesBuilds.push({ status: "built", commit: revision, maybeError: Option.none() });
    const repoCaller = { holder: "repository:1000", organization: "org" };
    const grantPinned = (immutableId: string) =>
      t.mutation(makeFunctionReference<"mutation">("connection:allow"), {
        connection,
        organization: "org",
        holder: repoCaller.holder,
        grants: [{ resourceType: "site", instance: "acme/site", permission: "publish", immutableId }],
      });
    const checkPublication = () => run("sites:publication", { connection, caller: repoCaller, id: "acme/site", revision });

    // Non-numeric pin is refused before any GitHub request.
    await grantPinned("not-a-number");
    github.seen = [];
    expect(await checkPublication()).toMatchObject({ status: "refused", reason: expect.stringContaining("immutable ID grant") });
    expect(github.seen).toEqual([]);

    // Mismatched live repo ID stops at GET /repos/acme/site without reading pages or builds.
    await grantPinned("1000");
    repo.id = 1001;
    github.seen = [];
    expect(await checkPublication()).toMatchObject({ status: "refused", reason: expect.stringContaining("no longer matches the pinned site grant") });
    expect(github.requests("GET")).toEqual(["/repos/acme/site"]);

    // Aliased full_name stops at GET /repos/acme/site without reading pages or builds.
    repo.id = 1000;
    other.id = 1000;
    github.answeredAs.set("acme/site", other);
    github.seen = [];
    expect(await checkPublication()).toMatchObject({ status: "refused", reason: expect.stringContaining("no longer matches the pinned site grant") });
    expect(github.requests("GET")).toEqual(["/repos/acme/site"]);
    github.answeredAs.clear();

    // Renamed/redirected repository stops without following redirects or reading builds.
    github.renamed.set("acme/site", "acme/moved");
    github.seen = [];
    expect(await checkPublication()).toMatchObject({ status: "refused", reason: expect.stringContaining("was not found") });
    expect(github.requests("GET")).toEqual(["/repos/acme/site"]);
  });

  test("sites.publish still refuses non-pages-deploy pinned grants before calling GitHub", async () => {
    github.add({ owner: "acme", name: "site" });
    const repoCaller = { holder: "repository:1000", organization: "org" };
    await t.mutation(makeFunctionReference<"mutation">("connection:allow"), {
      connection,
      organization: "org",
      holder: repoCaller.holder,
      grants: [{ resourceType: "site", instance: "acme/site", permission: "publish", immutableId: "1000" }],
    });
    github.seen = [];
    expect(
      await run("sites:publish", {
        connection,
        caller: repoCaller,
        id: "acme/site",
        archiveUrl: "http://127.0.0.1:1/archive",
        message: "Deploy",
      }),
    ).toMatchObject({ status: "refused", reason: expect.stringContaining("immutable ID grant") });
    expect(github.seen).toEqual([]);
  });
});
