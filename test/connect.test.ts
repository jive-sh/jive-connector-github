import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { Effect, Result } from "effect";
import type { ConnectFailed, ConnectHost, ConnectPage } from "jive-abstract-connector";
import { githubIdentity } from "../src/client/index";
import connect from "../src/connect/index";

const VERIFIER = "verifier-".padEnd(43, "x");

/** The extension, as far as this code uses it: it opens one page, and GitHub then sends the browser somewhere. */
const host = (redirect: (opened: URL) => string, options: { readonly kind?: "extension" | "app"; readonly random?: ReadonlyArray<string> } = {}) => {
  const opened: Array<URL> = [];
  const filled: Array<unknown> = [];
  const random = [...(options.random ?? ["state-value", VERIFIER])];
  const page: ConnectPage = {
    redirectTo: (match) => {
      const url = new URL(redirect(opened[0]!));
      return match(url) ? Effect.succeed(url) : Effect.fail({ _tag: "ConnectFailed", reason: "never came back" } satisfies ConnectFailed);
    },
    fill: (fields) => Effect.sync(() => { filled.push(fields); }),
    read: () => Effect.succeed(""),
  };
  const value: ConnectHost = {
    kind: options.kind ?? "extension",
    canReadPages: true,
    open: (url) => Effect.sync(() => { opened.push(new URL(url)); return page; }),
    random: () => Effect.sync(() => random.shift() ?? ""),
  };
  return { value, opened, filled };
};
const run = async (value: ConnectHost) => {
  const result = await Effect.runPromise(Effect.result(connect.run(value)));
  return Result.isSuccess(result) ? { credential: result.success } : { failure: result.failure.reason };
};
const answered = (opened: URL, parameters: Readonly<Record<string, string>>) => `${opened.searchParams.get("redirect_uri")}?${new URLSearchParams(parameters)}`;

describe("the GitHub sign-in page", () => {
  test("declares the extension redirect flow and the app device flow", () => {
    expect(githubIdentity).toMatchObject({
      system: "github", name: "GitHub", connectHosts: [...connect.hosts, "app"],
      signIn: { _tag: "Offered", declaration: { inputs: [], steps: [{ kind: "device-code" }, { kind: "done" }] } },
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
    const page = opened[0]!;
    expect(page.origin + page.pathname).toBe("https://github.com/login/oauth/authorize");
    const { redirect_uri, ...rest } = Object.fromEntries(page.searchParams);
    expect(rest).toEqual({
      client_id: "178c6fc778ccc68e1d6a",
      scope: "repo read:org offline_access",
      state: "state-value",
      code_challenge: createHash("sha256").update(VERIFIER).digest("base64url"),
      code_challenge_method: "S256",
      prompt: "select_account",
      allow_signup: "false",
    });
    expect(redirect_uri).toBe("http://127.0.0.1:51739/callback");
  });

  test("brings back the one-time code with its verifier, and no token", async () => {
    const { value, opened, filled } = host((page) => answered(page, { code: "the-code", state: "state-value" }));
    const { credential } = await run(value);
    expect(JSON.parse(credential!.blob)).toEqual({ code: "the-code", codeVerifier: VERIFIER, redirectUri: opened[0]!.searchParams.get("redirect_uri") });
    expect(filled).toEqual([]);
  });

  test("requests only read:org when the extension selects organizations", async () => {
    const { value, opened } = host((page) => answered(page, { code: "c", state: "state-value" }));
    await Effect.runPromise(connect.run(value, [{ provider: "git-host", resourceType: "organization" }]));
    expect(opened[0]?.searchParams.get("scope")).toBe("read:org offline_access");
  });

  test.each<{ readonly name: string; readonly answer: Readonly<Record<string, string>>; readonly reason: string }>([
    { name: "another sign-in's state", answer: { code: "c", state: "other" }, reason: "isn't for this sign-in" },
    { name: "no state", answer: { code: "c" }, reason: "isn't for this sign-in" },
    { name: "a decline", answer: { error: "access_denied", state: "state-value" }, reason: "declined" },
    { name: "another refusal", answer: { error: "application_suspended", state: "state-value" }, reason: "application_suspended" },
    { name: "no code", answer: { state: "state-value" }, reason: "no code" },
  ])("stops on $name", async ({ answer, reason }) => {
    const { value } = host((page) => answered(page, answer));
    expect((await run(value)).failure).toContain(reason);
  });

  test.each([
    { name: "another port", address: "http://127.0.0.1:1/callback?code=c&state=state-value" },
    { name: "another host", address: "http://127.0.0.1.example.com/callback?code=c&state=state-value" },
    { name: "another path", address: "" },
  ])("takes no code from $name", async ({ address }) => {
    const { value } = host((page) => address === "" ? `${new URL(page.searchParams.get("redirect_uri")!).origin}/other?code=c&state=state-value` : address);
    expect((await run(value)).failure).toBe("never came back");
  });

  test.each([
    { name: "too short", random: ["state-value", "short"] },
    { name: "empty", random: [] },
    { name: "the same as the state", random: [VERIFIER, VERIFIER] },
  ])("stops, opening nothing, when the verifier is $name", async ({ random }) => {
    const { value, opened } = host(() => "", { random });
    expect((await run(value)).failure).toContain("random");
    expect(opened).toEqual([]);
  });

  test("stops, opening nothing, in the app, which can't read the address GitHub answers with", async () => {
    const { value, opened } = host(() => "", { kind: "app" });
    expect((await run(value)).failure).toContain("extension");
    expect(opened).toEqual([]);
  });
});
