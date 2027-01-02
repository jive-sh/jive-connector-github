import { expect, test } from "bun:test";
import { makeFunctionReference } from "convex/server";
import { convexTest } from "convex-test";
import { Array as Arr, Effect, Option, Schema } from "effect";
import { Base64 } from "effect/encoding";
import { runConnectorConformance, type ConformanceAccountKind, type ConformanceSetupStep, type ConnectorConformanceSpec } from "jive-abstract-connector";
import { EVERY_RESOURCE_TYPE } from "../src/component/github/credential";
import { SSH_KEY_STEP, sshKeyTitle } from "../src/component/github/orgSshKey";
import schema from "../src/component/schema";
import { GITHUB_APP_OPTION_ID, INDIVIDUAL_ACCOUNT_OPTION_ID } from "../src/identity";
import { CODE, FakeGitHub, REDIRECT, VERIFIER } from "./fake-github";

const modules = {
  "/convex/_generated/api.js": async () => ({}),
  "/convex/connection.ts": () => import("../src/component/connection"),
  "/convex/repositories.ts": () => import("../src/component/repositories"),
};
const environment = ["CONNECTION_KEY", "GITHUB_API_URL", "GITHUB_WEB_URL", "GITHUB_APP_ID", "GITHUB_APP_PRIVATE_KEY"] as const;
const connected = Schema.decodeUnknownSync(Schema.Struct({ status: Schema.Literal("connected"), connection: Schema.NonEmptyString }));
const organization = "workspace";
type Caller = Parameters<ConformanceAccountKind["callProtectedResource"]>[0];

async function installApp(github: FakeGitHub): Promise<string> {
  const keys = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  );
  const key = Base64.encode(new Uint8Array(await crypto.subtle.exportKey("pkcs8", keys.privateKey)));
  github.maybeAppPublicKey = Option.some(keys.publicKey);
  github.installations.push({
    id: 9001,
    owner: "acme",
    ownerType: "Organization",
    maybeSuspendedAt: Option.none(),
    permissions: {
      actions: "write",
      administration: "write",
      checks: "read",
      contents: "write",
      issues: "write",
      members: "read",
      metadata: "read",
      pages: "write",
      pull_requests: "write",
    },
  });
  process.env["GITHUB_APP_ID"] = github.expectedAppId;
  process.env["GITHUB_APP_PRIVATE_KEY"] = key;
  return key;
}

function sshSetup(github: FakeGitHub): ConformanceSetupStep {
  const key = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAILpL02tMiElRZxoVJGXM0cuw/iZybuLHh2fTo6k5a8Gf";
  return {
    step: SSH_KEY_STEP,
    completeArgs: { sshPublicKey: `${key} jive.sh` },
    prepareIncomplete: async () => {
      github.userKeys = [{ id: 1, key }];
    },
    prepareComplete: async () => {
      // Only the second page proves the same key is registered for signing.
      github.userSigningKeys = Array.from({ length: 100 }, (_, index) => ({ id: index + 1, key: "ssh-ed25519 AAAABBBBCCCCDDDD", title: "Other" }));
      github.userSigningKeys.push({ id: 101, key, title: sshKeyTitle(organization) });
    },
  };
}

async function specFor(github: FakeGitHub, kind: "personal" | "organization"): Promise<ConnectorConformanceSpec> {
  const t = convexTest(schema, modules);
  const rows = () => t.run(({ db }) => db.query("connections").withIndex("by_creation_time").take(2));
  const run = (name: string, args: Readonly<Record<string, unknown>>): Promise<unknown> => t.action(makeFunctionReference<"action">(name), args);
  const personal = kind === "personal";
  const owner = personal ? "pat" : "acme";
  const method = personal ? INDIVIDUAL_ACCOUNT_OPTION_ID : GITHUB_APP_OPTION_ID;
  const blob = JSON.stringify(personal ? { code: CODE, codeVerifier: VERIFIER, redirectUri: REDIRECT } : { kind: "github-app", owner });
  const secrets = personal ? [CODE, VERIFIER] : [await installApp(github), "PRIVATE KEY"];
  const issued: Array<string> = [];
  github.userLogin = "pat";
  github.tokens.clear();
  const repository = github.add({ owner, name: "site" });
  if (personal) repository.ownerId = github.userId;
  repository.visibility = "private";
  const id = `${owner}/site`;
  const currentToken = () => Option.getOrThrow(Arr.head([...github.tokens]));
  const connect = async () => {
    const answer = await run("connection:connect", { organization, reach: [owner], method, blob, requested: EVERY_RESOURCE_TYPE });
    expect(answer).toMatchObject({ status: "connected", account: { id: personal ? String(github.userId) : "app:9001" } });
    expect(github.tokens.size).toBe(1);
    const token = currentToken();
    expect(issued).not.toContain(token);
    issued.push(token);
    secrets.push(token, ...github.refreshTokens);
    return connected(answer).connection;
  };

  const get = async (caller: Caller) => {
    const before = github.seen.length;
    const reply = await run("repositories:get", { ...caller, id });
    if (caller.organization === organization) {
      const requests = github.seen.slice(before).filter((entry) => entry.method === "GET" && entry.path === `/repos/${id}`);
      expect(requests.some(({ maybeAuthorization }) => Option.contains(maybeAuthorization, `Bearer ${currentToken()}`))).toBe(true);
    }
    return reply;
  };
  const read = async (caller: Caller) => {
    const reply = await get(caller);
    expect(reply).toMatchObject({ status: "found", resource: { id, visibility: "private", defaultBranch: "main" } });
    return reply;
  };

  // The shared checks inspect account status. Also require the actual resource refusal for each injected failure.
  let maybeExpectedReason = Option.none<string>();
  const restore = async () => {
    github.maybeEveryCall = Option.none();
    repository.default_branch = "main";
    maybeExpectedReason = Option.none();
  };
  const failure = (status: number, message: string) => ({
    name: `HTTP ${status}`,
    trigger: async () => {
      github.maybeEveryCall = Option.some(() => Response.json({ message }, { status }));
      maybeExpectedReason = Option.some(status === 401 ? "sign in again" : `HTTP ${status}`);
    },
    restore,
  });

  const account: ConformanceAccountKind = {
    kind,
    method,
    organization,
    otherOrganization: "other-workspace",
    requested: EVERY_RESOURCE_TYPE,
    connect,
    maybeSetupStep: personal ? Option.some(sshSetup(github)) : Option.none(),
    callProtectedResource: async (caller) => {
      const reply = await get(caller);
      if (Option.isSome(maybeExpectedReason)) {
        expect(reply).toMatchObject({ status: "refused", reason: expect.stringContaining(maybeExpectedReason.value) });
      }
      return reply;
    },
    maybeOutOfReachCall: Option.some((caller: Caller) => run("repositories:get", { ...caller, id: "freebies/site" })),
    verifyAuthorizedCall: async (caller) => {
      const resource = await read(caller);
      const before = github.seen.length;
      const list = await run("repositories:list", { ...caller, parent: { organization: owner } });
      expect(list).toMatchObject({ status: "listed", resources: [expect.objectContaining({ id, visibility: "private" })] });
      const path = personal ? "/user/repos" : `/orgs/${owner}/repos`;
      const request = Option.getOrThrow(Arr.findFirst(github.seen.slice(before), (entry) => entry.method === "GET" && entry.path === path));
      if (personal) {
        expect(Option.fromNullOr(new URLSearchParams(request.query).get("affiliation"))).toEqual(Option.some("owner"));
        const signingKeys = github.seen.filter((entry) => entry.path === `/users/${owner}/ssh_signing_keys`);
        expect(signingKeys.some(({ query }) => new URLSearchParams(query).has("page", "2"))).toBe(true);
      }
      return { resource, list };
    },
    maybeSecretLeakCheck: Option.some({
      triggerLeak: async () => {
        repository.default_branch = currentToken();
        maybeExpectedReason = Option.some("gave an answer that can't be returned");
      },
      restore,
    }),
    maybeExpiryFlow: Option.some({
      nonExpiryErrors: [failure(403, "Resource not accessible by integration"), failure(429, "API rate limit exceeded"), failure(503, "Service unavailable")],
      triggerExpiry: failure(401, "Bad credentials").trigger,
      restoreAfterExpiry: restore,
      reconnect: async () => {
        const connection = await connect();
        await read({ connection, organization });
        return connection;
      },
    }),
    maybeVerifyDisconnected: Option.some(async () => {
      expect(issued).toHaveLength(2);
      expect(github.ended).toEqual(issued);
      expect(github.tokens.size).toBe(0);
      expect(await rows()).toEqual([]);
    }),
  };

  return {
    backend: { action: t.action.bind(t), mutation: t.mutation.bind(t), query: t.query.bind(t), maybeStoredRows: Option.some(rows) },
    httpCallCount: () => github.seen.length,
    secrets: () => secrets,
    accountKinds: [account],
  };
}

test.each(["personal", "organization"] as const)("GitHub %s account meets the shared connector contract", async (kind) => {
  const saved = environment.map((name) => ({ name, value: Option.fromUndefinedOr(process.env[name]) }));
  const github = new FakeGitHub();
  try {
    process.env["CONNECTION_KEY"] = `1:${Base64.encode(new Uint8Array(32).fill(7))}`;
    process.env["GITHUB_API_URL"] = github.address;
    process.env["GITHUB_WEB_URL"] = github.address;
    delete process.env["GITHUB_APP_ID"];
    delete process.env["GITHUB_APP_PRIVATE_KEY"];
    const spec = await specFor(github, kind);
    const report = await Effect.runPromise(runConnectorConformance(spec));
    expect(report.verifiedAccountKinds).toEqual([kind]);
    expect(report.resourceTypesCount).toBe(EVERY_RESOURCE_TYPE.length);
  } finally {
    github.stop();
    for (const { name, value } of saved) {
      if (Option.isSome(value)) process.env[name] = value.value;
      else delete process.env[name];
    }
  }
});
