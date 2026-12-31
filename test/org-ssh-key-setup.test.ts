import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { convexTest, type TestConvex } from "convex-test";
import { makeFunctionReference } from "convex/server";
import { Array as Arr, Option, Schema } from "effect";
import { EVERY_RESOURCE_TYPE } from "../src/component/github/credential";
import {
  GITHUB_HOST,
  GITHUB_SSH_NEW_URL,
  normalizeOpenSshPublicKey,
  SSH_KEY_STEP,
  sshKeySetupInstructions,
  sshKeyTitle,
} from "../src/component/github/orgSshKey";
import schema from "../src/component/schema";
import { INDIVIDUAL_ACCOUNT_OPTION_ID } from "../src/identity";
import { OAUTH_CLIENT_ID, OAUTH_CLIENT_SECRET } from "../src/oauth-app";
import { CODE, FakeGitHub, REDIRECT, SSH_DEVICE_CODE, SSH_TOKEN, USER_CODE, VERIFIER } from "./fake-github";

/**
 * Organization SSH key setup step: verifies on GitHub that the connected account holds the organization's SSH public
 * key as BOTH an Authentication Key and a Signing Key, without widening GitHub OAuth scopes.
 */

const ORG_SSH_KEY_BODY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAILpL02tMiElRZxoVJGXM0cuw/iZybuLHh2fTo6k5a8Gf";
const ORG_SSH_KEY = `${ORG_SSH_KEY_BODY} jive.sh`;
const OTHER_SSH_KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIDI2MS5BqKrgtmu5+SwUHoYeXQs5asNoOKPL41oBkWuT";

const modules = {
  "/convex/_generated/api.js": async () => ({}),
  "/convex/connection.ts": () => import("../src/component/connection"),
  "/convex/deviceSignIn.ts": () => import("../src/component/deviceSignIn"),
  "/convex/organizations.ts": () => import("../src/component/organizations"),
  "/convex/pendingSshKeySetup.ts": () => import("../src/component/pendingSshKeySetup"),
  "/convex/pullRequests.ts": () => import("../src/component/pullRequests"),
  "/convex/repositories.ts": () => import("../src/component/repositories"),
  "/convex/sites.ts": () => import("../src/component/sites"),
};
const ENVIRONMENT = ["CONNECTION_KEY", "GITHUB_API_URL", "GITHUB_WEB_URL"] as const;
const before = ENVIRONMENT.map((name) => ({ name, maybeValue: Option.fromUndefinedOr(process.env[name]) }));
const BROUGHT = JSON.stringify({ code: CODE, codeVerifier: VERIFIER, redirectUri: REDIRECT });

const Accounts = Schema.Array(
  Schema.Struct({
    connection: Schema.String,
    status: Schema.Unknown,
    setup: Schema.Array(Schema.Record(Schema.String, Schema.Unknown)),
  }),
);
const Connected = Schema.Struct({ status: Schema.Literal("connected"), connection: Schema.String });
const Refused = Schema.Struct({ status: Schema.Literal("refused"), reason: Schema.String });
const Waiting = Schema.Struct({ status: Schema.Literal("waiting"), requestId: Schema.String });

describe("normalizeOpenSshPublicKey and setup helpers", () => {
  test("extracts algorithm and base64 blob and strips comments and extra whitespace", () => {
    expect(normalizeOpenSshPublicKey(ORG_SSH_KEY)).toEqual(Option.some(ORG_SSH_KEY_BODY));
    expect(normalizeOpenSshPublicKey(`  ${ORG_SSH_KEY_BODY}   custom comment with spaces  `)).toEqual(Option.some(ORG_SSH_KEY_BODY));
    expect(normalizeOpenSshPublicKey(ORG_SSH_KEY_BODY)).toEqual(Option.some(ORG_SSH_KEY_BODY));
  });

  test.each([
    { name: "empty text", value: "" },
    { name: "algorithm only", value: "ssh-ed25519" },
    { name: "too-short blob", value: "ssh-ed25519 short" },
    { name: "non-base64 blob", value: "ssh-ed25519 not!valid@base64#key!" },
    { name: "invalid algorithm", value: "SSH-ED25519 AAAAC3NzaC1lZDI1NTE5AAAAILpL02tMiElRZxoVJGXM0cuw/iZybuLHh2fTo6k5a8Gf" },
  ])("returns none for $name", ({ value }) => {
    expect(normalizeOpenSshPublicKey(value)).toEqual(Option.none());
  });

  test("formats the exact Jive key title and setup instructions", () => {
    expect(sshKeyTitle("acme")).toBe("Jive - acme");
    expect(sshKeySetupInstructions("acme")).toContain("Authentication Key");
    expect(sshKeySetupInstructions("acme")).toContain("Signing Key");
    expect(sshKeySetupInstructions("acme")).toContain("Jive - acme");
  });
});

describe("GitHub organization SSH key setup step", () => {
  let github: FakeGitHub;
  let t: TestConvex<typeof schema>;
  let connection: string;

  const run = (name: string, args: Readonly<Record<string, unknown>>): Promise<unknown> => t.action(makeFunctionReference<"action">(name), args);
  const ask = (name: string, args: Readonly<Record<string, unknown>>): Promise<unknown> => t.query(makeFunctionReference<"query">(name), args);
  const accountsOf = async (organization = "org") => Schema.decodeUnknownSync(Accounts)(await ask("connection:forOrganization", { organization }));
  const accountOf = async (organization = "org") => Option.getOrThrow(Arr.head(await accountsOf(organization)));
  const complete = (args: Readonly<Record<string, unknown>> = {}) =>
    run("connection:completeSetupStep", { connection, organization: "org", step: SSH_KEY_STEP, ...args });
  const automate = async (action: "startSetupStep" | "pollSetupStep", args: Readonly<Record<string, unknown>>) => {
    const answer = await run(`connection:${action}`, { connection, organization: "org", step: SSH_KEY_STEP, sshPublicKey: ORG_SSH_KEY, ...args });
    const rows = await t.run(async ({ db }) => {
      const tables = [
        "connections",
        "connectionUses",
        "accountAdmission",
        "completedSetupSteps",
        "passkeySigners",
        "grants",
        "deviceSignIns",
        "pendingSshKeySetup",
      ] as const;
      expect(Object.keys(schema.tables).sort()).toEqual([...tables].sort());
      return await Promise.all([
        db.query("connections").withIndex("by_creation_time").take(256),
        db.query("connectionUses").withIndex("by_creation_time").take(256),
        db.query("accountAdmission").withIndex("by_creation_time").take(256),
        db.query("completedSetupSteps").withIndex("by_creation_time").take(256),
        db.query("passkeySigners").withIndex("by_creation_time").take(256),
        db.query("grants").withIndex("by_creation_time").take(256),
        db.query("deviceSignIns").withIndex("by_creation_time").take(256),
        db.query("pendingSshKeySetup").withIndex("by_creation_time").take(256),
      ]);
    });
    expect(JSON.stringify({ answer, rows })).not.toContain(SSH_TOKEN);
    expect(JSON.stringify({ answer, rows })).not.toContain(SSH_DEVICE_CODE);
    return answer;
  };
  const start = (sshPublicKey = ORG_SSH_KEY) => automate("startSetupStep", { sshPublicKey });
  const begin = async () => Schema.decodeUnknownSync(Waiting)(await start()).requestId;
  const poll = (requestId: string, args: Readonly<Record<string, unknown>> = {}) => automate("pollSetupStep", { requestId, ...args });
  const pending = async () => Option.fromNullOr(await t.run(({ db }) => db.query("pendingSshKeySetup").withIndex("by_creation_time").unique()));
  const permitPoll = () =>
    t.run(async ({ db }) => {
      const row = Option.getOrThrow(Option.fromNullOr(await db.query("pendingSshKeySetup").withIndex("by_creation_time").unique()));
      await db.patch(row._id, { nextPollAt: Date.now() - 1 });
    });
  const approve = async (requestId: string) => {
    github.deviceResult = "approved";
    await permitPoll();
    return await poll(requestId);
  };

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
    connection = Schema.decodeUnknownSync(Connected)(answer).connection;
    github.seen = [];
  });
  afterEach(() => github.stop());
  afterAll(() => {
    for (const { name, maybeValue } of before) {
      delete process.env[name];
      if (Option.isSome(maybeValue)) process.env[name] = maybeValue.value;
    }
  });

  test("starts SetupIncomplete with keyTitle, actionable instructions and github.com/settings/ssh/new link", async () => {
    const account = await accountOf("org");
    expect(account.status).toEqual({ _tag: "SetupIncomplete", missing: [SSH_KEY_STEP] });
    expect(account.setup).toEqual([
      {
        _tag: "OrganizationSshKey",
        canAutomate: true,
        step: SSH_KEY_STEP,
        keyTitle: "Jive - org",
        instructions: sshKeySetupInstructions("org"),
        url: GITHUB_SSH_NEW_URL,
      },
    ]);
  });

  test("rejects invalid keys before OAuth and completes immediately when both entries exist", async () => {
    expect(await start("invalid")).toMatchObject({ status: "refused", reason: expect.stringContaining("valid OpenSSH") });
    expect(github.seen).toEqual([]);
    github.userKeys = [{ id: 1, key: ORG_SSH_KEY_BODY }];
    github.userSigningKeys = [{ id: 2, key: ORG_SSH_KEY, title: "Jive - org" }];
    expect(await start()).toEqual({ status: "completed" });
    expect(github.requests("POST")).toEqual([]);
    expect(await pending()).toEqual(Option.none());
    expect((await accountOf()).status).toEqual({ _tag: "Connected" });
  });

  test("requests only SSH key writes and enforces GitHub's poll interval, including slow_down", async () => {
    const answer = await start();
    const { requestId } = Schema.decodeUnknownSync(Waiting)(answer);
    const step = {
      kind: "device-code",
      verificationUrl: "https://github.com/login/device",
      userCode: USER_CODE,
      expiresAt: expect.any(Number),
      pollAfterMs: 5000,
    };
    expect(answer).toEqual({ status: "waiting", requestId, step });
    const started = Option.getOrThrow(Arr.findFirst(github.seen, ({ path }) => path === "/login/device/code"));
    expect(Object.fromEntries(new URLSearchParams(started.body))).toEqual({
      client_id: OAUTH_CLIENT_ID,
      scope: "write:public_key write:ssh_signing_key",
    });
    expect(await poll(requestId)).toEqual(answer);
    expect(github.requests("POST")).toEqual(["/login/device/code"]);
    await permitPoll();
    expect(await poll(requestId, { sshPublicKey: ORG_SSH_KEY_BODY })).toEqual(answer);
    github.deviceResult = "slow_down";
    await permitPoll();
    const slowed = await poll(requestId);
    expect(slowed).toEqual({ status: "waiting", requestId, step: { ...step, pollAfterMs: 10000 } });
    expect(await poll(requestId)).toEqual(slowed);
    expect(github.requests("POST")).toEqual(["/login/device/code", "/login/oauth/access_token", "/login/oauth/access_token"]);
    expect(await pending()).toEqual(Option.some(expect.objectContaining({ pollAfterMs: 10000, normalizedKey: ORG_SSH_KEY_BODY, accountId: "42" })));
  });

  test.each([
    { existing: "neither", writes: ["/user/keys", "/user/ssh_signing_keys"] },
    { existing: "authentication", writes: ["/user/ssh_signing_keys"] },
    { existing: "signing", writes: ["/user/keys"] },
  ])("installs only missing entries with $existing already present and revokes only the temporary token", async ({ existing, writes }) => {
    if (existing === "authentication") github.userKeys = [{ id: 1, key: ORG_SSH_KEY_BODY }];
    if (existing === "signing") github.userSigningKeys = [{ id: 2, key: ORG_SSH_KEY_BODY, title: "Jive - org" }];
    const maybeBeforeSetup = Option.fromNullOr(await t.run(({ db }) => db.query("connections").withIndex("by_creation_time").unique()));
    const requestId = await begin();
    expect(await approve(requestId)).toEqual({ status: "completed" });
    expect(github.requests("POST")).toEqual(["/login/device/code", "/login/oauth/access_token", ...writes]);
    const posts = github.seen.filter(({ method, path }) => method === "POST" && path.startsWith("/user/"));
    for (const post of posts) {
      expect(post.maybeAuthorization).toEqual(Option.some(`Bearer ${SSH_TOKEN}`));
      expect(JSON.parse(post.body)).toEqual({ title: "Jive - org", key: ORG_SSH_KEY });
    }
    const lastReads = github.seen.filter(({ method }) => method === "GET").slice(-3);
    expect(lastReads.map(({ path }) => path)).toEqual(["/user", "/users/Person/keys", "/users/Person/ssh_signing_keys"]);
    expect(lastReads.every(({ maybeAuthorization }) => Option.contains(maybeAuthorization, "Bearer issued-token-1"))).toBe(true);
    expect(github.requests("DELETE")).toEqual([`/applications/${OAUTH_CLIENT_ID}/token`]);
    expect(github.bodies("DELETE")).toEqual([{ access_token: SSH_TOKEN }]);
    expect(Option.getOrThrow(Arr.last(github.seen))).toMatchObject({
      method: "DELETE",
      maybeAuthorization: Option.some(`Basic ${btoa(`${OAUTH_CLIENT_ID}:${OAUTH_CLIENT_SECRET}`)}`),
    });
    expect(github.ended).toEqual([SSH_TOKEN]);
    expect(github.tokens.has("issued-token-1")).toBe(true);
    expect(Option.fromNullOr(await t.run(({ db }) => db.query("connections").withIndex("by_creation_time").unique()))).toEqual(maybeBeforeSetup);
    expect(await pending()).toEqual(Option.none());
    expect((await accountOf()).status).toEqual({ _tag: "Connected" });
    expect((await accountOf("org2")).status).toEqual({ _tag: "SetupIncomplete", missing: [SSH_KEY_STEP] });
    expect(await poll(requestId)).toMatchObject({ status: "refused" });
    expect(github.ended).toEqual([SSH_TOKEN]);
  });

  test("completes without exchanging the code if both entries appear during setup", async () => {
    const requestId = await begin();
    github.userKeys = [{ id: 1, key: ORG_SSH_KEY_BODY }];
    github.userSigningKeys = [{ id: 2, key: ORG_SSH_KEY_BODY, title: "Jive - org" }];
    await permitPoll();
    expect(await poll(requestId)).toEqual({ status: "completed" });
    expect(github.requests("POST")).toEqual(["/login/device/code"]);
    expect(await pending()).toEqual(Option.none());
  });

  test("only one concurrent poll can exchange a device code", async () => {
    const requestId = await begin();
    await permitPoll();
    const results = await Promise.all([poll(requestId), poll(requestId)]);
    for (const answer of results) expect(answer).toMatchObject({ status: "waiting", requestId });
    expect(github.requests("POST")).toEqual(["/login/device/code", "/login/oauth/access_token"]);
  });

  test("consumes approval from the wrong account without writing and still revokes it", async () => {
    github.sshApprover = { id: 99, login: "Other" };
    expect(await approve(await begin())).toMatchObject({ status: "refused", reason: expect.stringContaining("different GitHub account") });
    expect(github.requests("POST")).toEqual(["/login/device/code", "/login/oauth/access_token"]);
    expect(github.ended).toEqual([SSH_TOKEN]);
    expect(await pending()).toEqual(Option.none());
    expect((await accountOf()).status).toEqual({ _tag: "SetupIncomplete", missing: [SSH_KEY_STEP] });
  });

  test("rejects a wider grant and revokes it before making any writes", async () => {
    github.sshScope += ",repo";
    expect(await approve(await begin())).toMatchObject({ status: "refused", reason: expect.stringContaining("permissions") });
    expect(github.requests("POST")).toEqual(["/login/device/code", "/login/oauth/access_token"]);
    expect(github.ended).toEqual([SSH_TOKEN]);
    expect(await pending()).toEqual(Option.none());
  });

  test.each([
    { write: 401, revoke: 204, reason: "could not add" },
    { write: 422, revoke: 204, reason: "could not confirm" },
    { write: 403, revoke: 500, reason: "could not add" },
  ])("a $write write and $revoke revocation preserve the installation error and standing sign-in", async ({ write, revoke, reason }) => {
    github.sshWriteStatus = write;
    github.sshRevokeStatus = revoke;
    expect(await approve(await begin())).toMatchObject({ status: "refused", reason: expect.stringContaining(reason) });
    expect(github.bodies("DELETE")).toEqual([{ access_token: SSH_TOKEN }]);
    expect(await pending()).toEqual(Option.none());
    expect((await accountOf()).status).toEqual({ _tag: "SetupIncomplete", missing: [SSH_KEY_STEP] });
  });

  test("rejects replay across connections, organizations, accounts and keys without consuming the original request", async () => {
    const requestId = await begin();
    const other = Schema.decodeUnknownSync(Connected)(
      await run("connection:connectShared", {
        owner: "other-owner",
        uses: [{ organization: "org", reach: ["other"] }],
        requested: EVERY_RESOURCE_TYPE,
        blob: BROUGHT,
      }),
    );
    expect(other.connection).not.toBe(connection);
    github.seen = [];
    await permitPoll();
    for (const args of [{ connection: other.connection }, { organization: "org2" }, { sshPublicKey: OTHER_SSH_KEY }]) {
      expect(await poll(requestId, args)).toMatchObject({ status: "refused", reason: expect.stringContaining("pending SSH key request") });
    }
    expect(await poll("bad-id")).toMatchObject({ status: "refused" });
    expect(await poll(requestId, { sshPublicKey: "invalid" })).toMatchObject({ status: "refused", reason: expect.stringContaining("valid OpenSSH") });
    const request = Option.getOrThrow(await pending());
    await t.run(({ db }) => db.patch(request._id, { accountId: "99" }));
    expect(await poll(requestId)).toMatchObject({ status: "refused", reason: expect.stringContaining("pending SSH key request") });
    expect(github.seen).toEqual([]);
    await t.run(({ db }) => db.patch(request._id, { accountId: "42" }));
    expect(await approve(requestId)).toEqual({ status: "completed" });
  });

  test.each([
    { result: "access_denied" as const, reason: "declined" },
    { result: "expired_token" as const, reason: "expired" },
  ])("removes the pending request when GitHub answers $result", async ({ result, reason }) => {
    const requestId = await begin();
    github.deviceResult = result;
    await permitPoll();
    expect(await poll(requestId)).toMatchObject({ status: "refused", reason: expect.stringContaining(reason) });
    expect(await pending()).toEqual(Option.none());
    expect(await poll(requestId)).toMatchObject({ status: "refused" });
    expect(github.ended).toEqual([]);
  });

  test("deletes locally expired requests before polling GitHub", async () => {
    const requestId = await begin();
    const request = Option.getOrThrow(await pending());
    await t.run(({ db }) => db.patch(request._id, { expiresAt: Date.now() - 1 }));
    expect(await poll(requestId)).toMatchObject({ status: "refused", reason: expect.stringContaining("expired") });
    expect(await pending()).toEqual(Option.none());
    expect(github.requests("POST")).toEqual(["/login/device/code"]);
  });

  test("refuses missing, blank, or invalid sshPublicKey before calling GitHub", async () => {
    expect(await complete()).toEqual({ status: "refused", reason: "this setup step requires the organization's SSH public key" });
    expect(await complete({ sshPublicKey: "   " })).toEqual({ status: "refused", reason: "this setup step requires the organization's SSH public key" });
    expect(await complete({ sshPublicKey: "not-an-ssh-key" })).toEqual({
      status: "refused",
      reason: "The organization's SSH public key is not a valid OpenSSH public key.",
    });
    expect(github.seen).toEqual([]);
  });

  test("refuses and explains when both Authentication Key and Signing Key are missing", async () => {
    github.userKeys = [{ id: 1, key: OTHER_SSH_KEY }];
    github.userSigningKeys = [{ id: 2, key: OTHER_SSH_KEY, title: "Other" }];
    const answer = Schema.decodeUnknownSync(Refused)(await complete({ sshPublicKey: ORG_SSH_KEY }));
    expect(answer.reason).toContain("both an Authentication Key and a Signing Key");
    expect(answer.reason).toContain("Jive - org");
    expect(answer.reason).toContain(GITHUB_SSH_NEW_URL);
    expect(answer.reason).not.toContain("issued-token");
    expect((await accountOf("org")).status).toEqual({ _tag: "SetupIncomplete", missing: [SSH_KEY_STEP] });
  });

  test("refuses and identifies missing Signing Key when only Authentication Key is registered", async () => {
    github.userKeys = [{ id: 1, key: ORG_SSH_KEY_BODY }];
    github.userSigningKeys = [{ id: 2, key: OTHER_SSH_KEY, title: "Other" }];
    const answer = Schema.decodeUnknownSync(Refused)(await complete({ sshPublicKey: ORG_SSH_KEY }));
    expect(answer.reason).toContain("missing it as a Signing Key");
    expect(answer.reason).toContain("Jive - org");
    expect(answer.reason).toContain(GITHUB_SSH_NEW_URL);
    expect((await accountOf("org")).status).toEqual({ _tag: "SetupIncomplete", missing: [SSH_KEY_STEP] });
  });

  test("refuses and identifies missing Authentication Key when only Signing Key is registered", async () => {
    github.userKeys = [{ id: 1, key: OTHER_SSH_KEY }];
    github.userSigningKeys = [{ id: 2, key: ORG_SSH_KEY_BODY, title: "Jive - org" }];
    const answer = Schema.decodeUnknownSync(Refused)(await complete({ sshPublicKey: ORG_SSH_KEY }));
    expect(answer.reason).toContain("missing it as an Authentication Key");
    expect(answer.reason).toContain("Jive - org");
    expect(answer.reason).toContain(GITHUB_SSH_NEW_URL);
    expect((await accountOf("org")).status).toEqual({ _tag: "SetupIncomplete", missing: [SSH_KEY_STEP] });
  });

  test("completes once both Authentication Key and Signing Key match, including across pagination and renamed logins", async () => {
    github.userLogin = "RenamedPerson";
    const fillerKeys = Array.from({ length: 105 }, (_, index) => ({ id: index + 1, key: OTHER_SSH_KEY }));
    github.userKeys = [...fillerKeys, { id: 999, key: ORG_SSH_KEY_BODY }];
    github.userSigningKeys = [...fillerKeys.map((entry) => ({ ...entry, title: "Other" })), { id: 1000, key: ORG_SSH_KEY_BODY, title: "Jive - org" }];

    expect(await complete({ sshPublicKey: ORG_SSH_KEY })).toEqual({ status: "completed" });
    expect(github.requests("GET")).toEqual([
      "/user",
      "/users/RenamedPerson/keys",
      "/users/RenamedPerson/keys",
      "/users/RenamedPerson/ssh_signing_keys",
      "/users/RenamedPerson/ssh_signing_keys",
    ]);
    const account = await accountOf("org");
    expect(account.status).toEqual({ _tag: "Connected" });
    expect(account.setup).toEqual([
      expect.objectContaining({
        _tag: "OrganizationSshKey",
        step: SSH_KEY_STEP,
        keyTitle: "Jive - org",
        completedAt: expect.any(Number),
      }),
    ]);
    // Shared connection: completing for org does not mark org2 complete.
    expect((await accountOf("org2")).status).toEqual({ _tag: "SetupIncomplete", missing: [SSH_KEY_STEP] });
  });

  test("marks SignInExpired when GitHub rejects the token with 401 during SSH key verification", async () => {
    github.tokens.clear();
    expect(await complete({ sshPublicKey: ORG_SSH_KEY })).toMatchObject({ status: "refused", reason: expect.stringContaining("sign in again") });
    expect((await accountOf("org")).status).toEqual({ _tag: "SignInExpired" });
  });

  test("refuses if the token resolves to a different GitHub user ID than the connected account", async () => {
    github.userId = 9999;
    github.userKeys = [{ id: 1, key: ORG_SSH_KEY_BODY }];
    github.userSigningKeys = [{ id: 2, key: ORG_SSH_KEY_BODY, title: "Jive - org" }];
    expect(await complete({ sshPublicKey: ORG_SSH_KEY })).toMatchObject({
      status: "refused",
      reason: expect.stringContaining("not the connected account"),
    });
    expect((await accountOf("org")).status).toEqual({ _tag: "SetupIncomplete", missing: [SSH_KEY_STEP] });
  });

  test("preserves existing OAuth scopes (repo and read:org only) without requesting key-read scopes", async () => {
    const request = await ask("connection:request", { requested: EVERY_RESOURCE_TYPE, method: "individual-account" });
    expect(request).toMatchObject({ status: "ready", request: { scopes: ["repo", "read:org"], parameters: {} } });
  });

  test("declares sshKey in connection:setupSteps scoped to individual-account", async () => {
    expect(await ask("connection:setupSteps", {})).toEqual([
      {
        _tag: "OrganizationSshKey",
        step: SSH_KEY_STEP,
        host: GITHUB_HOST,
        canAutomate: true,
        methods: [INDIVIDUAL_ACCOUNT_OPTION_ID],
      },
    ]);
  });
});
