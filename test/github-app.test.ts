import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createPrivateKey } from "node:crypto";
import { convexTest, type TestConvex } from "convex-test";
import { makeFunctionReference } from "convex/server";
import { Array as Arr, Effect, Option, Result, Schema } from "effect";
import { Base64, Base64Url } from "effect/encoding";
import { sealCredential } from "jive-abstract-connector";
import {
  customGitHubAppCredentialFor,
  GITHUB_APP_BOT_LOGIN,
  GITHUB_APP_DEFAULT_ID,
  GITHUB_APP_INSTALL_URL,
  GITHUB_APP_OPTION_ID,
  GITHUB_APP_SLUG,
  GITHUB_CUSTOM_APP_OPTION_ID,
  GITHUB_INDIVIDUAL_ACCOUNT_OPTION_ID,
  GITHUB_PERSONAL_ACCOUNT_OPTION_ID,
  githubAppCredentialFor,
  githubAppResourceTypesCoveredBy,
  INDIVIDUAL_ACCOUNT_OPTION_ID,
  missingGitHubAppPermissions,
  PERSONAL_ACCOUNT_OPTION_ID,
} from "../src/client/index";
import {
  createPemGitHubAppJwtSigner,
  importGitHubAppPrivateKey,
  signGitHubAppJwt,
  type GitHubAppConfig,
  type GitHubAppJwtSigner,
} from "../src/component/github/appAuth";
import { EVERY_RESOURCE_TYPE } from "../src/component/github/credential";
import { isGitHubAppToken, type GitHubAppInstallationToken } from "../src/component/github/http/interface";
import { scopesOf, tokenOf } from "../src/component/github/signIn";
import { gitHubSystem, NO_NARROWER_CREDENTIAL } from "../src/component/github/system";
import schema from "../src/component/schema";
import { CODE, FakeGitHub, REDIRECT, VERIFIER } from "./fake-github";

/**
 * Dual-option GitHub connector tests covering `jive-app` (RS256 App JWT via Web Crypto, installation polling,
 * fine-grained permission verification, 1-hour installation token minting/refresh, revocation) and backwards
 * compatibility with `personal-account` OAuth connections and legacy blobs.
 */

const modules = {
  "/convex/_generated/api.js": async () => ({}),
  "/convex/connection.ts": () => import("../src/component/connection"),
  "/convex/deviceSignIn.ts": () => import("../src/component/deviceSignIn"),
  "/convex/organizations.ts": () => import("../src/component/organizations"),
  "/convex/pullRequests.ts": () => import("../src/component/pullRequests"),
  "/convex/repositories.ts": () => import("../src/component/repositories"),
  "/convex/sites.ts": () => import("../src/component/sites"),
};

const ENVIRONMENT = ["CONNECTION_KEY", "GITHUB_API_URL", "GITHUB_WEB_URL", "GITHUB_APP_ID", "GITHUB_APP_PRIVATE_KEY"] as const;
const savedEnv = ENVIRONMENT.map((name) => ({ name, maybeValue: Option.fromUndefinedOr(process.env[name]) }));

const ORGANIZATION = { provider: "git-host", resourceType: "organization" };
const REPOSITORY = { provider: "git-host", resourceType: "repository" };
const PULL_REQUEST = { provider: "git-host", resourceType: "pullRequest" };
const SITE = { provider: "static-site-host", resourceType: "site" };

const FULL_APP_PERMISSIONS: Readonly<Record<string, string>> = {
  actions: "write",
  administration: "write",
  checks: "read",
  contents: "write",
  issues: "write",
  members: "read",
  metadata: "read",
  pages: "write",
  pull_requests: "write",
};

const toPem = (label: string, bytes: Uint8Array): string => {
  const b64 = Base64.encode(bytes);
  const lines = Option.getOrElse(Option.fromNullOr(b64.match(/.{1,64}/g)), () => []);
  return `-----BEGIN ${label}-----\n${lines.join("\n")}\n-----END ${label}-----\n`;
};

let pkcs8Pem = "";
let pkcs1Pem = "";
let base64Pem = "";
let publicKey: CryptoKey;

beforeAll(async () => {
  const keyPair = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  );
  publicKey = keyPair.publicKey;
  const pkcs8Bytes = new Uint8Array(await crypto.subtle.exportKey("pkcs8", keyPair.privateKey));
  pkcs8Pem = toPem("PRIVATE KEY", pkcs8Bytes);
  // Convert to PKCS#1 (`BEGIN RSA PRIVATE KEY`), which is the format GitHub App private key downloads ship in.
  const pkcs1Exported = createPrivateKey(pkcs8Pem).export({ type: "pkcs1", format: "pem" });
  pkcs1Pem = typeof pkcs1Exported === "string" ? pkcs1Exported : new TextDecoder().decode(pkcs1Exported);
  base64Pem = Base64.encode(new TextEncoder().encode(pkcs1Pem));
});

afterAll(() => {
  for (const { name, maybeValue } of savedEnv) {
    delete process.env[name];
    if (Option.isSome(maybeValue)) process.env[name] = maybeValue.value;
  }
});

describe("Web Crypto RS256 GitHub App JWT signing", () => {
  const verifyJwt = async (jwt: string, expectedIss: string) => {
    const parts = jwt.split(".");
    expect(parts).toHaveLength(3);
    const maybeParts = Option.all([Arr.get(parts, 0), Arr.get(parts, 1), Arr.get(parts, 2)]);
    if (Option.isNone(maybeParts)) throw new Error("malformed jwt");
    const [headerB64, payloadB64, sigB64] = maybeParts.value;
    const header = Base64Url.decode(headerB64);
    const payload = Base64Url.decode(payloadB64);
    const sig = Base64Url.decode(sigB64);
    if (Result.isFailure(header) || Result.isFailure(payload) || Result.isFailure(sig)) throw new Error("bad base64url");
    expect(JSON.parse(new TextDecoder().decode(header.success))).toEqual({ alg: "RS256", typ: "JWT" });
    const claims = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ iss: Schema.String, iat: Schema.Number, exp: Schema.Number })))(
      new TextDecoder().decode(payload.success),
    );
    expect(claims.iss).toBe(expectedIss);
    expect(claims.exp - claims.iat).toBe(600);
    const sigBytes = new Uint8Array(new ArrayBuffer(sig.success.byteLength));
    sigBytes.set(sig.success);
    const ok = await crypto.subtle.verify({ name: "RSASSA-PKCS1-v1_5" }, publicKey, sigBytes, new TextEncoder().encode(`${headerB64}.${payloadB64}`));
    expect(ok).toBe(true);
  };

  test("signs valid RS256 JWTs from PKCS#8 PEM, PKCS#1 PEM, escaped-newline PEM, and single-line base64 PEM", async () => {
    const nowMs = Date.now();
    for (const keyText of [pkcs8Pem, pkcs1Pem, pkcs8Pem.replaceAll("\n", "\\n"), base64Pem]) {
      const jwt = await Effect.runPromise(signGitHubAppJwt({ appId: GITHUB_APP_DEFAULT_ID, privateKey: keyText, nowMs }));
      await verifyJwt(jwt, GITHUB_APP_DEFAULT_ID);
    }
  });

  test("createPemGitHubAppJwtSigner produces valid RS256 JWTs matching signGitHubAppJwt and rejects malformed keys", async () => {
    const nowMs = Date.now();
    for (const keyText of [pkcs8Pem, pkcs1Pem, pkcs8Pem.replaceAll("\n", "\\n"), base64Pem]) {
      const signer: GitHubAppJwtSigner = createPemGitHubAppJwtSigner(GITHUB_APP_DEFAULT_ID, keyText);
      const signerJwt = await Effect.runPromise(signer.signJwt(nowMs));
      const directJwt = await Effect.runPromise(signGitHubAppJwt({ appId: GITHUB_APP_DEFAULT_ID, privateKey: keyText, nowMs }));
      await verifyJwt(signerJwt, GITHUB_APP_DEFAULT_ID);
      expect(signerJwt).toBe(directJwt);
    }

    const secretJunk = "SUPER_SECRET_SIGNER_KEY_MATERIAL_99999";
    const badKeyResult = await Effect.runPromise(Effect.result(createPemGitHubAppJwtSigner(GITHUB_APP_DEFAULT_ID, secretJunk).signJwt(nowMs)));
    expect(Result.isFailure(badKeyResult)).toBe(true);
    if (Result.isFailure(badKeyResult)) {
      expect(badKeyResult.failure.message).not.toContain(secretJunk);
    }

    const emptyAppIdResult = await Effect.runPromise(Effect.result(createPemGitHubAppJwtSigner("   ", pkcs8Pem).signJwt(nowMs)));
    expect(Result.isFailure(emptyAppIdResult)).toBe(true);
  });

  test("rejects malformed private keys without leaking key text", async () => {
    const secretJunk = "SUPER_SECRET_INVALID_KEY_MATERIAL_12345";
    const result = await Effect.runPromise(Effect.result(importGitHubAppPrivateKey(secretJunk)));
    expect(Result.isFailure(result)).toBe(true);
    if (Result.isFailure(result)) {
      expect(result.failure.message).not.toContain(secretJunk);
    }
  });
});

describe("GitHub App fine-grained permissions and legacy blob compatibility", () => {
  test.each([
    { name: "organization", requested: [ORGANIZATION], scopes: ["members:read"] },
    {
      name: "repository",
      requested: [REPOSITORY],
      scopes: ["actions:write", "administration:write", "checks:read", "contents:write", "issues:write", "metadata:read", "pull_requests:read"],
    },
    {
      name: "pullRequest",
      requested: [PULL_REQUEST],
      scopes: ["contents:write", "issues:write", "metadata:read", "pull_requests:write"],
    },
    { name: "site", requested: [SITE], scopes: ["contents:write", "metadata:read", "pages:write"] },
    {
      name: "all resources",
      requested: EVERY_RESOURCE_TYPE,
      scopes: [
        "actions:write",
        "administration:write",
        "checks:read",
        "contents:write",
        "issues:write",
        "members:read",
        "metadata:read",
        "pages:write",
        "pull_requests:write",
      ],
    },
  ])("computes exact fine-grained GitHub App permissions for $name", ({ requested, scopes }) => {
    const answer = githubAppCredentialFor({ requested });
    expect(answer.status).toBe("requested");
    if (answer.status !== "requested") throw new Error(answer.reason);
    expect(answer.scopes).toEqual(scopes);
    expect(answer.parameters).toEqual({ app: GITHUB_APP_SLUG, appId: GITHUB_APP_DEFAULT_ID, method: GITHUB_APP_OPTION_ID });
    expect(GITHUB_APP_SLUG).toBe("clanker-jive");
    expect(GITHUB_APP_BOT_LOGIN).toBe("clanker-jive[bot]");
    expect(GITHUB_APP_INSTALL_URL).toBe("https://github.com/apps/clanker-jive/installations/new");
    expect(answer.warning).toContain(GITHUB_APP_BOT_LOGIN);

    const customAnswer = customGitHubAppCredentialFor({ requested });
    expect(customAnswer.status).toBe("requested");
    if (customAnswer.status !== "requested") throw new Error(customAnswer.reason);
    expect(customAnswer.scopes).toEqual(scopes);
    expect(customAnswer.parameters).toEqual({ method: GITHUB_CUSTOM_APP_OPTION_ID });
    expect(customAnswer.warning).toContain("private key and webhook secret stay sealed");
  });

  test("respects read < write < admin permission hierarchy when checking coverage", () => {
    expect(githubAppResourceTypesCoveredBy(FULL_APP_PERMISSIONS)).toEqual(EVERY_RESOURCE_TYPE);
    expect(githubAppResourceTypesCoveredBy({ metadata: "read", pages: "admin", contents: "write" })).toEqual([SITE]);
    expect(githubAppResourceTypesCoveredBy({ metadata: "read", pages: "read", contents: "write" })).toEqual([]);
    expect(missingGitHubAppPermissions({ requested: [SITE], granted: { metadata: "read", pages: "read", contents: "write" } })).toEqual(["pages:write"]);
  });

  test("reads legacy OAuth blobs (no kind), personal-account/individual-account/oauth tagged blobs, and github-app blobs cleanly", () => {
    expect(INDIVIDUAL_ACCOUNT_OPTION_ID).toBe("individual-account");
    expect(GITHUB_INDIVIDUAL_ACCOUNT_OPTION_ID).toBe("individual-account");
    expect(PERSONAL_ACCOUNT_OPTION_ID).toBe("individual-account");
    expect(GITHUB_PERSONAL_ACCOUNT_OPTION_ID).toBe("individual-account");

    const legacy = '{"accessToken":"gho_legacy","refreshToken":"ghr_legacy","scopes":["repo","read:org"]}';
    const tagged = '{"kind":"oauth","accessToken":"gho_tagged","refreshToken":null,"scopes":["repo"]}';
    const personalTagged = '{"kind":"personal-account","accessToken":"gho_personal","refreshToken":"ghr_personal","scopes":["repo","read:org"]}';
    const individualTagged = '{"kind":"individual-account","accessToken":"gho_individual","refreshToken":null,"scopes":["read:org"]}';
    const app = JSON.stringify({
      kind: "github-app",
      accessToken: "ghs_app",
      installationId: 777,
      appId: GITHUB_APP_DEFAULT_ID,
      owner: "acme",
      ownerType: "Organization",
      permissions: FULL_APP_PERMISSIONS,
    });

    const legacyToken = tokenOf(legacy);
    expect(isGitHubAppToken(legacyToken)).toBe(false);
    expect(legacyToken).toEqual({ accessToken: "gho_legacy", maybeRefreshToken: Option.some("ghr_legacy") });
    expect(scopesOf(legacy)).toEqual(["repo", "read:org"]);

    const taggedToken = tokenOf(tagged);
    expect(isGitHubAppToken(taggedToken)).toBe(false);
    expect(taggedToken).toEqual({ accessToken: "gho_tagged", maybeRefreshToken: Option.none() });
    expect(scopesOf(tagged)).toEqual(["repo"]);

    const personalToken = tokenOf(personalTagged);
    expect(isGitHubAppToken(personalToken)).toBe(false);
    expect(personalToken).toEqual({ accessToken: "gho_personal", maybeRefreshToken: Option.some("ghr_personal") });
    expect(scopesOf(personalTagged)).toEqual(["repo", "read:org"]);

    const individualToken = tokenOf(individualTagged);
    expect(isGitHubAppToken(individualToken)).toBe(false);
    expect(individualToken).toEqual({ accessToken: "gho_individual", maybeRefreshToken: Option.none() });
    expect(scopesOf(individualTagged)).toEqual(["read:org"]);

    const appToken = tokenOf(app);
    expect(isGitHubAppToken(appToken)).toBe(true);
    expect(appToken).toEqual({
      kind: "github-app",
      accessToken: "ghs_app",
      maybeRefreshToken: Option.none(),
      installationId: 777,
      appId: GITHUB_APP_DEFAULT_ID,
      owner: "acme",
      ownerType: "Organization",
      maybeAppMode: Option.none(),
      maybePrivateKeyPem: Option.none(),
      maybeWebhookSecret: Option.none(),
    });
    expect(scopesOf(app)).toEqual([]);

    const customApp = JSON.stringify({
      kind: "github-app",
      appMode: "custom-app",
      accessToken: "ghs_custom",
      installationId: 888,
      appId: "999111",
      owner: "acme",
      ownerType: "Organization",
      permissions: FULL_APP_PERMISSIONS,
    });
    expect(tokenOf(customApp)).toEqual({
      kind: "github-app",
      accessToken: "ghs_custom",
      maybeRefreshToken: Option.none(),
      installationId: 888,
      appId: "999111",
      owner: "acme",
      ownerType: "Organization",
      maybeAppMode: Option.some("custom-app"),
      maybePrivateKeyPem: Option.none(),
      maybeWebhookSecret: Option.none(),
    });
  });
});

describe("dual-option GitHub component with Jive GitHub App", () => {
  let github: FakeGitHub;
  let t: TestConvex<typeof schema>;

  const run = (name: string, args: Readonly<Record<string, unknown>>): Promise<unknown> => t.action(makeFunctionReference<"action">(name), args);
  const ask = (name: string, args: Readonly<Record<string, unknown>>): Promise<unknown> => t.query(makeFunctionReference<"query">(name), args);
  const started = Schema.decodeUnknownSync(Schema.Struct({ status: Schema.Literal("started"), requestId: Schema.String }));
  const connected = Schema.decodeUnknownSync(Schema.Struct({ status: Schema.Literal("connected"), connectionId: Schema.String, account: Schema.String }));

  const permitPoll = () =>
    t.run(async ({ db }) => {
      for (const { _id, state } of await db.query("deviceSignIns").withIndex("by_creation_time").take(256)) {
        if (state.status === "waiting") await db.patch(_id, { state: { ...state, pollAt: Date.now() - 1 } });
      }
    });

  beforeEach(() => {
    github = new FakeGitHub();
    github.maybeAppPublicKey = Option.some(publicKey);
    process.env["CONNECTION_KEY"] = `1:${btoa(String.fromCharCode(...new Uint8Array(32).fill(9)))}`;
    process.env["GITHUB_API_URL"] = github.address;
    process.env["GITHUB_WEB_URL"] = github.address;
    process.env["GITHUB_APP_ID"] = GITHUB_APP_DEFAULT_ID;
    process.env["GITHUB_APP_PRIVATE_KEY"] = base64Pem;
    t = convexTest(schema, modules);
  });

  afterEach(() => github.stop());

  test("connection:options and connection:setupSteps expose flat setup metadata, and request / start enforce method selection", async () => {
    const sshKeyStep = {
      _tag: "OrganizationSshKey",
      step: "sshKey",
      host: "github.com",
      canAutomate: true,
      methods: [INDIVIDUAL_ACCOUNT_OPTION_ID],
    };
    expect(await ask("connection:setupSteps", {})).toEqual([sshKeyStep]);
    expect(await ask("connection:options", {})).toEqual([
      {
        id: INDIVIDUAL_ACCOUNT_OPTION_ID,
        label: "Individual account",
        description: "Sign in with your GitHub account via device authorization (OAuth)",
        canonicalType: "personal",
        signInHost: "github.com",
        inputs: [],
        steps: [{ kind: "device-code" }, { kind: "done" }],
        setupSteps: [sshKeyStep],
      },
      {
        id: GITHUB_CUSTOM_APP_OPTION_ID,
        label: "Custom GitHub App",
        description: "Connect your organization's own GitHub App (private key and webhook secret stay sealed in your organization's Convex server).",
        canonicalType: "custom-app",
        instructions: expect.stringContaining("{{webhookUrl}}"),
        inputs: [
          {
            name: "appId",
            input: { _tag: "FreeText" },
            label: "GitHub App ID",
            description: expect.any(String),
          },
          {
            name: "installationId",
            input: { _tag: "FreeText" },
            label: "Installation ID",
            description: expect.any(String),
          },
          {
            name: "privateKey",
            input: { _tag: "FreeText" },
            label: "Private key (.pem)",
            description: expect.any(String),
            secret: true,
            file: true,
            multiline: true,
          },
          {
            name: "webhookSecret",
            input: { _tag: "FreeText" },
            label: "Webhook secret",
            description: expect.any(String),
            optional: true,
            secret: true,
          },
        ],
        steps: [{ kind: "done" }],
      },
      {
        id: GITHUB_APP_OPTION_ID,
        label: "Jive GitHub App",
        description: "Install the shared Jive GitHub App (clanker-jive) for short-lived scoped tokens.",
        canonicalType: "app",
        signInHost: "github.com",
        deviceCodeHasUserCode: false,
        inputs: [{ name: "organization", input: { _tag: "FreeText" } }],
        steps: [{ kind: "device-code" }, { kind: "done" }],
      },
    ]);

    expect(await ask("connection:request", { requested: [REPOSITORY] })).toEqual({
      status: "refused",
      reason: "github requires a connection option (method); valid options: individual-account, custom-app, jive-app",
    });
    expect(await ask("connection:request", { requested: [REPOSITORY], method: "token" })).toEqual({
      status: "refused",
      reason: 'github has no connection option "token"; valid options: individual-account, custom-app, jive-app',
    });
    expect(await ask("connection:request", { requested: [REPOSITORY], method: GITHUB_APP_OPTION_ID })).toMatchObject({
      status: "ready",
      request: {
        scopes: ["actions:write", "administration:write", "checks:read", "contents:write", "issues:write", "metadata:read", "pull_requests:read"],
        parameters: { app: "clanker-jive", appId: GITHUB_APP_DEFAULT_ID, method: GITHUB_APP_OPTION_ID },
      },
    });
    expect(await ask("connection:request", { requested: [REPOSITORY], method: GITHUB_CUSTOM_APP_OPTION_ID })).toMatchObject({
      status: "ready",
      request: {
        scopes: ["actions:write", "administration:write", "checks:read", "contents:write", "issues:write", "metadata:read", "pull_requests:read"],
        parameters: { method: GITHUB_CUSTOM_APP_OPTION_ID },
      },
    });
    expect(await run("deviceSignIn:start", { owner: "u1", organization: "org", requested: [REPOSITORY] })).toEqual({
      status: "refused",
      reason: "GitHub requires a connection option (method); valid options: individual-account, jive-app.",
    });
    expect(await run("deviceSignIn:start", { owner: "u1", organization: "org", requested: [REPOSITORY], method: "pat" })).toEqual({
      status: "refused",
      reason: 'GitHub has no connection option "pat"; valid options: individual-account, jive-app.',
    });
    expect(github.seen).toEqual([]);
  });

  test("refuses jive-app start cleanly when GITHUB_APP_PRIVATE_KEY is missing or invalid", async () => {
    delete process.env["GITHUB_APP_PRIVATE_KEY"];
    expect(
      await run("deviceSignIn:start", {
        owner: "u1",
        organization: "org",
        inputs: { organization: "acme" },
        requested: [REPOSITORY],
        method: GITHUB_APP_OPTION_ID,
      }),
    ).toEqual({
      status: "refused",
      reason: "GitHub App is not configured on this server (GITHUB_APP_PRIVATE_KEY is missing or invalid).",
    });

    process.env["GITHUB_APP_PRIVATE_KEY"] = "not-a-valid-key";
    expect(
      await run("deviceSignIn:start", {
        owner: "u1",
        organization: "org",
        inputs: { organization: "acme" },
        requested: [REPOSITORY],
        method: GITHUB_APP_OPTION_ID,
      }),
    ).toEqual({
      status: "refused",
      reason: "GitHub App is not configured on this server (GITHUB_APP_PRIVATE_KEY is missing or invalid).",
    });
    expect(github.seen).toEqual([]);
  });

  test("connects custom-app with per-app appId, refreshes with stored appId, and issues scoped 1-hour tokens", async () => {
    const customAppId = "999111";
    const customInstallationId = 55501;
    github.installations.push({
      id: customInstallationId,
      owner: "acme",
      ownerType: "Organization",
      permissions: FULL_APP_PERMISSIONS,
      maybeSuspendedAt: Option.none(),
    });
    github.installationAppMeta.set(customInstallationId, { appId: customAppId, appSlug: "acme-internal" });
    const repo = github.add({ owner: "acme", name: "site" });

    // Connect using custom-app blob with per-app appId, installationId, and its own privateKey (while GITHUB_APP_ID stays at default 4617825).
    const connectAnswer = await run("connection:connect", {
      organization: "org",
      reach: ["acme"],
      method: GITHUB_CUSTOM_APP_OPTION_ID,
      requested: EVERY_RESOURCE_TYPE,
      blob: JSON.stringify({ kind: "custom-app", appId: customAppId, installationId: String(customInstallationId), privateKey: pkcs1Pem }),
    });
    const customConnected = Schema.decodeUnknownSync(
      Schema.Struct({
        status: Schema.Literal("connected"),
        connection: Schema.String,
        account: Schema.Struct({ id: Schema.String, name: Schema.String }),
      }),
    )(connectAnswer);
    expect(customConnected.account).toEqual({
      id: `custom-app:${customAppId}:${customInstallationId}`,
      name: "acme-internal[bot] (acme)",
    });
    expect(github.lastVerifiedAppJwtIss).toEqual(Option.some(customAppId));
    expect(github.requests("GET")).toEqual([`/app/installations/${customInstallationId}`]);
    expect(github.requests("POST")).toEqual([`/app/installations/${customInstallationId}/access_tokens`]);

    // Reported method is `custom-app`, immediately Connected with no personal SSH key setup step.
    expect(await ask("connection:forOrganization", { organization: "org" })).toEqual([
      expect.objectContaining({
        connection: customConnected.connection,
        method: GITHUB_CUSTOM_APP_OPTION_ID,
        account: { id: `custom-app:${customAppId}:${customInstallationId}`, name: "acme-internal[bot] (acme)" },
        status: { _tag: "Connected" },
        setup: [],
      }),
    ]);

    // Verify near-expiry automatic refresh signs JWT with custom appId (not default 4617825).
    await t.run(async ({ db }) => {
      for (const row of await db.query("connections").withIndex("by_creation_time").take(256)) {
        await db.patch(row._id, { expiresAt: Date.now() + 1_000 });
      }
    });
    github.seen = [];
    github.lastVerifiedAppJwtIss = Option.none();
    expect(
      await run("repositories:get", {
        connection: customConnected.connection,
        organization: "org",
        id: "acme/site",
      }),
    ).toMatchObject({ status: "found", resource: { id: "acme/site" } });
    expect(github.lastVerifiedAppJwtIss).toEqual(Option.some(customAppId));
    expect(github.requests("POST")).toEqual([`/app/installations/${customInstallationId}/access_tokens`]);

    // connection:issue reuses the same RS256 JWT + scoped 1-hour token path with the custom appId.
    github.seen = [];
    github.lastVerifiedAppJwtIss = Option.none();
    const issued = await run("connection:issue", {
      connection: customConnected.connection,
      organization: "org",
      grant: { resourceType: "repository", instance: "acme/site", permission: "write-source" },
      job: { repository: { id: String(repo.id), owner: "acme", name: "site" }, environment: "latest", step: "build", idToken: JSON.parse("null") },
    });
    expect(issued).toMatchObject({
      status: "issued",
      variables: { GITHUB_TOKEN: expect.stringMatching(/^ghs_installation-token-/) },
    });
    expect(github.lastVerifiedAppJwtIss).toEqual(Option.some(customAppId));
    expect(github.requests("POST")).toEqual([`/app/installations/${customInstallationId}/access_tokens`]);

    // Invalid custom-app inputs are refused cleanly before touching GitHub.
    github.seen = [];
    expect(
      await run("connection:connect", {
        organization: "org",
        reach: ["acme"],
        method: GITHUB_CUSTOM_APP_OPTION_ID,
        requested: [REPOSITORY],
        blob: JSON.stringify({ kind: "custom-app", appId: "not-numeric", installationId: "55501" }),
      }),
    ).toEqual({
      status: "refused",
      reason: "connecting failed: Custom GitHub App requires a numeric appId and a positive numeric installationId.",
    });
    expect(github.seen).toEqual([]);
  });

  test("completes full jive-app install polling, permission check, resource access, automatic refresh, coexistence, and token revocation", async () => {
    github.add({ owner: "acme", name: "site" });
    const uses = [{ organization: "org", reach: ["acme"] }];

    const begunReply = await run("deviceSignIn:start", {
      owner: "owner-1",
      organization: "org",
      inputs: { organization: "acme" },
      requested: EVERY_RESOURCE_TYPE,
      method: GITHUB_APP_OPTION_ID,
    });
    expect(begunReply).toMatchObject({
      status: "started",
      userCode: "",
      verificationUrl: GITHUB_APP_INSTALL_URL,
      verificationUrlComplete: GITHUB_APP_INSTALL_URL,
    });
    const { requestId } = started(begunReply);

    // 1. Not installed yet -> poll returns pending (retries).
    await permitPoll();
    expect(await run("deviceSignIn:poll", { owner: "owner-1", requestId, organization: "org", uses })).toEqual({
      status: "pending",
      pollAfterMs: 5000,
    });
    expect(github.requests("GET")).toEqual(["/orgs/acme/installation", "/users/acme/installation"]);

    // 2. Installed, but missing `pages: write` -> refuses cleanly without minting an installation token.
    github.installations.push({
      id: 9001,
      owner: "acme",
      ownerType: "Organization",
      permissions: { ...FULL_APP_PERMISSIONS, pages: "read" },
      maybeSuspendedAt: Option.none(),
    });
    await permitPoll();
    const missingPermReply = await run("deviceSignIn:poll", { owner: "owner-1", requestId, organization: "org", uses });
    expect(missingPermReply).toEqual({
      status: "refused",
      reason: expect.stringContaining("missing required permissions"),
    });
    expect(github.requests("POST")).toEqual([]);

    // 3. Grant full permissions, start a fresh sign-in (with empty inputs so it discovers `acme` from reach!), and complete!
    const inst = Option.getOrThrow(Arr.head(github.installations));
    inst.permissions = FULL_APP_PERMISSIONS;
    const begun2 = started(
      await run("deviceSignIn:start", {
        owner: "owner-1",
        organization: "org",
        requested: EVERY_RESOURCE_TYPE,
        method: GITHUB_APP_OPTION_ID,
      }),
    );
    await permitPoll();
    const connectedReply = connected(await run("deviceSignIn:poll", { owner: "owner-1", requestId: begun2.requestId, organization: "org", uses }));
    expect(connectedReply.account).toBe(`${GITHUB_APP_BOT_LOGIN} (acme)`);
    expect(github.requests("POST")).toEqual(["/app/installations/9001/access_tokens"]);

    // Account is immediately Connected (personal SSH key step does not apply to GitHub App connections).
    const setup = { connection: connectedReply.connectionId, organization: "org", step: "sshKey", sshPublicKey: "unused" };
    const inapplicable = { status: "refused", reason: 'the setup step "sshKey" does not apply to this connection' };
    const callsBeforeSetup = github.seen.length;
    expect(await run("connection:completeSetupStep", setup)).toEqual(inapplicable);
    expect(await run("connection:startSetupStep", setup)).toEqual(inapplicable);
    expect(await run("connection:pollSetupStep", { ...setup, requestId: "unused" })).toEqual(inapplicable);
    expect(github.seen).toHaveLength(callsBeforeSetup);
    const accounts = Schema.decodeUnknownSync(
      Schema.Array(
        Schema.Struct({
          connection: Schema.String,
          account: Schema.Struct({ id: Schema.String, name: Schema.String }),
          method: Schema.String,
          status: Schema.Struct({ _tag: Schema.String }),
          setup: Schema.Array(Schema.Unknown),
        }),
      ),
    )(await ask("connection:forOrganization", { organization: "org" }));
    expect(accounts).toEqual([
      {
        connection: connectedReply.connectionId,
        account: { id: "app:9001", name: `${GITHUB_APP_BOT_LOGIN} (acme)` },
        method: "jive-app",
        status: { _tag: "Connected" },
        setup: [],
      },
    ]);

    // Stored rows never leak the installation access token or private key.
    const rows = await t.run(({ db }) => db.query("connections").withIndex("by_creation_time").take(256));
    expect(rows).toEqual([expect.objectContaining({ _id: connectedReply.connectionId, method: "jive-app" })]);
    const rawRows = JSON.stringify(rows);
    expect(rawRows).not.toContain("ghs_installation-token");
    expect(rawRows).not.toContain("PRIVATE KEY");

    // Verify repositories:get + organizations:get work with the installation token.
    expect(
      await run("repositories:get", {
        connection: connectedReply.connectionId,
        organization: "org",
        id: "acme/site",
      }),
    ).toMatchObject({ status: "found", resource: { id: "acme/site" } });
    expect(
      await run("organizations:get", {
        connection: connectedReply.connectionId,
        organization: "org",
        id: "acme",
      }),
    ).toEqual({
      status: "found",
      resource: { id: "acme", name: "acme", url: "https://github.com/acme" },
    });

    // Simulate near-expiry (< 60s remaining) and verify automatic installation token refresh via App JWT!
    await t.run(async ({ db }) => {
      for (const row of await db.query("connections").withIndex("by_creation_time").take(256)) {
        await db.patch(row._id, { expiresAt: Date.now() + 1_000 });
      }
    });
    github.seen = [];
    expect(
      await run("repositories:get", {
        connection: connectedReply.connectionId,
        organization: "org",
        id: "acme/site",
      }),
    ).toMatchObject({ status: "found", resource: { id: "acme/site" } });
    expect(github.requests("POST")).toEqual(["/app/installations/9001/access_tokens"]);

    // Coexistence: connect a personal-account OAuth connection to the same org without overwriting the GitHub App connection.
    const oauthReply = await run("connection:connectShared", {
      owner: "owner-1",
      uses,
      blob: JSON.stringify({ code: CODE, codeVerifier: VERIFIER, redirectUri: REDIRECT }),
      requested: EVERY_RESOURCE_TYPE,
    });
    expect(oauthReply).toMatchObject({ status: "connected", account: { id: "42", name: "Person" } });
    const bothAccounts = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ account: Schema.Struct({ id: Schema.String }) })))(
      await ask("connection:forOrganization", { organization: "org" }),
    );
    expect(bothAccounts.map(({ account }) => account.id).sort()).toEqual(["42", "app:9001"]);

    // Uninstalling the GitHub App causes the next refresh to mark the account SignInExpired.
    github.installations = [];
    await t.run(async ({ db }) => {
      for (const row of await db.query("connections").withIndex("by_creation_time").take(256)) {
        if (row.account.id === "app:9001") await db.patch(row._id, { expiresAt: Date.now() + 1_000 });
      }
    });
    expect(
      await run("repositories:get", {
        connection: connectedReply.connectionId,
        organization: "org",
        id: "acme/site",
      }),
    ).toMatchObject({ status: "refused" });
    const afterUninstall = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ connection: Schema.String, status: Schema.Struct({ _tag: Schema.String }) })))(
      await ask("connection:forOrganization", { organization: "org" }),
    );
    expect(afterUninstall).toContainEqual({ connection: connectedReply.connectionId, status: { _tag: "SignInExpired" } });
  });

  test("supports personal user installations (GET /users/{owner}/installation + /installation/repositories) and revokes token on single-org disconnect", async () => {
    github.installations.push({
      id: 9002,
      owner: "ozyman42",
      ownerType: "User",
      permissions: FULL_APP_PERMISSIONS,
      maybeSuspendedAt: Option.none(),
    });
    Object.assign(github.add({ owner: "ozyman42", name: "private-repo" }), { ownerId: 4242, visibility: "private" });

    const begun = started(
      await run("deviceSignIn:start", {
        owner: "owner-2",
        organization: "personal-org",
        inputs: { organization: "ozyman42" },
        requested: [REPOSITORY],
        method: GITHUB_APP_OPTION_ID,
      }),
    );
    await permitPoll();
    const reply = connected(
      await run("deviceSignIn:poll", {
        owner: "owner-2",
        requestId: begun.requestId,
        organization: "personal-org",
        uses: [{ organization: "personal-org", reach: ["*"] }],
      }),
    );
    expect(reply.account).toBe(`${GITHUB_APP_BOT_LOGIN} (ozyman42)`);

    expect(
      await run("repositories:list", {
        connection: reply.connectionId,
        organization: "personal-org",
        parent: { organization: "ozyman42" },
      }),
    ).toMatchObject({
      status: "listed",
      resources: [expect.objectContaining({ id: "ozyman42/private-repo", visibility: "private" })],
    });

    // Disconnect revokes the installation access token via DELETE /installation/token (never /applications/{client_id}/token).
    github.seen = [];
    expect(
      await run("connection:disconnect", {
        connection: reply.connectionId,
        organization: "personal-org",
      }),
    ).toEqual({ status: "disconnected" });
    expect(github.requests("DELETE")).toEqual(["/installation/token"]);
    expect(github.ended).toEqual(["ghs_installation-token-1"]);
  });

  test("lists the installed organization on wildcard reach and refuses suspended installations", async () => {
    github.installations.push({
      id: 9003,
      owner: "acme",
      ownerType: "Organization",
      permissions: FULL_APP_PERMISSIONS,
      maybeSuspendedAt: Option.some("2026-12-28T00:00:00Z"),
    });
    const begunSuspended = started(
      await run("deviceSignIn:start", {
        owner: "owner-3",
        organization: "org-3",
        inputs: { organization: "acme" },
        requested: [ORGANIZATION],
        method: GITHUB_APP_OPTION_ID,
      }),
    );
    await permitPoll();
    expect(
      await run("deviceSignIn:poll", {
        owner: "owner-3",
        requestId: begunSuspended.requestId,
        organization: "org-3",
        uses: [{ organization: "org-3", reach: ["*"] }],
      }),
    ).toEqual({
      status: "refused",
      reason: expect.stringContaining("suspended on GitHub"),
    });

    const inst = Option.getOrThrow(Arr.head(github.installations));
    inst.maybeSuspendedAt = Option.none();
    const begunActive = started(
      await run("deviceSignIn:start", {
        owner: "owner-3",
        organization: "org-3",
        inputs: { organization: "acme" },
        requested: [ORGANIZATION],
        method: GITHUB_APP_OPTION_ID,
      }),
    );
    await permitPoll();
    const connectedActive = connected(
      await run("deviceSignIn:poll", {
        owner: "owner-3",
        requestId: begunActive.requestId,
        organization: "org-3",
        uses: [{ organization: "org-3", reach: ["*"] }],
      }),
    );
    expect(
      await run("organizations:list", {
        connection: connectedActive.connectionId,
        organization: "org-3",
        parent: {},
      }),
    ).toEqual({
      status: "listed",
      resources: [{ id: "acme", name: "acme", url: "https://github.com/acme" }],
    });
  });

  test("connection:issue enforces org/reach gate, secret scrubbing, and scoped 1-hour token issuance for jive-app connections", async () => {
    github.installations.push({
      id: 9010,
      owner: "acme",
      ownerType: "Organization",
      permissions: FULL_APP_PERMISSIONS,
      maybeSuspendedAt: Option.none(),
    });
    const repo = github.add({ owner: "acme", name: "site" });
    const uses = [{ organization: "org", reach: ["acme"] }];

    const begun = started(
      await run("deviceSignIn:start", {
        owner: "owner-issue",
        organization: "org",
        inputs: { organization: "acme" },
        requested: EVERY_RESOURCE_TYPE,
        method: GITHUB_APP_OPTION_ID,
      }),
    );
    await permitPoll();
    const { connectionId } = connected(await run("deviceSignIn:poll", { owner: "owner-issue", requestId: begun.requestId, organization: "org", uses }));
    const job = { repository: { id: String(repo.id), owner: "acme", name: "site" }, environment: "latest", step: "build", idToken: JSON.parse("null") };
    const issueFor = (grant: Readonly<Record<string, string>>, organization = "org") =>
      run("connection:issue", { connection: connectionId, organization, grant, job });

    // Wrong organization or out-of-reach instance -> refused by defineConnector before touching GitHub.
    github.seen = [];
    expect(await issueFor({ resourceType: "repository", instance: "acme/site", permission: "read" }, "other-org")).toMatchObject({ status: "refused" });
    expect(await issueFor({ resourceType: "repository", instance: "other/site", permission: "read" })).toMatchObject({ status: "refused" });
    expect(github.seen).toEqual([]);

    // 1. organization:administer -> narrowed org token (no repositories key, no administration/members/pages/actions).
    github.seen = [];
    const beforeOrg = Date.now();
    const orgIssued = await issueFor({ resourceType: "organization", instance: "acme", permission: "administer" });
    const Issued = Schema.decodeUnknownSync(
      Schema.Struct({ status: Schema.Literal("issued"), variables: Schema.Struct({ GITHUB_TOKEN: Schema.String }), expiresAt: Schema.Number }),
    );
    const orgToken = Issued(orgIssued);
    expect(orgToken.variables.GITHUB_TOKEN).toStartWith("ghs_installation-token-");
    expect(orgToken.variables.GITHUB_TOKEN).not.toBe("ghs_installation-token-1");
    expect(orgToken.expiresAt).toBeGreaterThanOrEqual(beforeOrg + 3_500_000);
    expect(orgToken.expiresAt).toBeLessThanOrEqual(Date.now() + 3_700_000);
    expect(github.requests("POST")).toEqual(["/app/installations/9010/access_tokens"]);
    expect(github.bodies("POST")).toEqual([
      {
        permissions: {
          contents: "write",
          pull_requests: "write",
          issues: "write",
          metadata: "read",
        },
      },
    ]);

    // 2. repository:read -> single-repo read-only token.
    github.seen = [];
    const readToken = Issued(await issueFor({ resourceType: "repository", instance: "acme/site", permission: "read" }));
    expect(readToken.variables.GITHUB_TOKEN).toStartWith("ghs_installation-token-");
    expect(readToken.variables.GITHUB_TOKEN).not.toBe("ghs_installation-token-1");
    expect(github.requests("POST")).toEqual(["/app/installations/9010/access_tokens"]);
    expect(github.bodies("POST")).toEqual([
      {
        repositories: ["site"],
        permissions: {
          contents: "read",
          metadata: "read",
          checks: "read",
        },
      },
    ]);

    // 3. repository:write-source -> single-repo write token.
    github.seen = [];
    const writeToken = Issued(await issueFor({ resourceType: "repository", instance: "acme/site", permission: "write-source" }));
    expect(writeToken.variables.GITHUB_TOKEN).toStartWith("ghs_installation-token-");
    expect(writeToken.variables.GITHUB_TOKEN).not.toBe("ghs_installation-token-1");
    expect(github.requests("POST")).toEqual(["/app/installations/9010/access_tokens"]);
    expect(github.bodies("POST")).toEqual([
      {
        repositories: ["site"],
        permissions: {
          contents: "write",
          pull_requests: "write",
          issues: "write",
          metadata: "read",
        },
      },
    ]);

    // 4. Disallowed grants -> refused without calling GitHub.
    github.seen = [];
    for (const grant of [
      { resourceType: "organization", instance: "acme", permission: "read" },
      { resourceType: "repository", instance: "acme/site", permission: "administer" },
      { resourceType: "site", instance: "acme/site", permission: "publish" },
    ]) {
      expect(await issueFor(grant)).toMatchObject({ status: "refused" });
    }
    expect(github.seen).toEqual([]);

    // 5. Connection's own stored token is never returned (both explicit guard and defineConnector secret scrubber).
    github.maybeNextInstallationToken = Option.some("ghs_installation-token-1");
    const leakedAttempt = await issueFor({ resourceType: "repository", instance: "acme/site", permission: "read" });
    expect(leakedAttempt).toMatchObject({ status: "refused" });
    expect(JSON.stringify(leakedAttempt)).not.toContain("ghs_installation-token-1");

    // 6. Missing GITHUB_APP_PRIVATE_KEY -> unavailable.
    delete process.env["GITHUB_APP_PRIVATE_KEY"];
    github.seen = [];
    expect(await issueFor({ resourceType: "repository", instance: "acme/site", permission: "read" })).toEqual({
      status: "unavailable",
      reason: "GITHUB_APP_PRIVATE_KEY is not configured for this GitHub connector.",
    });
    expect(github.seen).toEqual([]);
    process.env["GITHUB_APP_PRIVATE_KEY"] = base64Pem;

    // 7. Personal-account OAuth connection remains refused with NO_NARROWER_CREDENTIAL.
    const oauthConnected = Schema.decodeUnknownSync(Schema.Struct({ status: Schema.Literal("connected"), connection: Schema.String }))(
      await run("connection:connectShared", {
        owner: "owner-issue",
        uses,
        blob: JSON.stringify({ code: CODE, codeVerifier: VERIFIER, redirectUri: REDIRECT }),
        requested: EVERY_RESOURCE_TYPE,
      }),
    );
    github.seen = [];
    expect(
      await run("connection:issue", {
        connection: oauthConnected.connection,
        organization: "org",
        grant: { resourceType: "repository", instance: "acme/site", permission: "read" },
        job,
      }),
    ).toEqual({ status: "refused", reason: NO_NARROWER_CREDENTIAL });
    expect(github.seen).toEqual([]);
  });

  test("custom-app seals per-connection privateKey (.pem, escaped, base64) and webhookSecret, signs JWTs, refreshes, and issues job tokens with NO GITHUB_APP_PRIVATE_KEY env var", async () => {
    delete process.env["GITHUB_APP_PRIVATE_KEY"];
    delete process.env["GITHUB_APP_ID"];

    github.installations = [
      {
        id: 8801,
        owner: "acme",
        ownerType: "Organization",
        permissions: FULL_APP_PERMISSIONS,
        maybeSuspendedAt: Option.none(),
      },
    ];
    github.installationAppMeta.set(8801, { appId: "998877", appSlug: "acme-ci-bot" });
    const repo = github.add({ owner: "acme", name: "site" });

    for (const keyVariant of [pkcs8Pem, pkcs1Pem, pkcs1Pem.replaceAll("\n", "\\n"), base64Pem]) {
      const answer = await run("connection:connect", {
        organization: "org",
        reach: ["acme"],
        method: GITHUB_CUSTOM_APP_OPTION_ID,
        requested: EVERY_RESOURCE_TYPE,
        blob: JSON.stringify({
          appId: "998877",
          installationId: "8801",
          privateKey: keyVariant,
          webhookSecret: "whsec_custom_sealed_123",
        }),
      });
      expect(answer).toMatchObject({
        status: "connected",
        account: { id: "custom-app:998877:8801", name: "acme-ci-bot[bot] (acme)" },
      });
    }

    const latest = Schema.decodeUnknownSync(Schema.Struct({ status: Schema.Literal("connected"), connection: Schema.String }))(
      await run("connection:connect", {
        organization: "org",
        reach: ["acme"],
        method: GITHUB_CUSTOM_APP_OPTION_ID,
        requested: EVERY_RESOURCE_TYPE,
        blob: JSON.stringify({
          appId: "998877",
          installationId: "8801",
          privateKey: pkcs1Pem,
          webhookSecret: "whsec_custom_sealed_123",
        }),
      }),
    );

    const badKey = "NOT_A_VALID_PRIVATE_KEY_SECRET_XYZ";
    const refusedBadKey = await run("connection:connect", {
      organization: "org",
      reach: ["acme"],
      method: GITHUB_CUSTOM_APP_OPTION_ID,
      requested: EVERY_RESOURCE_TYPE,
      blob: JSON.stringify({
        appId: "998877",
        installationId: "8801",
        privateKey: badKey,
      }),
    });
    expect(refusedBadKey).toMatchObject({ status: "refused" });
    expect(JSON.stringify(refusedBadKey)).not.toContain(badKey);

    const issued = await run("connection:issue", {
      connection: latest.connection,
      organization: "org",
      grant: { resourceType: "repository", instance: "acme/site", permission: "read" },
      job: {
        repository: { id: String(repo.id), owner: "acme", name: "site" },
        step: "build",
        environment: "latest",
        idToken: JSON.parse("null"),
      },
    });
    expect(issued).toMatchObject({ status: "issued", variables: { GITHUB_TOKEN: expect.stringMatching(/^ghs_/) } });
  });

  test("custom-app connect, refresh, and issue fail closed when privateKey is missing despite GITHUB_APP_PRIVATE_KEY in env", async () => {
    process.env["GITHUB_APP_ID"] = GITHUB_APP_DEFAULT_ID;
    process.env["GITHUB_APP_PRIVATE_KEY"] = base64Pem;
    const repo = github.add({ owner: "acme", name: "site" });
    github.installations = [
      {
        id: 9099,
        owner: "acme",
        ownerType: "Organization",
        permissions: FULL_APP_PERMISSIONS,
        maybeSuspendedAt: Option.none(),
      },
      {
        id: 8801,
        owner: "acme",
        ownerType: "Organization",
        permissions: FULL_APP_PERMISSIONS,
        maybeSuspendedAt: Option.none(),
      },
    ];
    github.installationAppMeta.set(8801, { appId: "998877", appSlug: "acme-ci-bot" });

    // 1. Connect MUST refuse when privateKey is omitted or blank — even when targeting clanker-jive's own App ID!
    for (const badBlob of [
      JSON.stringify({ kind: "custom-app", appId: GITHUB_APP_DEFAULT_ID, installationId: "9099" }),
      JSON.stringify({ kind: "custom-app", appId: GITHUB_APP_DEFAULT_ID, installationId: "9099", privateKey: "   " }),
      JSON.stringify({ kind: "custom-app", appId: "998877", installationId: "8801" }),
      JSON.stringify({ appId: GITHUB_APP_DEFAULT_ID, installationId: "9099" }),
    ]) {
      github.seen = [];
      const refusedConnect = await run("connection:connect", {
        organization: "org",
        reach: ["acme"],
        method: GITHUB_CUSTOM_APP_OPTION_ID,
        requested: EVERY_RESOURCE_TYPE,
        blob: badBlob,
      });
      expect(refusedConnect).toEqual({
        status: "refused",
        reason: "connecting failed: Custom GitHub App requires its own private key (.pem); it cannot fall back to Jive's GitHub App key.",
      });
      expect(github.seen).toEqual([]);
    }
    expect(await ask("connection:forOrganization", { organization: "org" })).toEqual([]);

    // 2. Connect a valid custom-app, then simulate a sealed custom-app row missing privateKeyPem (e.g., corrupted/legacy row).
    const validCustom = Schema.decodeUnknownSync(Schema.Struct({ status: Schema.Literal("connected"), connection: Schema.String }))(
      await run("connection:connect", {
        organization: "org",
        reach: ["acme"],
        method: GITHUB_CUSTOM_APP_OPTION_ID,
        requested: EVERY_RESOURCE_TYPE,
        blob: JSON.stringify({ kind: "custom-app", appId: "998877", installationId: "8801", privateKey: pkcs1Pem }),
      }),
    );

    const strippedCustomBlob = JSON.stringify({
      kind: "github-app",
      appMode: "custom-app",
      accessToken: "ghs_stripped_custom_token",
      installationId: 9099,
      appId: GITHUB_APP_DEFAULT_ID,
      owner: "acme",
      ownerType: "Organization",
      permissions: FULL_APP_PERMISSIONS,
    });
    const resealed = await sealCredential(Option.fromUndefinedOr(process.env["CONNECTION_KEY"]), strippedCustomBlob, JSON.stringify(["org", "github"]));
    if (typeof resealed === "string") throw new Error(resealed);
    await t.run(async ({ db }) => {
      for (const row of await db.query("connections").withIndex("by_creation_time").take(256)) {
        if (String(row._id) === validCustom.connection) {
          await db.patch(row._id, { sealed: resealed.sealed, keyVersion: resealed.keyVersion });
        }
      }
    });

    // connection:issue MUST refuse without touching GitHub (never signing with GITHUB_APP_PRIVATE_KEY).
    github.seen = [];
    const refusedIssue = await run("connection:issue", {
      connection: validCustom.connection,
      organization: "org",
      grant: { resourceType: "repository", instance: "acme/site", permission: "read" },
      job: {
        repository: { id: String(repo.id), owner: "acme", name: "site" },
        step: "build",
        environment: "latest",
        idToken: JSON.parse("null"),
      },
    });
    expect(refusedIssue).toEqual({
      status: "refused",
      reason: "Custom GitHub App connection is missing its own private key (.pem); it cannot fall back to Jive's GitHub App key.",
    });
    expect(github.seen).toEqual([]);

    // Near-expiry automatic refresh MUST also fail closed without touching GitHub!
    await t.run(async ({ db }) => {
      for (const row of await db.query("connections").withIndex("by_creation_time").take(256)) {
        if (String(row._id) === validCustom.connection) {
          await db.patch(row._id, { expiresAt: Date.now() + 1_000 });
        }
      }
    });
    github.seen = [];
    const refusedRefreshRead = await run("repositories:get", {
      connection: validCustom.connection,
      organization: "org",
      id: "acme/site",
    });
    expect(refusedRefreshRead).toMatchObject({ status: "refused" });
    expect(github.seen).toEqual([]);
  });
});

describe("gitHubSystem.issue for jive-app scoped installation tokens", () => {
  let github: FakeGitHub;
  let maybeConfig: Option.Option<GitHubAppConfig>;
  let system: ReturnType<typeof gitHubSystem>;

  const appToken: GitHubAppInstallationToken = {
    kind: "github-app",
    accessToken: "ghs_connection-owned-token",
    maybeRefreshToken: Option.none(),
    installationId: 777,
    appId: GITHUB_APP_DEFAULT_ID,
    owner: "acme",
    ownerType: "Organization",
    maybeAppMode: Option.some("jive-app"),
    maybePrivateKeyPem: Option.none(),
    maybeWebhookSecret: Option.none(),
  };
  const oauthToken = { accessToken: "gho_personal-token", maybeRefreshToken: Option.none() };

  const ask = <A>(effect: Effect.Effect<A, unknown>): Promise<A> => Effect.runPromise(effect);

  beforeEach(() => {
    github = new FakeGitHub();
    github.maybeAppPublicKey = Option.some(publicKey);
    github.tokens.add(appToken.accessToken);
    github.installationTokens.set(appToken.accessToken, appToken.installationId);
    github.installations.push({
      id: appToken.installationId,
      owner: "acme",
      ownerType: "Organization",
      permissions: FULL_APP_PERMISSIONS,
      maybeSuspendedAt: Option.none(),
    });
    maybeConfig = Option.some({ appId: GITHUB_APP_DEFAULT_ID, privateKey: pkcs1Pem });
    system = gitHubSystem(
      () => ({ api: github.address, web: github.address }),
      () => maybeConfig,
    );
  });

  afterEach(() => github.stop());

  test("refuses personal-account OAuth tokens with NO_NARROWER_CREDENTIAL without calling GitHub", async () => {
    const answer = await ask(
      system.issue({
        token: oauthToken,
        reach: ["acme"],
        grant: { resourceType: "organization", instance: "acme", permission: "administer" },
      }),
    );
    expect(answer).toEqual({ status: "refused", reason: NO_NARROWER_CREDENTIAL });
    expect(github.seen).toEqual([]);
  });

  test("returns unavailable when GITHUB_APP_PRIVATE_KEY is not configured", async () => {
    maybeConfig = Option.none();
    const answer = await ask(
      system.issue({
        token: appToken,
        reach: ["acme"],
        grant: { resourceType: "repository", instance: "acme/site", permission: "read" },
      }),
    );
    expect(answer).toEqual({
      status: "unavailable",
      reason: "GITHUB_APP_PRIVATE_KEY is not configured for this GitHub connector.",
    });
    expect(github.seen).toEqual([]);
  });

  test("mints narrowed org token for organization:administer without repositories key, and refuses wrong org or out-of-reach", async () => {
    const before = Date.now();
    const answer = await ask(
      system.issue({
        token: appToken,
        reach: ["acme"],
        grant: { resourceType: "organization", instance: "Acme", permission: "administer" },
      }),
    );
    expect(answer.status).toBe("issued");
    if (answer.status !== "issued") throw new Error("expected issued");
    expect(answer.variables).toEqual({ GITHUB_TOKEN: "ghs_installation-token-1" });
    expect(Option.getOrThrow(answer.maybeExpiresAt)).toBeGreaterThanOrEqual(before + 3_500_000);
    expect(github.requests("POST")).toEqual(["/app/installations/777/access_tokens"]);
    const [requestBody] = github.bodies("POST");
    expect(requestBody).toEqual({
      permissions: {
        contents: "write",
        pull_requests: "write",
        issues: "write",
        metadata: "read",
      },
    });
    expect(Object.keys(Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Unknown))(requestBody))).toEqual(["permissions"]);

    // Wrong organization -> refused explaining installation owner.
    github.seen = [];
    const wrongOrg = await ask(
      system.issue({
        token: appToken,
        reach: ["*"],
        grant: { resourceType: "organization", instance: "other-org", permission: "administer" },
      }),
    );
    expect(wrongOrg).toEqual({
      status: "refused",
      reason: expect.stringContaining("acme"),
    });
    expect(github.seen).toEqual([]);

    // Outside connection reach -> refused without calling GitHub.
    const outOfReach = await ask(
      system.issue({
        token: appToken,
        reach: ["other-org"],
        grant: { resourceType: "organization", instance: "acme", permission: "administer" },
      }),
    );
    expect(outOfReach).toEqual({ status: "refused", reason: 'the connection doesn\'t reach "acme"' });
    expect(github.seen).toEqual([]);
  });

  test("mints single-repo read-only token for repository:read and verifies owner and reach", async () => {
    github.add({ owner: "acme", name: "site" });
    const answer = await ask(
      system.issue({
        token: appToken,
        reach: ["acme"],
        grant: { resourceType: "repository", instance: "acme/site", permission: "read" },
      }),
    );
    expect(answer).toMatchObject({
      status: "issued",
      variables: { GITHUB_TOKEN: "ghs_installation-token-1" },
    });
    expect(github.bodies("POST")).toEqual([
      {
        repositories: ["site"],
        permissions: {
          contents: "read",
          metadata: "read",
          checks: "read",
        },
      },
    ]);

    // Wrong owner -> refused without calling GitHub.
    github.seen = [];
    const wrongOwner = await ask(
      system.issue({
        token: appToken,
        reach: ["*"],
        grant: { resourceType: "repository", instance: "other/site", permission: "read" },
      }),
    );
    expect(wrongOwner).toEqual({ status: "refused", reason: expect.stringContaining("acme") });
    expect(github.seen).toEqual([]);

    // Outside reach -> refused without calling GitHub.
    const outOfReach = await ask(
      system.issue({
        token: appToken,
        reach: ["other"],
        grant: { resourceType: "repository", instance: "acme/site", permission: "read" },
      }),
    );
    expect(outOfReach).toEqual({ status: "refused", reason: 'the connection doesn\'t reach "acme"' });
    expect(github.seen).toEqual([]);
  });

  test("mints single-repo write token for repository:write-source", async () => {
    github.add({ owner: "acme", name: "site" });
    const answer = await ask(
      system.issue({
        token: appToken,
        reach: ["acme"],
        grant: { resourceType: "repository", instance: "acme/site", permission: "write-source" },
      }),
    );
    expect(answer).toMatchObject({ status: "issued", variables: { GITHUB_TOKEN: "ghs_installation-token-1" } });
    expect(github.bodies("POST")).toEqual([
      {
        repositories: ["site"],
        permissions: {
          contents: "write",
          pull_requests: "write",
          issues: "write",
          metadata: "read",
        },
      },
    ]);
  });

  test.each([
    { resourceType: "organization", instance: "acme", permission: "read" },
    { resourceType: "organization", instance: "acme", permission: "provision" },
    { resourceType: "repository", instance: "acme/site", permission: "administer" },
    { resourceType: "repository", instance: "acme/site", permission: "provision" },
    { resourceType: "pullRequest", instance: "acme/site/1", permission: "read" },
    { resourceType: "pullRequest", instance: "acme/site/1", permission: "write-source" },
    { resourceType: "pullRequest", instance: "acme/site/1", permission: "comment" },
    { resourceType: "pullRequest", instance: "acme/site/1", permission: "merge" },
    { resourceType: "site", instance: "acme/site", permission: "read" },
    { resourceType: "site", instance: "acme/site", permission: "provision" },
    { resourceType: "site", instance: "acme/site", permission: "administer" },
    { resourceType: "site", instance: "acme/site", permission: "publish" },
  ])("refuses disallowed grant $resourceType:$permission without calling GitHub", async (grant) => {
    const answer = await ask(system.issue({ token: appToken, reach: ["acme"], grant }));
    expect(answer).toMatchObject({ status: "refused" });
    expect(github.seen).toEqual([]);
  });

  test("refuses if GitHub echoes back the connection's own access token and marks SignInExpired if installation is gone", async () => {
    github.maybeNextInstallationToken = Option.some(appToken.accessToken);
    const leaked = await Effect.runPromise(
      Effect.result(
        system.issue({
          token: appToken,
          reach: ["acme"],
          grant: { resourceType: "repository", instance: "acme/site", permission: "read" },
        }),
      ),
    );
    expect(Result.isFailure(leaked)).toBe(true);

    github.installations = [];
    const gone = await Effect.runPromise(
      Effect.result(
        system.issue({
          token: appToken,
          reach: ["acme"],
          grant: { resourceType: "repository", instance: "acme/site", permission: "read" },
        }),
      ),
    );
    expect(Result.isFailure(gone)).toBe(true);
    if (Result.isFailure(gone)) {
      expect(gone.failure._tag).toBe("SignInExpired");
    }
  });

  test("custom-app refresh and issue fail closed when privateKeyPem is missing despite GITHUB_APP_PRIVATE_KEY", async () => {
    const customAppMissingKey: GitHubAppInstallationToken = {
      kind: "github-app",
      accessToken: "ghs_custom-token-no-key",
      maybeRefreshToken: Option.none(),
      installationId: appToken.installationId,
      appId: GITHUB_APP_DEFAULT_ID,
      owner: "acme",
      ownerType: "Organization",
      maybeAppMode: Option.some("custom-app"),
      maybePrivateKeyPem: Option.none(),
      maybeWebhookSecret: Option.none(),
    };
    const legacyCustomAppMissingKey: GitHubAppInstallationToken = {
      kind: "github-app",
      accessToken: "ghs_legacy-custom-token-no-key",
      maybeRefreshToken: Option.none(),
      installationId: appToken.installationId,
      appId: "999111",
      owner: "acme",
      ownerType: "Organization",
      maybeAppMode: Option.none(),
      maybePrivateKeyPem: Option.none(),
      maybeWebhookSecret: Option.none(),
    };

    for (const token of [customAppMissingKey, legacyCustomAppMissingKey]) {
      github.seen = [];
      const answer = await ask(
        system.issue({
          token,
          reach: ["acme"],
          grant: { resourceType: "repository", instance: "acme/site", permission: "read" },
        }),
      );
      expect(answer).toEqual({
        status: "refused",
        reason: "Custom GitHub App connection is missing its own private key (.pem); it cannot fall back to Jive's GitHub App key.",
      });
      expect(github.seen).toEqual([]);
    }

    for (const blob of [
      JSON.stringify({
        kind: "github-app",
        appMode: "custom-app",
        accessToken: "ghs_custom-token-no-key",
        installationId: appToken.installationId,
        appId: GITHUB_APP_DEFAULT_ID,
        owner: "acme",
        ownerType: "Organization",
        permissions: FULL_APP_PERMISSIONS,
      }),
      JSON.stringify({
        kind: "github-app",
        accessToken: "ghs_legacy-custom-token-no-key",
        installationId: appToken.installationId,
        appId: "999111",
        owner: "acme",
        ownerType: "Organization",
        permissions: FULL_APP_PERMISSIONS,
      }),
    ]) {
      github.seen = [];
      const refreshed = await Effect.runPromise(Effect.result(system.refresh({ blob })));
      expect(Result.isFailure(refreshed)).toBe(true);
      expect(github.seen).toEqual([]);
    }
  });
});
