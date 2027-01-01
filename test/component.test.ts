import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { convexTest, type TestConvex } from "convex-test";
import { makeFunctionReference } from "convex/server";
import { Array as Arr, Option, Schema } from "effect";
import { gitHost } from "jive-resource-provider-git-host";
import { staticSiteHost } from "jive-resource-provider-static-site-host";
import { EVERY_RESOURCE_TYPE } from "../src/component/github/credential";
import { NO_NARROWER_CREDENTIAL } from "../src/component/github/system";
import schema from "../src/component/schema";
import {
  CHECK_RUN,
  CODE,
  COMMIT,
  DEVICE_CODE,
  FakeGitHub,
  MERGE_COMMIT,
  PULL_REQUEST as PULL_REQUEST_7,
  REDIRECT,
  SOURCE_COMMIT,
  SOURCE_HEAD,
  USER_CODE,
  VERIFIER,
} from "./fake-github";
import { gitBlobSha } from "./fake-github-pages";
import { withoutDomain } from "./json";

/** The component's own functions on an in-memory Convex: the check in front of GitHub, and GitHub behind it. */

const modules = {
  "/convex/_generated/api.js": async () => ({}),
  "/convex/connection.ts": () => import("../src/component/connection"),
  "/convex/deviceSignIn.ts": () => import("../src/component/deviceSignIn"),
  "/convex/organizations.ts": () => import("../src/component/organizations"),
  "/convex/pullRequests.ts": () => import("../src/component/pullRequests"),
  "/convex/repositories.ts": () => import("../src/component/repositories"),
  "/convex/sites.ts": () => import("../src/component/sites"),
};
const ENVIRONMENT = ["CONNECTION_KEY", "GITHUB_API_URL", "GITHUB_WEB_URL"] as const;
const before = ENVIRONMENT.map((name) => ({ name, maybeValue: Option.fromUndefinedOr(process.env[name]) }));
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
const mutate = (name: string, args: Readonly<Record<string, unknown>>): Promise<unknown> => t.mutation(makeFunctionReference<"mutation">(name), args);
/** Reads what a test needs from an answer, which fails when the answer is another. */
const connected = Schema.decodeUnknownSync(Schema.Struct({ status: Schema.Literal("connected"), connection: Schema.String }));
const started = Schema.decodeUnknownSync(Schema.Struct({ status: Schema.Literal("started"), requestId: Schema.String }));
const issued = Schema.decodeUnknownSync(Schema.Struct({ status: Schema.Literal("issued"), url: Schema.String, expiresAt: Schema.Number }));
const statuses = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ status: Schema.String })));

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

describe("GitHub connections stored before sign-in methods", () => {
  const accounts = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ connection: Schema.String, method: Schema.OptionFromOptionalKey(Schema.String) })));

  test.each([
    { id: "42", maybeMethod: Option.some("individual-account") },
    { id: "app:9001", maybeMethod: Option.some("jive-app") },
    { id: "custom-app:999111:55501", maybeMethod: Option.some("custom-app") },
    { id: "app:unknown", maybeMethod: Option.none() },
  ])("infers the method only for a recognized account ID ($id)", async ({ id, maybeMethod }) => {
    await t.run(async ({ db }) => {
      const row = Option.getOrThrow(Option.fromNullOr(await db.query("connections").withIndex("by_creation_time").unique()));
      expect(row).not.toHaveProperty("method");
      await db.patch(row._id, { account: { id, name: "Person" } });
    });
    expect(accounts(await ask("connection:forOrganization", { organization: "org" }))).toEqual([{ connection, method: maybeMethod }]);
  });
});

describe("GitHub device authorization", () => {
  const start = (organization = "org", requested = EVERY_RESOURCE_TYPE) =>
    run("deviceSignIn:start", { owner: "owner", organization, requested, method: "individual-account" });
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
    expect(await ask(list, { organization: "fresh" })).toEqual([
      expect.objectContaining({ connection: connectionId, method: "individual-account", resources: [SITE] }),
    ]);
    for (const organization of ["other", "account:owner"]) {
      expect(await ask(list, { organization })).toEqual([]);
    }
    await t.run(async ({ db }) => {
      expect(await db.query("connections").withIndex("by_creation_time").take(256)).toEqual([
        expect.objectContaining({ organization: "fresh", reach: ["*"], method: "individual-account" }),
      ]);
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
    Schema.decodeUnknownSync(Asked, { onExcessProperty: "error" })(await ask("connection:request", { method: "individual-account", ...args }));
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

describe("repositories and source operations", () => {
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
  const commitSource = (changes: Record<string, unknown> = {}) =>
    run("repositories:commitSource", { connection, organization: "org", ...sourceArgs, ...changes });

  test("appends the prepared commit when the repository and owner IDs match", async () => {
    github.add({ owner: "acme", name: "site" });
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
    expect(await commitSource()).toEqual({ status: "missing" });
    replacement.id = 1000;
    expect(await commitSource({ ownerImmutableId: "85" })).toEqual({ status: "missing" });
    expect(github.requests("POST")).toEqual([]);
  });

  test("a GraphQL stale-head error returns conflict and an unrelated mutation error stays refused", async () => {
    github.add({ owner: "acme", name: "site" });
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

  test("dispatches lock preparation for this organization's repository and refuses out-of-reach or cross-org calls", async () => {
    github.add({ owner: "acme", name: "site" });
    const dispatch = (overrides: Readonly<Record<string, unknown>> = {}) =>
      run("repositories:dispatchLockPreparation", {
        connection,
        organization: "org",
        id: "acme/site",
        repositoryImmutableId: "1000",
        ownerImmutableId: "84",
        branch: "main",
        expectedHead: SOURCE_HEAD,
        package: "jive-agentic-workflow-skill-refinement",
        version: "0.1.2",
        ...overrides,
      });
    expect(await dispatch({ organization: "other" })).toMatchObject({ status: "refused" });
    expect(await dispatch({ id: "freebies/site" })).toMatchObject({ status: "refused" });
    expect(github.seen).toEqual([]);
    expect(await dispatch()).toEqual({ status: "dispatched", runId: "321" });
  });

  test("invalid additions are refused without sending source to GitHub", async () => {
    github.add({ owner: "acme", name: "site" });
    for (const invalid of [[file, file], [{ ...file, path: "../package.json" }], [{ ...file, contents: "not-base64" }]]) {
      expect(await commitSource({ files: invalid })).toMatchObject({ status: "refused" });
    }
    expect(github.seen).toEqual([]);
  });

  test("deletes files in the same conditional commit, beside additions or alone", async () => {
    github.add({ owner: "acme", name: "site" });
    expect(await commitSource({ deletions: [{ path: "README.md" }] })).toEqual({ status: "committed", commit: SOURCE_COMMIT });
    expect(github.bodies("POST").at(-1)).toMatchObject({
      variables: { input: { expectedHeadOid: SOURCE_HEAD, fileChanges: { additions: files, deletions: [{ path: "README.md" }] } } },
    });
    expect([...github.sourcePaths].sort()).toEqual(["bun.lock", "package.json"]);

    github.sourceHead = SOURCE_HEAD;
    expect(await commitSource({ files: [], deletions: [{ path: "bun.lock" }] })).toEqual({ status: "committed", commit: SOURCE_COMMIT });
    expect([...github.sourcePaths]).toEqual(["package.json"]);
  });

  test("a deletion of a path the branch doesn't have at the expected head is refused, and nothing is committed", async () => {
    github.add({ owner: "acme", name: "site" });
    expect(await commitSource({ deletions: [{ path: "README.md" }, { path: "gone.md" }] })).toMatchObject({ status: "refused" });
    expect(github.sourceHead).toBe(SOURCE_HEAD);
    expect([...github.sourcePaths].sort()).toEqual(["README.md", "bun.lock", "package.json"]);
  });

  test("a deletion against a moved head is a conflict, as an addition is", async () => {
    github.add({ owner: "acme", name: "site" });
    github.changeSourceHeadBeforeWrite = true;
    expect(await commitSource({ files: [], deletions: [{ path: "README.md" }] })).toEqual({ status: "conflict" });
    expect(github.sourcePaths.has("README.md")).toBe(true);
  });

  test("invalid deletions are refused without sending source to GitHub", async () => {
    github.add({ owner: "acme", name: "site" });
    const many = (count: number, prefix: string) => Array.from({ length: count }, (_, index) => ({ path: `${prefix}${index}` }));
    for (const invalid of [
      { deletions: [{ path: "../README.md" }] },
      { deletions: [{ path: ".git/config" }] },
      { deletions: [{ path: "README.md" }, { path: "README.md" }] },
      { deletions: [{ path: "package.json" }] },
      { files: [], deletions: [] },
      { files: [] },
      { files: many(17, "a").map(({ path }) => ({ path, contents: "e30K" })), deletions: many(16, "d") },
    ]) {
      expect(await commitSource(invalid)).toMatchObject({ status: "refused" });
    }
    expect(github.seen).toEqual([]);
    expect(await commitSource({ files: many(16, "a").map(({ path }) => ({ path, contents: "e30K" })), deletions: [{ path: "README.md" }] })).toEqual({
      status: "committed",
      commit: SOURCE_COMMIT,
    });
  });

  test("reads the default branch head within reach and refuses out-of-reach repositories", async () => {
    github.add({ owner: "acme", name: "site" });
    github.add({ owner: "freebies", name: "other" });
    const headOf = (id: string) => run("repositories:defaultBranchHead", { connection, organization: "org", id });
    expect(await headOf("Acme/Site")).toEqual({ status: "found", branch: "main", headCommit: SOURCE_HEAD });
    expect(github.requests("GET")).toEqual(["/repos/acme/site"]);
    expect(github.requests("POST")).toEqual(["/graphql"]);
    github.seen = [];
    expect(await headOf("freebies/other")).toMatchObject({ status: "refused" });
    expect(github.seen).toEqual([]);
  });

  test("the head read is the expected head a commit then appends to", async () => {
    github.add({ owner: "acme", name: "site" });
    const head = await run("repositories:defaultBranchHead", { connection, organization: "org", id: "acme/site" });
    const { branch, headCommit } = Schema.decodeUnknownSync(Schema.Struct({ branch: Schema.String, headCommit: Schema.String }))(head);
    expect(await commitSource({ branch, expectedHead: headCommit })).toEqual({ status: "committed", commit: SOURCE_COMMIT });
    expect(await run("repositories:defaultBranchHead", { connection, organization: "org", id: "acme/site" })).toEqual({
      status: "found",
      branch: "main",
      headCommit: SOURCE_COMMIT,
    });
    expect(await commitSource({ branch, expectedHead: headCommit })).toEqual({ status: "conflict" });
  });

  test("answers missing for a renamed repository's old name on defaultBranchHead", async () => {
    github.add({ owner: "acme", name: "site" });
    github.renamed.set("acme/old", "acme/site");
    expect(await run("repositories:defaultBranchHead", { connection, organization: "org", id: "acme/old" })).toEqual({ status: "missing" });
    expect(github.requests("POST")).toEqual([]);
  });

  test("gets an archive link within reach and refuses out-of-reach repositories", async () => {
    github.add({ owner: "acme", name: "site" });
    github.add({ owner: "freebies", name: "other" });
    const link = (id: string) => run("repositories:archiveLink", { connection, organization: "org", id, ref: "main" });
    expect(await link("Acme/Site")).toMatchObject({ status: "issued" });
    github.seen = [];
    expect(await link("freebies/other")).toMatchObject({ status: "refused" });
    expect(github.seen).toEqual([]);
  });

  test("gets check runs within reach and refuses out-of-reach repositories", async () => {
    github.add({ owner: "acme", name: "site" });
    github.add({ owner: "freebies", name: "other" });
    github.checkRuns.set("acme/site@main", [CHECK_RUN]);
    const runsOf = (id: string) => run("repositories:checkRuns", { connection, organization: "org", id, ref: "main" });
    // Convex answers an object's keys in the order of their names.
    expect(JSON.stringify(await runsOf("Acme/Site"))).toBe(
      '{"runs":[{"conclusion":"success","name":"build","status":"completed","summary":null,"title":null}],"status":"found"}',
    );
    github.seen = [];
    expect(await runsOf("freebies/other")).toMatchObject({ status: "refused" });
    expect(github.seen).toEqual([]);
  });

  test("another organization gets nothing from any function, and GitHub isn't asked", async () => {
    github.add({ owner: "acme", name: "site" });
    for (const [name, args] of [
      ["repositories:create", { spec: { organization: "acme", name: "new", visibility: "public", defaultBranch: "main" } }],
      ["repositories:get", { id: "acme/site" }],
      ["repositories:list", { parent: { organization: "acme" } }],
      ["repositories:update", { id: "acme/site", changes: { name: "x" } }],
      ["repositories:remove", { id: "acme/site" }],
      ["repositories:resolve", { name: "acme/site" }],
      ["repositories:archiveLink", { id: "acme/site", ref: "main" }],
      ["repositories:checkRuns", { id: "acme/site", ref: "main" }],
      ["repositories:defaultBranchHead", { id: "acme/site" }],
      ["organizations:get", { id: "acme" }],
      ["organizations:list", { parent: {} }],
      ["organizations:resolve", { name: "acme" }],
      ["sites:setup", { id: "acme/site", repository: { provider: "git-host", resourceType: "repository", id: "acme/site" } }],
      ["sites:resolve", { name: "acme/site" }],
      ["pullRequests:resolve", { name: "acme/site/1" }],
    ] as const) {
      expect(await run(name, { connection, organization: "other", ...args })).toMatchObject({ status: "refused" });
    }
    expect(github.seen).toEqual([]);
  });

  test("connection:issue refuses personal OAuth connections, cross-org calls, and out-of-reach targets without calling GitHub", async () => {
    const job = { repository: { id: "1", owner: "acme", name: "site" }, environment: "latest", step: "build", idToken: JSON.parse("null") };
    expect(
      await run("connection:issue", {
        connection,
        organization: "org",
        grant: { resourceType: "repository", instance: "acme/site", permission: "read" },
        job,
      }),
    ).toEqual({ status: "refused", reason: NO_NARROWER_CREDENTIAL });
    expect(
      await run("connection:issue", {
        connection,
        organization: "other",
        grant: { resourceType: "repository", instance: "acme/site", permission: "read" },
        job,
      }),
    ).toMatchObject({ status: "refused" });
    expect(
      await run("connection:issue", {
        connection,
        organization: "org",
        grant: { resourceType: "repository", instance: "freebies/site", permission: "read" },
        job,
      }),
    ).toMatchObject({ status: "refused" });
    expect(github.seen).toEqual([]);
  });

  test("acts in no organization outside the connection's reach", async () => {
    github.add({ owner: "freebies", name: "site" });
    expect(await run("repositories:archiveLink", { connection, organization: "org", id: "freebies/site", ref: "main" })).toMatchObject({
      status: "refused",
    });
    expect(
      await run("repositories:create", {
        connection,
        organization: "org",
        spec: { organization: "freebies", name: "new", visibility: "public", defaultBranch: "main" },
      }),
    ).toMatchObject({ status: "refused" });
    expect(github.seen).toEqual([]);
  });

  test("provisions a protected repository", async () => {
    expect(
      await run("repositories:create", {
        connection,
        organization: "org",
        spec: { organization: "acme", name: "new", visibility: "public", defaultBranch: "main" },
      }),
    ).toMatchObject({ status: "ready", resource: { id: "acme/new", protected: true, requireSignedCommits: true } });
  });

  test("allows opting out of signing on creation and requiring signatures later", async () => {
    const spec = { organization: "acme", name: "new", visibility: "public", defaultBranch: "main", requireSignedCommits: false };
    const created = await run("repositories:create", { connection, organization: "org", spec });
    expect(created).toMatchObject({ status: "ready", resource: { protected: true, requireSignedCommits: false } });
    const updated = await run("repositories:update", { connection, organization: "org", id: "acme/new", changes: { requireSignedCommits: true } });
    expect(updated).toMatchObject({ status: "ready", resource: { protected: true, requireSignedCommits: true } });
  });

  test("refuses a combined update before writing any ruleset when GitHub doesn't recognize the signing key", async () => {
    const repository = github.add({ owner: "acme", name: "site" });
    repository.recentCommits = [{ sha: SOURCE_HEAD, commit: { verification: { verified: false, reason: "unknown_key" } } }];
    const changes = { protected: true, requireSignedCommits: true, name: "renamed" };
    const updated = await run("repositories:update", { connection, organization: "org", id: "acme/site", changes });
    expect(updated).toMatchObject({ status: "refused", reason: expect.stringContaining("unknown_key") });
    expect(github.requests("POST")).toEqual([]);
    expect(github.requests("PATCH")).toEqual([]);
  });

  test("returns the repository and owner IDs on repositories:get", async () => {
    github.add({ owner: "acme", name: "site" });
    expect(await run("repositories:get", { connection, organization: "org", id: "acme/site" })).toMatchObject({
      status: "found",
      resource: { immutableId: "1000", ownerImmutableId: "84" },
    });
  });

  test("lists and gets a personal GitHub account's public and private repositories on wildcard reach", async () => {
    t = convexTest(schema, modules);
    github.userLogin = "ozyman42";
    github.userId = 4242;
    github.grantedScope = "repo";
    Object.assign(github.add({ owner: "ozyman42", name: "public-site" }), { ownerId: 4242, visibility: "public" });
    Object.assign(github.add({ owner: "ozyman42", name: "private-infra" }), { ownerId: 4242, visibility: "private" });
    const begun = started(await run("deviceSignIn:start", { owner: "owner", organization: "ozyman42", requested: [REPOSITORY], method: "individual-account" }));
    await t.run(async ({ db }) => {
      const { _id, state } = Option.getOrThrow(Option.fromNullOr(await db.query("deviceSignIns").withIndex("by_creation_time").unique()));
      if (state.status !== "waiting") throw new Error("Expected pending authorization");
      await db.patch(_id, { state: { ...state, pollAt: Date.now() - 1 } });
    });
    github.deviceResult = "approved";
    const polled = await run("deviceSignIn:poll", {
      owner: "owner",
      requestId: begun.requestId,
      uses: [{ organization: "ozyman42", reach: ["*"] }],
    });
    const { connectionId: personal } = Schema.decodeUnknownSync(Schema.Struct({ connectionId: Schema.String }))(polled);
    expect(await run("repositories:list", { connection: personal, organization: "ozyman42", parent: { organization: "ozyman42" } })).toMatchObject({
      status: "listed",
      resources: [
        expect.objectContaining({ id: "ozyman42/public-site", ownerImmutableId: "4242", visibility: "public" }),
        expect.objectContaining({ id: "ozyman42/private-infra", ownerImmutableId: "4242", visibility: "private" }),
      ],
    });
    expect(await run("repositories:get", { connection: personal, organization: "ozyman42", id: "ozyman42/private-infra" })).toMatchObject({
      status: "found",
      resource: { id: "ozyman42/private-infra", ownerImmutableId: "4242", visibility: "private" },
    });
  });
});

describe("pull requests", () => {
  const opening = { organization: "acme", repository: "site", head: "fix-links", base: "main", title: "Fix links", body: "", draft: false };

  test("opens, reads, lists, updates, comments on, and merges pull requests within reach and refuses out-of-reach repositories", async () => {
    const head = "e".repeat(40);
    github.add({ owner: "acme", name: "site" });
    github.add({ owner: "freebies", name: "other" });
    expect(await run("pullRequests:create", { connection, organization: "org", spec: opening })).toMatchObject({
      status: "ready",
      resource: { id: "acme/site/1", state: "open" },
    });
    github.seen = [];
    expect(
      await run("pullRequests:create", { connection, organization: "org", spec: { ...opening, organization: "freebies", repository: "other" } }),
    ).toMatchObject({ status: "refused" });
    expect(github.seen).toEqual([]);

    github.pullRequests.push({
      ...PULL_REQUEST_7,
      number: 7,
      maybeAuthor: Option.some("renovate[bot]"),
      labels: ["dependencies"],
      files: [
        {
          filename: "package.json",
          status: "modified",
          additions: 1,
          deletions: 1,
          changes: 2,
          maybePatch: Option.some("@@ -1 +1 @@"),
          maybePreviousFilename: Option.none(),
        },
      ],
    });
    expect(await run("pullRequests:get", { connection, organization: "org", id: "Acme/Site/7" })).toMatchObject({
      status: "found",
      resource: { id: "acme/site/7" },
    });
    expect(await run("pullRequests:files", { connection, organization: "org", id: "acme/site/7" })).toMatchObject({
      status: "found",
      headCommit: head,
      files: [{ path: "package.json", status: "modified" }],
    });
    expect(await run("pullRequests:comment", { connection, organization: "org", id: "acme/site/7", body: "Escalating to Alex" })).toEqual({
      status: "commented",
      commentId: "7001",
      url: "https://github.com/acme/site/pull/7#issuecomment-7001",
    });
    expect(await run("pullRequests:merge", { connection, organization: "org", id: "acme/site/7", expectedHeadCommit: "a".repeat(40) })).toMatchObject({
      status: "conflict",
    });
    expect(await run("pullRequests:merge", { connection, organization: "org", id: "acme/site/7", expectedHeadCommit: head, method: "squash" })).toEqual({
      status: "merged",
      commit: MERGE_COMMIT,
    });
    expect(await run("pullRequests:update", { connection, organization: "org", id: "acme/site/1", changes: { state: "closed" } })).toMatchObject({
      status: "ready",
      resource: { state: "closed" },
    });
    expect(
      await run("pullRequests:list", { connection, organization: "org", parent: { organization: "acme", repository: "site", head: "fix-links" } }),
    ).toEqual({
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
    github.seen = [];
    expect(await run("pullRequests:create", { connection: answer.connection, organization: "org", spec: opening })).toMatchObject({
      status: "refused",
      reason: expect.stringContaining("isn't enabled on this connection"),
    });
    expect(github.seen).toEqual([]);
  });
});

describe("resolve, opaque immutable IDs, and clearGrants", () => {
  test("resolve maps canonical names to immutable IDs across all 4 resource types, returning not_found when absent and refused when out of reach", async () => {
    github.add({ owner: "acme", name: "site" });
    github.add({ owner: "freebies", name: "secret" });
    github.renamed.set("acme/old", "acme/site");
    github.pullRequests.push({ ...PULL_REQUEST_7, number: 7 });

    // Resolved
    expect(await run("organizations:resolve", { connection, organization: "org", name: "Acme" })).toEqual({ status: "resolved", immutableId: "84" });
    expect(await run("repositories:resolve", { connection, organization: "org", name: "Acme/Site" })).toEqual({ status: "resolved", immutableId: "1000" });
    expect(await run("sites:resolve", { connection, organization: "org", name: "Acme/Site" })).toEqual({ status: "resolved", immutableId: "1000" });
    expect(await run("pullRequests:resolve", { connection, organization: "org", name: "Acme/Site/7" })).toEqual({
      status: "resolved",
      immutableId: "1000/7",
    });

    // Not found (missing or renamed)
    expect(await run("repositories:resolve", { connection, organization: "org", name: "acme/missing" })).toEqual({ status: "not_found" });
    expect(await run("repositories:resolve", { connection, organization: "org", name: "acme/old" })).toEqual({ status: "not_found" });
    expect(await run("sites:resolve", { connection, organization: "org", name: "acme/missing" })).toEqual({ status: "not_found" });
    expect(await run("pullRequests:resolve", { connection, organization: "org", name: "acme/site/99" })).toEqual({ status: "not_found" });

    // Out-of-reach -> refused before calling GitHub
    github.seen = [];
    for (const [fn, name] of [
      ["organizations:resolve", "freebies"],
      ["repositories:resolve", "freebies/secret"],
      ["sites:resolve", "freebies/secret"],
      ["pullRequests:resolve", "freebies/secret/1"],
    ] as const) {
      expect(await run(fn, { connection, organization: "org", name })).toEqual({
        status: "refused",
        reason: 'the connection doesn\'t reach "freebies"',
      });
    }
    expect(github.seen).toEqual([]);
  });

  test("opaque immutable IDs work on reads, writes, and custom operations across all 4 resource types, and out-of-reach opaque IDs are refused", async () => {
    const acmeRepo = github.add({ owner: "acme", name: "site" });
    const freebiesRepo = github.add({ owner: "freebies", name: "secret" });
    const pages = {
      build_type: "legacy" as const,
      source: { branch: "gh-pages", path: "/" },
      maybeDomain: Option.none<string>(),
      maybeHttpsEnforced: Option.some(true),
      maybeHttpsCertificateState: Option.none<string>(),
    };
    acmeRepo.maybePages = Option.some(pages);
    freebiesRepo.maybePages = Option.some(pages);
    github.checkRuns.set(`acme/site@${SOURCE_HEAD}`, [CHECK_RUN]);
    github.pullRequests.push({
      ...PULL_REQUEST_7,
      number: 7,
      files: [
        {
          filename: "a.ts",
          status: "modified",
          additions: 1,
          deletions: 0,
          changes: 1,
          maybePatch: Option.some("@@ -1 +1 @@"),
          maybePreviousFilename: Option.none(),
        },
      ],
    });
    github.pullRequests.push({ ...PULL_REQUEST_7, owner: "freebies", name: "secret", number: 1 });

    // Repositories by numeric ID "1000"
    expect(await run("repositories:get", { connection, organization: "org", id: "1000" })).toMatchObject({ status: "found", resource: { id: "acme/site" } });
    expect(await run("repositories:update", { connection, organization: "org", id: "1000", changes: { protected: true } })).toMatchObject({
      status: "ready",
      resource: { id: "acme/site", protected: true },
    });
    expect(await run("repositories:remove", { connection, organization: "org", id: "1000" })).toMatchObject({ status: "personNeeded" });
    expect(await run("repositories:archiveLink", { connection, organization: "org", id: "1000", ref: "main" })).toMatchObject({ status: "issued" });
    expect(await run("repositories:checkRuns", { connection, organization: "org", id: "1000", ref: SOURCE_HEAD })).toMatchObject({
      status: "found",
      runs: [{ name: "build" }],
    });
    expect(await run("repositories:defaultBranchHead", { connection, organization: "org", id: "1000" })).toEqual({
      status: "found",
      branch: "main",
      headCommit: SOURCE_HEAD,
    });
    expect(
      await run("repositories:sourceWriteAccess", {
        connection,
        organization: "org",
        id: "1000",
        repositoryImmutableId: "1000",
        ownerImmutableId: "84",
      }),
    ).toEqual({ writable: true });
    expect(
      await run("repositories:dispatchLockPreparation", {
        connection,
        organization: "org",
        id: "1000",
        repositoryImmutableId: "1000",
        ownerImmutableId: "84",
        branch: "main",
        expectedHead: SOURCE_HEAD,
        package: "jive-agentic-workflow-skill-refinement",
        version: "0.1.2",
      }),
    ).toEqual({ status: "dispatched", runId: "321" });
    expect(
      await run("repositories:commitSource", {
        connection,
        organization: "org",
        id: "1000",
        repositoryImmutableId: "1000",
        ownerImmutableId: "84",
        branch: "main",
        expectedHead: SOURCE_HEAD,
        title: "Commit by opaque ID",
        files: [{ path: "package.json", contents: "e30K" }],
      }),
    ).toEqual({ status: "committed", commit: SOURCE_COMMIT });

    // Sites by numeric ID "1000"
    const linked = { provider: "git-host", resourceType: "repository", id: "1000", system: "github" };
    expect(await run("sites:get", { connection, organization: "org", id: "1000" })).toMatchObject({ status: "found", resource: { id: "acme/site" } });
    expect(await run("sites:setup", { connection, organization: "org", id: "1000", repository: linked })).toMatchObject({
      status: "ready",
      resource: { id: "acme/site" },
    });
    expect(await run("sites:update", { connection, organization: "org", id: "1000", changes: { domain: "docs.acme.test" } })).toMatchObject({
      status: "ready",
      resource: { id: "acme/site", domain: "docs.acme.test" },
    });
    expect(await run("sites:remove", { connection, organization: "org", id: "1000" })).toEqual({ status: "removed" });

    // Pull requests by opaque "<repoNumericId>/<number>" ("1000/7")
    const head = "e".repeat(40);
    expect(await run("pullRequests:get", { connection, organization: "org", id: "1000/7" })).toMatchObject({
      status: "found",
      resource: { id: "acme/site/7" },
    });
    expect(await run("pullRequests:files", { connection, organization: "org", id: "1000/7" })).toMatchObject({
      status: "found",
      headCommit: head,
    });
    expect(await run("pullRequests:comment", { connection, organization: "org", id: "1000/7", body: "Comment by opaque ID" })).toMatchObject({
      status: "commented",
    });
    expect(await run("pullRequests:update", { connection, organization: "org", id: "1000/7", changes: { title: "Opaque title" } })).toMatchObject({
      status: "ready",
      resource: { title: "Opaque title" },
    });
    expect(await run("pullRequests:remove", { connection, organization: "org", id: "1000/7" })).toMatchObject({ status: "refused" });
    expect(await run("pullRequests:merge", { connection, organization: "org", id: "1000/7", expectedHeadCommit: head })).toEqual({
      status: "merged",
      commit: MERGE_COMMIT,
    });

    // Organizations by numeric ID "84" on a wildcard-reach connection
    const wildcard = connected(
      await run("connection:connect", { organization: "wildcard-org", reach: ["*"], blob: BROUGHT, requested: EVERY_RESOURCE_TYPE }),
    ).connection;
    expect(await run("organizations:get", { connection: wildcard, organization: "wildcard-org", id: "84" })).toEqual({
      status: "found",
      resource: { id: "acme", name: "acme", url: "https://github.com/acme" },
    });
    expect(await run("organizations:update", { connection: wildcard, organization: "wildcard-org", id: "84", changes: {} })).toMatchObject({
      status: "ready",
      resource: { id: "acme" },
    });
    expect(await run("organizations:remove", { connection: wildcard, organization: "wildcard-org", id: "84" })).toMatchObject({ status: "personNeeded" });

    // Out-of-reach opaque IDs ("1001" and "1001/1" owned by "freebies") are refused for "org" (reach: ["acme"]) with zero writes!
    github.seen = [];
    for (const [fn, args] of [
      ["repositories:get", { id: "1001" }],
      ["repositories:update", { id: "1001", changes: { name: "x" } }],
      ["repositories:remove", { id: "1001" }],
      ["repositories:archiveLink", { id: "1001", ref: "main" }],
      ["repositories:checkRuns", { id: "1001", ref: SOURCE_HEAD }],
      ["repositories:defaultBranchHead", { id: "1001" }],
      ["repositories:sourceWriteAccess", { id: "1001", repositoryImmutableId: "1001", ownerImmutableId: "85" }],
      [
        "repositories:dispatchLockPreparation",
        {
          id: "1001",
          repositoryImmutableId: "1001",
          ownerImmutableId: "85",
          branch: "main",
          expectedHead: SOURCE_HEAD,
          package: "jive-agentic-workflow-skill-refinement",
          version: "0.1.2",
        },
      ],
      [
        "repositories:commitSource",
        {
          id: "1001",
          repositoryImmutableId: "1001",
          ownerImmutableId: "85",
          branch: "main",
          expectedHead: SOURCE_HEAD,
          title: "Out of reach",
          files: [{ path: "a.txt", contents: "e30K" }],
        },
      ],
      ["sites:get", { id: "1001" }],
      ["sites:update", { id: "1001", changes: { domain: "evil.test" } }],
      ["sites:remove", { id: "1001" }],
      ["sites:setup", { id: "1001", repository: { provider: "git-host", resourceType: "repository", id: "1001", system: "github" } }],
      ["sites:publishedFiles", { id: "1001" }],
      ["sites:stageFiles", { id: "1001", files: [{ path: "index.html", contentBase64: "eA==" }] }],
      ["sites:publish", { id: "1001", files: [{ path: "index.html", sha: "a".repeat(40) }], message: "Deploy" }],
      ["sites:publication", { id: "1001", revision: SOURCE_HEAD }],
      ["pullRequests:get", { id: "1001/1" }],
      ["pullRequests:update", { id: "1001/1", changes: { title: "x" } }],
      ["pullRequests:remove", { id: "1001/1" }],
      ["pullRequests:files", { id: "1001/1" }],
      ["pullRequests:comment", { id: "1001/1", body: "x" }],
      ["pullRequests:merge", { id: "1001/1", expectedHeadCommit: head }],
    ] as const) {
      expect(await run(fn, { connection, organization: "org", ...args })).toEqual({
        status: "refused",
        reason: 'the connection doesn\'t reach "freebies"',
      });
    }
    expect(github.seen.filter(({ method }) => method !== "GET")).toEqual([]);
  });

  const pinnedLink = (ref = SOURCE_HEAD, pin = { repositoryImmutableId: "1000", ownerImmutableId: "84" }) =>
    run("repositories:archiveLink", { connection, organization: "org", id: "acme/site", ref, pin });

  test("issues only a five-minute private archive for the verified pin and commit", async () => {
    github.add({ owner: "acme", name: "site" }).visibility = "private";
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
    expect(await pinnedLink()).toEqual({ status: "missing" });
    expect(await pinnedLink(SOURCE_HEAD, { repositoryImmutableId: String(target.id), ownerImmutableId: "85" })).toEqual({ status: "missing" });
    expect(github.requests("GET")).toEqual(["/repositories/1000", "/repositories/1001"]);
  });

  test("a branch, absent commit or redirect for a different commit never issues a pinned archive", async () => {
    github.add({ owner: "acme", name: "site" }).visibility = "private";
    expect(await pinnedLink("main")).toMatchObject({ status: "refused" });
    expect(github.seen).toEqual([]);
    expect(await pinnedLink(SOURCE_COMMIT)).toEqual({ status: "missing" });
    expect(github.requests("GET")).toEqual(["/repositories/1000", `/repositories/1000/commits/${SOURCE_COMMIT}`]);
    github.archiveLocation = () => `https://codeload.github.com/acme/site/legacy.tar.gz/${SOURCE_COMMIT}?token=ARCHIVE`;
    expect(await pinnedLink()).toEqual({ status: "missing" });
  });

  test("a pinned private archive needs a download token and never returns the connector bearer", async () => {
    github.add({ owner: "acme", name: "site" }).visibility = "private";
    const url = `https://codeload.github.com/acme/site/legacy.tar.gz/${SOURCE_HEAD}`;
    github.archiveLocation = () => url;
    expect(await pinnedLink()).toEqual({ status: "missing" });
    github.archiveLocation = () => `${url}?token=issued%2Dtoken%2D1`;
    const answer = await pinnedLink();
    expect(answer).toMatchObject({ status: "refused" });
    expect(JSON.stringify(answer)).not.toContain("issued-token");
  });

  test("connection:clearGrants drains legacy rows from the deprecated grants table in bounded batches", async () => {
    expect(await mutate("connection:clearGrants", {})).toEqual({ deleted: 0, done: true });
    await t.run(async ({ db }) => {
      const stored = Option.getOrThrow(Option.fromNullOr(await db.query("connections").withIndex("by_creation_time").unique()));
      for (let index = 0; index < 5; index += 1) {
        await db.insert("grants", {
          connection: stored._id,
          organization: "org",
          holder: `job:${index}`,
          resourceType: "repository",
          instance: "acme/site",
          permission: "read",
          names: "resource",
        });
      }
    });
    expect(await mutate("connection:clearGrants", { limit: 2 })).toEqual({ deleted: 2, done: false });
    expect(await mutate("connection:clearGrants", { limit: 2 })).toEqual({ deleted: 2, done: false });
    expect(await mutate("connection:clearGrants", { limit: 2 })).toEqual({ deleted: 1, done: true });
    expect(await mutate("connection:clearGrants", {})).toEqual({ deleted: 0, done: true });
  });
});

test("another organization gets nothing, and GitHub isn't asked", async () => {
  github.add({ owner: "acme", name: "site" });
  expect(await run("repositories:get", { connection, organization: "other", id: "acme/site" })).toMatchObject({ status: "refused" });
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
    await t.run(async (ctx) => {
      for (const one of await ctx.db.query("connections").withIndex("by_creation_time").take(256))
        await ctx.db.patch(one._id, { expiresAt: Date.now() + 1000 });
    });
    const answers = await Promise.all(
      ["main", "v1", "v2"].map((ref) => run("repositories:archiveLink", { connection, organization: "org", id: "acme/site", ref })),
    );
    expect(statuses(answers).map(({ status }) => status)).toEqual(["issued", "issued", "issued"]);
    expect(github.requests("POST")).toEqual(["/login/oauth/access_token"]);
  });

  test("one organization can disconnect without ending the other organization's sign-in", async () => {
    github.add({ owner: "freebies", name: "site" });
    expect(await run("connection:disconnect", { connection, organization: "org" })).toMatchObject({ status: "disconnected" });
    expect(github.requests("DELETE")).toEqual([]);
    expect(await run("repositories:archiveLink", { connection, organization: "org2", id: "freebies/site", ref: "main" })).toMatchObject({
      status: "issued",
    });
    expect(await run("connection:disconnect", { connection, organization: "org2" })).toMatchObject({ status: "disconnected" });
    expect(await run("repositories:archiveLink", { connection, organization: "org2", id: "freebies/site", ref: "main" })).toMatchObject({
      status: "refused",
    });
  });

  test("a refused renewal releases its lock through the component's exported mutation", async () => {
    github.add({ owner: "acme", name: "site" });
    await t.run(async (ctx) => {
      for (const one of await ctx.db.query("connections").withIndex("by_creation_time").take(256))
        await ctx.db.patch(one._id, { expiresAt: Date.now() + 1000 });
    });
    github.grantedScope = "repo,read:org,delete_repo";
    const answer = await run("repositories:archiveLink", { connection, organization: "org", id: "acme/site", ref: "main" });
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
    const read = () => run("repositories:archiveLink", { connection, organization: "org", id: "acme/site", ref: "main" });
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
    beforeEach(() => {
      github.add({ owner: "acme", name: "site" });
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
      expect(await run("sites:get", { connection, organization: "org", id: "acme/site" })).toMatchObject({ status: "refused" });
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
      await run("sites:get", { connection, organization: "org", id: "acme/site" });
      expect(await status()).toEqual({ _tag: "Connected" });
    });

    test("stays connected when a site is refused, and the caller reads why", async () => {
      await completeSshKey();
      github.maybeEveryCall = Option.some(() => Response.json({ html_url: "https://acme.github.io/site/", build_type: "workflow" }));
      const files = [
        { path: "index.html", sha: "a".repeat(40) },
        { path: ".nojekyll", sha: "b".repeat(40) },
      ];
      const publish = () => run("sites:publish", { connection, organization: "org", id: "acme/site", files, message: "Deploy" });
      expect(await publish()).toEqual({
        status: "refused",
        reason: `acme/site's GitHub Pages would not serve what this publishes: its Pages source is GitHub Actions, not the branch gh-pages at /. Correcting the Pages source requires running sites.setup with "administer" permission on static-site-host.site "acme/site" (or set it to "Deploy from a branch", gh-pages, / at https://github.com/acme/site/settings/pages)`,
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

  test("connection.schema describes the git-host and static-site-host providers, including permissionCapabilities and site.setup", async () => {
    expect(await ask("connection:schema", {})).toEqual([
      expect.objectContaining({
        provider: "git-host",
        resourceTypes: [
          expect.objectContaining({
            name: "organization",
            module: "organizations",
            permissionCapabilities: gitHost.resourceTypes.organization.permissionCapabilities,
          }),
          expect.objectContaining({
            name: "repository",
            module: "repositories",
            permissionCapabilities: gitHost.resourceTypes.repository.permissionCapabilities,
          }),
          expect.objectContaining({
            name: "pullRequest",
            module: "pullRequests",
            permissionCapabilities: gitHost.resourceTypes.pullRequest.permissionCapabilities,
          }),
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

  test("connection.setupSteps exposes the method-scoped OrganizationSshKey setup step descriptor", async () => {
    expect(await ask("connection:setupSteps", {})).toEqual([
      {
        _tag: "OrganizationSshKey",
        step: "sshKey",
        host: "github.com",
        canAutomate: true,
        methods: ["individual-account"],
      },
    ]);
  });
});

describe("sites.setup", () => {
  const repository = { provider: "git-host", resourceType: "repository", id: "acme/site", system: "github" };
  const setupSite = (args: Readonly<Record<string, unknown>> = {}) =>
    run("sites:setup", { connection, organization: "org", id: "acme/site", repository, ...args });

  test("refuses out-of-reach sites and cross-organization calls before calling GitHub", async () => {
    github.add({ owner: "acme", name: "site" });
    expect(await setupSite({ organization: "other" })).toMatchObject({ status: "refused" });
    expect(await setupSite({ id: "freebies/site", repository: { ...repository, id: "freebies/site" } })).toMatchObject({ status: "refused" });
    expect(github.seen).toEqual([]);
  });

  test("refuses invalid or mismatched linked repository references without calling GitHub", async () => {
    github.add({ owner: "acme", name: "site" });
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

describe("publishing a site", () => {
  const bytesOf = (text: string) => new TextEncoder().encode(text);
  const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff]);
  const contents = [
    { path: "index.html", bytes: bytesOf("<h1>site</h1>") },
    { path: ".nojekyll", bytes: new Uint8Array(0) },
    { path: "logo.png", bytes: PNG },
  ];
  const staged = contents.map(({ path, bytes }) => ({ path, contentBase64: Buffer.from(bytes).toString("base64") }));
  const manifest = contents.map(({ path, bytes }) => ({ path, sha: gitBlobSha(bytes) }));
  const served = () => {
    const repository = github.add({ owner: "acme", name: "site" });
    repository.maybePages = Option.some({
      build_type: "legacy",
      source: { branch: "gh-pages", path: "/" },
      maybeDomain: Option.none(),
      maybeHttpsEnforced: Option.some(true),
      maybeHttpsCertificateState: Option.none(),
    });
    return repository;
  };
  const call = (name: string, id = "acme/site", args: Readonly<Record<string, unknown>> = {}, organization = "org") =>
    run(`sites:${name}`, { connection, organization, id, ...args });
  const publishing = [
    { name: "publishedFiles", args: {} },
    { name: "stageFiles", args: { files: staged } },
    { name: "publish", args: { files: manifest, message: "Deploy acme/site@abc", expectedHeadSha: JSON.parse("null") } },
  ];

  test("reads, stages and publishes by opaque numeric repository ID, verifying GitHub's IDs before every request", async () => {
    const repository = served();
    expect(await call("publishedFiles", "1000")).toEqual({ status: "found", headSha: JSON.parse("null"), files: [] });
    expect(await call("stageFiles", "1000", { files: staged })).toEqual({ status: "staged", files: manifest });
    github.seen = [];
    expect(await call("publish", "1000", { files: manifest, message: "Deploy acme/site@abc", expectedHeadSha: JSON.parse("null") })).toEqual({
      status: "published",
      revision: COMMIT,
    });
    expect(repository.maybeGhPagesHead).toEqual(Option.some(COMMIT));
    const paths = github.seen.map(({ path }) => path);
    expect(Arr.head(paths)).toEqual(Option.some("/repositories/1000"));
    // Every request after the initial lookup re-verifies GitHub's repository and owner IDs before touching the repo by name.
    const rest = paths.slice(1);
    expect(rest.length).toBeGreaterThan(0);
    rest.forEach((path, index) => expect(path).toEqual(index % 2 === 0 ? "/repositories/1000" : expect.stringMatching(/^\/repos\/acme\/site\//)));
    expect(await call("publishedFiles", "1000")).toEqual({ status: "found", headSha: COMMIT, files: manifest });
    expect(await call("publication", "1000", { revision: COMMIT })).toEqual({ status: "building" });
  });

  test("publishes by canonical owner/repo name without extra repository lookups", async () => {
    served();
    expect(await call("stageFiles", "acme/site", { files: staged })).toEqual({ status: "staged", files: manifest });
    expect(await call("publish", "acme/site", { files: manifest, message: "Deploy" })).toEqual({ status: "published", revision: COMMIT });
  });

  test("another organization or an out-of-reach site is refused before writing", async () => {
    served();
    github.add({ owner: "freebies", name: "other" });
    for (const { name, args } of publishing) {
      expect(await call(name, "freebies/other", args)).toMatchObject({
        status: "refused",
        reason: 'the connection doesn\'t reach "freebies"',
      });
      expect(await call(name, "acme/site", args, "org2")).toMatchObject({ status: "refused" });
    }
    expect(github.seen).toEqual([]);
  });

  test("a fresh first deploy auto-provisions missing Pages without altering custom domains", async () => {
    const repository = github.add({ owner: "acme", name: "site" });
    const emptyNojekyll = { path: ".nojekyll", sha: gitBlobSha(new Uint8Array(0)) };
    expect(await call("publishedFiles", "1000")).toEqual({ status: "found", headSha: COMMIT, files: [emptyNojekyll] });
    expect(repository.maybePages).toEqual(
      Option.some({
        build_type: "legacy",
        source: { branch: "gh-pages", path: "/" },
        maybeDomain: Option.none(),
        maybeHttpsEnforced: Option.some(true),
        maybeHttpsCertificateState: Option.none(),
      }),
    );
    expect(github.requests("POST").filter((path) => path === "/repos/acme/site/pages")).toHaveLength(1);
    expect(github.requests("PUT")).toEqual([]);

    expect(await call("stageFiles", "1000", { files: staged })).toEqual({ status: "staged", files: manifest });
    expect(await call("publish", "1000", { files: manifest, message: "Initial deploy", expectedHeadSha: COMMIT })).toEqual({
      status: "published",
      revision: COMMIT,
    });
    expect(github.requests("POST").filter((path) => path === "/repos/acme/site/pages")).toHaveLength(1);
    expect(github.requests("PUT")).toEqual([]);
    expect(await call("publishedFiles", "1000")).toEqual({ status: "found", headSha: COMMIT, files: manifest });
  });

  test("publish takes no archive address, as versions before 0.11.0 did", async () => {
    served();
    await expect(call("publish", "acme/site", { archiveUrl: "http://127.0.0.1:1/archive", message: "Deploy" })).rejects.toThrow();
    expect(github.seen).toEqual([]);
  });

  test("a deploy job gets no credential for its site, and no deploy key is made", async () => {
    served();
    expect(
      await run("connection:issue", {
        connection,
        organization: "org",
        grant: { resourceType: "site", instance: "acme/site", permission: "publish" },
        job: { repository: { id: "1000", owner: "acme", name: "site" }, environment: "Production", step: "deploy", idToken: JSON.parse("null") },
      }),
    ).toEqual({ status: "refused", reason: NO_NARROWER_CREDENTIAL });
    expect(github.seen).toEqual([]);
  });

  test("refuses publishing against a wrong Pages source or ready-but-unenforced HTTPS until sites.setup fixes it", async () => {
    const repository = github.add({ owner: "acme", name: "site" });
    repository.maybePages = Option.some({
      build_type: "workflow",
      source: { branch: "main", path: "/" },
      maybeDomain: Option.some("docs.acme.test"),
      maybeHttpsEnforced: Option.some(false),
      maybeHttpsCertificateState: Option.some("approved"),
    });
    const cnameBytes = bytesOf("docs.acme.test\n");
    const domainStaged = [...staged, { path: "CNAME", contentBase64: Buffer.from(cnameBytes).toString("base64") }];
    const domainManifest = [...manifest, { path: "CNAME", sha: gitBlobSha(cnameBytes) }];

    for (const { name, args } of [
      { name: "publishedFiles", args: {} },
      { name: "stageFiles", args: { files: domainStaged } },
      { name: "publish", args: { files: domainManifest, message: "Deploy" } },
    ]) {
      expect(await call(name, "1000", args)).toEqual({
        status: "refused",
        reason: expect.stringContaining('running sites.setup with "administer" permission on static-site-host.site "acme/site"'),
      });
    }
    expect(github.seen.filter(({ method }) => method !== "GET")).toEqual([]);

    // sites.setup corrects source and turns on Enforce HTTPS while preserving cname.
    const linked = { provider: "git-host", resourceType: "repository", id: "1000", system: "github" };
    github.seen = [];
    expect(await run("sites:setup", { connection, organization: "org", id: "1000", repository: linked })).toMatchObject({ status: "ready" });
    expect(github.requests("PUT")).toEqual(["/repos/acme/site/pages"]);
    expect(github.bodies("PUT")).toEqual([{ cname: "docs.acme.test", build_type: "legacy", source: { branch: "gh-pages", path: "/" }, https_enforced: true }]);

    // Subsequent stage + publish succeed with zero PUT /pages calls.
    github.seen = [];
    expect(await call("stageFiles", "1000", { files: domainStaged })).toEqual({ status: "staged", files: domainManifest });
    expect(await call("publish", "1000", { files: domainManifest, message: "Deploy", expectedHeadSha: COMMIT })).toEqual({
      status: "published",
      revision: COMMIT,
    });
    expect(github.requests("PUT")).toEqual([]);
  });

  test("waits to turn on Enforce HTTPS until a custom domain certificate is approved, then sites.setup enables it", async () => {
    const repository = github.add({ owner: "acme", name: "site" });
    repository.maybePages = Option.some({
      build_type: "legacy",
      source: { branch: "gh-pages", path: "/" },
      maybeDomain: Option.some("docs.acme.test"),
      maybeHttpsEnforced: Option.some(false),
      maybeHttpsCertificateState: Option.some("authorization_pending"),
    });
    const cnameBytes = bytesOf("docs.acme.test\n");
    const domainStaged = [...staged, { path: "CNAME", contentBase64: Buffer.from(cnameBytes).toString("base64") }];
    const domainManifest = [...manifest, { path: "CNAME", sha: gitBlobSha(cnameBytes) }];

    // Certificate not yet approved: deploy succeeds with zero PUT /pages writes.
    expect(await call("publishedFiles", "1000")).toEqual({ status: "found", headSha: JSON.parse("null"), files: [] });
    expect(await call("stageFiles", "1000", { files: domainStaged })).toEqual({ status: "staged", files: domainManifest });
    expect(await call("publish", "1000", { files: domainManifest, message: "Deploy", expectedHeadSha: JSON.parse("null") })).toEqual({
      status: "published",
      revision: COMMIT,
    });
    expect(github.requests("PUT")).toEqual([]);

    // Once GitHub approves the certificate, publish refuses naming sites.setup with zero PUTs.
    repository.maybePages = Option.some({
      build_type: "legacy",
      source: { branch: "gh-pages", path: "/" },
      maybeDomain: Option.some("docs.acme.test"),
      maybeHttpsEnforced: Option.some(false),
      maybeHttpsCertificateState: Option.some("approved"),
    });
    github.seen = [];
    expect(await call("publish", "1000", { files: domainManifest, message: "Deploy", expectedHeadSha: COMMIT })).toEqual({
      status: "refused",
      reason: expect.stringContaining('Turning on Enforce HTTPS requires running sites.setup with "administer" permission'),
    });
    expect(github.requests("PUT")).toEqual([]);

    // sites.setup turns on Enforce HTTPS while preserving cname, and subsequent publish succeeds.
    const linked = { provider: "git-host", resourceType: "repository", id: "acme/site", system: "github" };
    github.seen = [];
    expect(await run("sites:setup", { connection, organization: "org", id: "acme/site", repository: linked })).toMatchObject({ status: "ready" });
    expect(github.bodies("PUT")).toEqual([{ cname: "docs.acme.test", https_enforced: true }]);
    expect(repository.maybePages).toEqual(
      Option.some({
        build_type: "legacy",
        source: { branch: "gh-pages", path: "/" },
        maybeDomain: Option.some("docs.acme.test"),
        maybeHttpsEnforced: Option.some(true),
        maybeHttpsCertificateState: Option.some("approved"),
      }),
    );
  });

  test("sites.setup turns on Enforce HTTPS once the certificate is approved and skips while pending", async () => {
    const repository = github.add({ owner: "acme", name: "site" });
    repository.maybeGhPagesHead = Option.some(COMMIT);
    repository.maybePages = Option.some({
      build_type: "legacy",
      source: { branch: "gh-pages", path: "/" },
      maybeDomain: Option.some("docs.acme.test"),
      maybeHttpsEnforced: Option.some(false),
      maybeHttpsCertificateState: Option.some("authorization_pending"),
    });
    const linked = { provider: "git-host", resourceType: "repository", id: "acme/site", system: "github" };

    expect(await run("sites:setup", { connection, organization: "org", id: "acme/site", repository: linked })).toMatchObject({ status: "ready" });
    expect(github.requests("PUT")).toEqual([]);

    repository.maybePages = Option.some({
      build_type: "legacy",
      source: { branch: "gh-pages", path: "/" },
      maybeDomain: Option.some("docs.acme.test"),
      maybeHttpsEnforced: Option.some(false),
      maybeHttpsCertificateState: Option.some("approved"),
    });
    expect(await run("sites:setup", { connection, organization: "org", id: "acme/site", repository: linked })).toMatchObject({ status: "ready" });
    expect(github.bodies("PUT")).toEqual([{ cname: "docs.acme.test", https_enforced: true }]);
  });
});
