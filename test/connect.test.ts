import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { Array as Arr, Effect, Option, Result } from "effect";
import type { ConnectFailed, ConnectHost, ConnectPage } from "jive-abstract-connector";
import { githubIdentity } from "../src/client/index";
import connect from "../src/connect/index";

const VERIFIER = "verifier-".padEnd(43, "x");

const onlyPage = (opened: ReadonlyArray<URL>): URL => Option.getOrThrow(Arr.head(opened));
const redirectOf = (opened: URL): string => Option.getOrThrow(Option.fromNullOr(opened.searchParams.get("redirect_uri")));

/** The extension, as far as this code uses it: it opens one page, and GitHub then sends the browser somewhere. */
const host = (redirect: (opened: URL) => string, kind: "extension" | "app" = "extension", given: ReadonlyArray<string> = ["state-value", VERIFIER]) => {
  const opened: Array<URL> = [];
  const filled: Array<unknown> = [];
  const random = [...given];
  const page: ConnectPage = {
    redirectTo: (match) => {
      const url = new URL(redirect(onlyPage(opened)));
      return match(url) ? Effect.succeed(url) : Effect.fail({ _tag: "ConnectFailed", reason: "never came back" } satisfies ConnectFailed);
    },
    fill: (fields) =>
      Effect.sync(() => {
        filled.push(fields);
      }),
    read: () => Effect.succeed(""),
  };
  const value: ConnectHost = {
    kind,
    canReadPages: true,
    open: (url) =>
      Effect.sync(() => {
        opened.push(new URL(url));
        return page;
      }),
    random: () => Effect.sync(() => Option.getOrElse(Option.fromUndefinedOr(random.shift()), () => "")),
  };
  return { value, opened, filled };
};
const run = async (value: ConnectHost) => {
  const result = await Effect.runPromise(Effect.result(connect.run(value)));
  return Result.mapError(result, ({ reason }) => reason);
};
const answered = (opened: URL, parameters: Readonly<Record<string, string>>) => `${redirectOf(opened)}?${new URLSearchParams(parameters).toString()}`;

describe("the GitHub sign-in page", () => {
  test("declares the extension redirect flow, all three connection options, and secret-free webhookIngress", () => {
    expect(githubIdentity).toMatchObject({
      system: "github",
      name: "GitHub",
      connectHosts: [...connect.hosts, "app"],
      signIn: {
        _tag: "Options",
        options: [
          {
            id: "individual-account",
            label: "Individual account",
            canonicalType: "personal",
            declaration: { signInHost: "github.com", inputs: [], steps: [{ kind: "device-code" }, { kind: "done" }] },
          },
          {
            id: "custom-app",
            label: "Custom GitHub App",
            canonicalType: "custom-app",
            declaration: {
              instructions: expect.stringContaining("{{webhookUrl}}"),
              inputs: [
                { name: "appId", input: { _tag: "FreeText" }, label: "GitHub App ID" },
                { name: "installationId", input: { _tag: "FreeText" }, label: "Installation ID" },
                { name: "privateKey", input: { _tag: "FreeText" }, label: "Private key (.pem)", secret: true, file: true, multiline: true },
                { name: "webhookSecret", input: { _tag: "FreeText" }, label: "Webhook secret", optional: true, secret: true },
              ],
              steps: [{ kind: "done" }],
            },
          },
          {
            id: "jive-app",
            label: "Jive GitHub App",
            canonicalType: "app",
            declaration: {
              signInHost: "github.com",
              deviceCodeHasUserCode: false,
              inputs: [{ name: "organization", input: { _tag: "FreeText" } }],
              steps: [{ kind: "device-code" }, { kind: "done" }],
            },
          },
        ],
      },
      webhookIngress: {
        connector: "github",
        edgeVerify: [
          {
            kind: "ip-allowlist-feed",
            url: "https://api.github.com/meta",
            jsonPath: ["hooks"],
            refreshIntervalSeconds: 3600,
          },
        ],
        handshake: { kind: "header-equals-ok", header: "x-github-event", value: "ping" },
        routingKey: { from: "jsonPath", path: ["installation", "id"] },
        deliveryId: { from: "header", name: "x-github-delivery" },
        maxBodyBytes: 1_048_576,
      },
    });
  });

  test("declares the GitHub Actions issuer and signed pipeline claims", () => {
    expect(githubIdentity.pipelineIdentity).toEqual({
      issuer: "https://token.actions.githubusercontent.com",
      jwksUrl: "https://token.actions.githubusercontent.com/.well-known/jwks",
      claims: {
        repository: "repository",
        repositoryId: "repository_id",
        repositoryOwnerId: "repository_owner_id",
        workflowRef: "workflow_ref",
        jobWorkflowRef: "job_workflow_ref",
        ref: "ref",
        refProtected: "ref_protected",
        eventName: "event_name",
        runnerEnvironment: "runner_environment",
        environment: "environment",
      },
    });
  });

  test("asks for repo and read:org and an expiring token, as the GitHub CLI, with PKCE, state and the account picker", async () => {
    const { value, opened } = host((page) => answered(page, { code: "c", state: "state-value" }));
    await run(value);
    expect(opened.length).toBe(1);
    const page = onlyPage(opened);
    expect(page.origin + page.pathname).toBe("https://github.com/login/oauth/authorize");
    expect(Object.fromEntries(page.searchParams)).toEqual({
      redirect_uri: "http://127.0.0.1:51739/callback",
      client_id: "178c6fc778ccc68e1d6a",
      scope: "repo read:org offline_access",
      state: "state-value",
      code_challenge: createHash("sha256").update(VERIFIER).digest("base64url"),
      code_challenge_method: "S256",
      prompt: "select_account",
      allow_signup: "false",
    });
  });

  test("brings back the one-time code with its verifier, and no token", async () => {
    const { value, opened, filled } = host((page) => answered(page, { code: "the-code", state: "state-value" }));
    const { blob } = Result.getOrThrow(await run(value));
    expect(blob).toBe(JSON.stringify({ code: "the-code", codeVerifier: VERIFIER, redirectUri: redirectOf(onlyPage(opened)) }));
    expect(filled).toEqual([]);
  });

  test("requests only read:org when the extension selects organizations", async () => {
    const { value, opened } = host((page) => answered(page, { code: "c", state: "state-value" }));
    await Effect.runPromise(connect.run(value, [{ provider: "git-host", resourceType: "organization" }]));
    expect(onlyPage(opened).searchParams.getAll("scope")).toEqual(["read:org offline_access"]);
  });

  test.each<{ readonly name: string; readonly answer: Readonly<Record<string, string>>; readonly reason: string }>([
    { name: "another sign-in's state", answer: { code: "c", state: "other" }, reason: "isn't for this sign-in" },
    { name: "no state", answer: { code: "c" }, reason: "isn't for this sign-in" },
    { name: "a decline", answer: { error: "access_denied", state: "state-value" }, reason: "declined" },
    { name: "another refusal", answer: { error: "application_suspended", state: "state-value" }, reason: "application_suspended" },
    { name: "no code", answer: { state: "state-value" }, reason: "no code" },
    { name: "an empty code", answer: { code: "", state: "state-value" }, reason: "no code" },
  ])("stops on $name", async ({ answer, reason }) => {
    const { value } = host((page) => answered(page, answer));
    expect(await run(value)).toEqual(Result.fail(expect.stringContaining(reason)));
  });

  test.each([
    { name: "another port", address: "http://127.0.0.1:1/callback?code=c&state=state-value" },
    { name: "another host", address: "http://127.0.0.1.example.com/callback?code=c&state=state-value" },
    { name: "another path", address: "" },
  ])("takes no code from $name", async ({ address }) => {
    const { value } = host((page) => (address === "" ? `${new URL(redirectOf(page)).origin}/other?code=c&state=state-value` : address));
    expect(await run(value)).toEqual(Result.fail("never came back"));
  });

  test.each([
    { name: "too short", random: ["state-value", "short"] },
    { name: "empty", random: [] },
    { name: "the same as the state", random: [VERIFIER, VERIFIER] },
  ])("stops, opening nothing, when the verifier is $name", async ({ random }) => {
    const { value, opened } = host(() => "", "extension", random);
    expect(await run(value)).toEqual(Result.fail(expect.stringContaining("random")));
    expect(opened).toEqual([]);
  });

  test("stops, opening nothing, in the app, which can't read the address GitHub answers with", async () => {
    const { value, opened } = host(() => "", "app");
    expect(await run(value)).toEqual(Result.fail(expect.stringContaining("extension")));
    expect(opened).toEqual([]);
  });
});
