import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { convexTest, type TestConvex } from "convex-test";
import { makeFunctionReference } from "convex/server";
import { Array as Arr, Option, Schema } from "effect";
import { EVERY_RESOURCE_TYPE } from "../src/component/github/credential";
import { GITHUB_SSH_NEW_URL, normalizeOpenSshPublicKey, SSH_KEY_STEP, sshKeySetupInstructions, sshKeyTitle } from "../src/component/github/orgSshKey";
import schema from "../src/component/schema";
import { CODE, FakeGitHub, REDIRECT, VERIFIER } from "./fake-github";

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
  "/convex/deployKeys.ts": () => import("../src/component/deployKeys"),
  "/convex/deviceSignIn.ts": () => import("../src/component/deviceSignIn"),
  "/convex/organizations.ts": () => import("../src/component/organizations"),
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
        step: SSH_KEY_STEP,
        keyTitle: "Jive - org",
        instructions: sshKeySetupInstructions("org"),
        url: GITHUB_SSH_NEW_URL,
      },
    ]);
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
    const request = await ask("connection:request", { requested: EVERY_RESOURCE_TYPE });
    expect(request).toMatchObject({ status: "ready", request: { scopes: ["repo", "read:org"], parameters: {} } });
  });
});
