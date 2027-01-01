import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createPrivateKey } from "node:crypto";
import { Effect, Option, Result } from "effect";
import { Base64 } from "effect/encoding";
import { GITHUB_APP_DEFAULT_ID, type GitHubAppConfig } from "../src/component/github/appAuth";
import type { GitHubAppInstallationToken } from "../src/component/github/http/interface";
import { LONGEST_SOURCE_TOKEN_MS, SOURCE_TOKEN_PERMISSIONS } from "../src/component/github/sourceToken";
import { gitHubSystem, NO_NARROWER_CREDENTIAL } from "../src/component/github/system";
import { FakeGitHub } from "./fake-github";

/**
 * `organizations.sourceToken` and `organizations.revokeToken`: the short-lived token a workflow step that runs a tool
 * speaking GitHub's own API (Renovate) gets for the organization it declared, and gives back. The organization's server
 * decides who may call them; these check what GitHub makes.
 */

const toPem = (label: string, bytes: Uint8Array): string => {
  const lines = Option.getOrElse(Option.fromNullOr(Base64.encode(bytes).match(/.{1,64}/g)), () => []);
  return `-----BEGIN ${label}-----\n${lines.join("\n")}\n-----END ${label}-----\n`;
};

let pkcs1Pem = "";
let publicKey: CryptoKey;

beforeAll(async () => {
  const keyPair = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  );
  publicKey = keyPair.publicKey;
  const pkcs8Pem = toPem("PRIVATE KEY", new Uint8Array(await crypto.subtle.exportKey("pkcs8", keyPair.privateKey)));
  const pkcs1Exported = createPrivateKey(pkcs8Pem).export({ type: "pkcs1", format: "pem" });
  pkcs1Pem = typeof pkcs1Exported === "string" ? pkcs1Exported : new TextDecoder().decode(pkcs1Exported);
});

const appToken: GitHubAppInstallationToken = {
  kind: "github-app",
  accessToken: "ghs_connectionOwnedToken0001",
  maybeRefreshToken: Option.none(),
  installationId: 777,
  appId: GITHUB_APP_DEFAULT_ID,
  owner: "acme",
  ownerType: "Organization",
  maybePrivateKeyPem: Option.none(),
  maybeWebhookSecret: Option.none(),
};
const oauthToken = { accessToken: "gho_personal-token", maybeRefreshToken: Option.none() };
const BOT = "helper-app[bot]";
/** An installation token as GitHub writes one: `ghs_` and 36 letters and digits. */
const LIKE_GITHUB = `ghs_${"A1b2C3".repeat(6)}`;

describe("organizations.sourceToken and revokeToken", () => {
  let github: FakeGitHub;
  let maybeConfig: Option.Option<GitHubAppConfig>;
  let system: ReturnType<typeof gitHubSystem>;

  const ask = <A>(effect: Effect.Effect<A, unknown>): Promise<A> => Effect.runPromise(effect);
  const issue = (input: { readonly id: string; readonly reach: ReadonlyArray<string> }) =>
    system.resources.organization.sourceToken({ token: appToken, ...input });

  beforeEach(() => {
    github = new FakeGitHub();
    github.maybeAppPublicKey = Option.some(publicKey);
    github.tokens.add(appToken.accessToken);
    github.installationTokens.set(appToken.accessToken, appToken.installationId);
    github.installations.push({
      id: appToken.installationId,
      owner: "acme",
      ownerType: "Organization",
      permissions: { contents: "write", issues: "write", metadata: "read", pull_requests: "write" },
      maybeSuspendedAt: Option.none(),
    });
    github.installationAppMeta.set(appToken.installationId, { appId: GITHUB_APP_DEFAULT_ID, appSlug: "helper-app" });
    github.users.add(BOT);
    maybeConfig = Option.some({ appId: GITHUB_APP_DEFAULT_ID, privateKey: pkcs1Pem });
    system = gitHubSystem(
      () => ({ api: github.address, web: github.address }),
      () => maybeConfig,
    );
  });

  afterEach(() => github.stop());

  test("mints a token for every repository of the organization, with only the source permissions, good for at most an hour", async () => {
    const before = Date.now();
    const answer = await ask(issue({ id: "acme", reach: ["acme"] }));
    if (answer.status !== "issued") throw new Error(`expected a token, got ${JSON.stringify(answer)}`);
    expect(answer.token).toMatch(/^ghs_/);
    expect(answer.token).not.toBe(appToken.accessToken);
    expect(answer.expiresAt).toBeGreaterThan(before);
    expect(answer.expiresAt).toBeLessThanOrEqual(Date.now() + LONGEST_SOURCE_TOKEN_MS);
    expect(answer.account).toEqual({ login: BOT, email: `99+${BOT}@users.noreply.github.com` });
    expect(github.requests("POST")).toEqual(["/app/installations/777/access_tokens"]);
    // No `repositories`: the installation's repositories in the organization, and no permission beyond source work.
    expect(github.bodies("POST")).toEqual([{ permissions: SOURCE_TOKEN_PERMISSIONS }]);
    expect(SOURCE_TOKEN_PERMISSIONS).toEqual({ contents: "write", pull_requests: "write", issues: "write", metadata: "read" });
  });

  test("finds the organization by its numeric GitHub id as well as its name", async () => {
    const answer = await ask(issue({ id: "84", reach: ["acme"] }));
    expect(answer.status).toBe("issued");
  });

  test("a token GitHub makes to live past an hour is revoked and refused", async () => {
    github.installationTokenTtlMs = 2 * LONGEST_SOURCE_TOKEN_MS;
    const answer = await ask(issue({ id: "acme", reach: ["acme"] }));
    expect(answer).toEqual({ status: "refused", reason: "GitHub gave a token that lives longer than an hour, so it was revoked" });
    expect(github.ended).toEqual(["ghs_installation-token-1"]);
    expect(JSON.stringify(answer)).not.toContain("ghs_installation-token-1");
  });

  test.each([
    { name: "a personal OAuth sign-in, which makes no narrower credential", token: oauthToken, id: "acme", reach: ["acme"] },
    { name: "an organization outside the installation", token: appToken, id: "freebies", reach: ["*"] },
  ])("refuses $name and mints nothing", async ({ token, id, reach }) => {
    const answer = await ask(system.resources.organization.sourceToken({ token, id, reach }));
    expect(answer.status).toBe("refused");
    expect(github.requests("POST")).toEqual([]);
    if (token === oauthToken) expect(answer).toEqual({ status: "refused", reason: NO_NARROWER_CREDENTIAL });
  });

  test("answers missing for an organization GitHub doesn't have", async () => {
    expect(await ask(issue({ id: "nobody-here", reach: ["*"] }))).toEqual({ status: "missing" });
    expect(github.requests("POST")).toEqual([]);
  });

  test("refuses when no GitHub App key is configured, without calling GitHub", async () => {
    maybeConfig = Option.none();
    expect(await ask(issue({ id: "acme", reach: ["acme"] }))).toMatchObject({ status: "refused" });
    expect(github.seen).toEqual([]);
  });

  test("revokeToken ends the token it is given, and a token already ended answers revoked too", async () => {
    github.maybeNextInstallationToken = Option.some(LIKE_GITHUB);
    const issued = await ask(issue({ id: "acme", reach: ["acme"] }));
    if (issued.status !== "issued") throw new Error("expected a token");
    const revoke = () => ask(system.resources.organization.revokeToken({ token: appToken, accessToken: issued.token }));
    expect(await revoke()).toEqual({ status: "revoked" });
    expect(github.ended).toEqual([issued.token]);
    expect(await revoke()).toEqual({ status: "revoked" });
    // The connection's own token still works.
    expect(github.installationTokens.has(appToken.accessToken)).toBe(true);
  });

  test.each([
    { name: "the connection's own token", accessToken: appToken.accessToken },
    { name: "text that is no installation token", accessToken: "ghs_short" },
    { name: "a header injection", accessToken: "ghs_aaaaaaaaaaaaaaaaaaaa\r\nx: y" },
  ])("revokeToken refuses $name and sends nothing to GitHub", async ({ accessToken }) => {
    const answer = await ask(system.resources.organization.revokeToken({ token: appToken, accessToken }));
    expect(answer.status).toBe("refused");
    expect(github.requests("DELETE")).toEqual([]);
    expect(JSON.stringify(answer)).not.toContain(appToken.accessToken);
  });

  test("a failed revocation fails without the token in its words", async () => {
    github.maybeNextInstallationToken = Option.some(LIKE_GITHUB);
    const issued = await ask(issue({ id: "acme", reach: ["acme"] }));
    if (issued.status !== "issued") throw new Error("expected a token");
    github.maybeRevocationAnswer = Option.some(() => Response.json({ message: "Server Error" }, { status: 500 }));
    const result = await Effect.runPromise(
      Effect.result(system.resources.organization.revokeToken({ token: appToken, accessToken: issued.token })),
    );
    expect(Result.isFailure(result)).toBe(true);
    expect(JSON.stringify(result)).not.toContain(issued.token);
  });
});
