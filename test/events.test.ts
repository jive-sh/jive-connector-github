import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHmac, generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { convexTest, type TestConvex } from "convex-test";
import { makeFunctionReference } from "convex/server";
import { Effect, Option, Result, Schema } from "effect";
import { validateWebhookIngressDescriptor } from "jive-abstract-connector";
import { GITHUB_APP_OPTION_ID, GITHUB_CUSTOM_APP_OPTION_ID, githubIdentity } from "../src/client/index";
import { EVERY_RESOURCE_TYPE } from "../src/component/github/credential";
import { readWebhookSecretsFromEnv, verifyGitHubWebhookSignature } from "../src/component/github/webhooks";
import schema from "../src/component/schema";
import { CODE, FakeGitHub, REDIRECT, VERIFIER } from "./fake-github";

/**
 * Inbound GitHub event tests covering:
 * - Secret-free `webhookIngress` contract on `githubIdentity` and emitted `dist/package/package.json` manifest
 * - `events:receive` HMAC-SHA256 `X-Hub-Signature-256` verification, ping/unhandled ignoring, and `pull_request` normalization
 * - `events:poll` conditional-ETag `If-None-Match` polling (`304 Not Modified` and `200 OK` cursor advancement)
 */

const modules = {
  "/convex/_generated/api.js": async () => ({}),
  "/convex/connection.ts": () => import("../src/component/connection"),
  "/convex/deviceSignIn.ts": () => import("../src/component/deviceSignIn"),
  "/convex/events.ts": () => import("../src/component/events"),
  "/convex/organizations.ts": () => import("../src/component/organizations"),
  "/convex/pullRequests.ts": () => import("../src/component/pullRequests"),
  "/convex/repositories.ts": () => import("../src/component/repositories"),
  "/convex/sites.ts": () => import("../src/component/sites"),
};

const ENVIRONMENT = [
  "CONNECTION_KEY",
  "GITHUB_API_URL",
  "GITHUB_WEB_URL",
  "GITHUB_APP_ID",
  "GITHUB_APP_PRIVATE_KEY",
  "GITHUB_WEBHOOK_SECRET",
  "GITHUB_WEBHOOK_SECRET_PREVIOUS",
] as const;
const savedEnv = ENVIRONMENT.map((name) => ({ name, maybeValue: Option.fromUndefinedOr(process.env[name]) }));
const BROUGHT = JSON.stringify({ code: CODE, codeVerifier: VERIFIER, redirectUri: REDIRECT });
const WEBHOOK_SECRET = "whsec_test_github_secret_12345";

const signWebhook = (body: string, secret = WEBHOOK_SECRET): string => `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;

const pullRequestWebhookBody = (action: string, overrides: Readonly<Record<string, unknown>> = {}, installationId = 9001): string =>
  JSON.stringify({
    action,
    installation: { id: installationId },
    repository: { full_name: "Acme/Site" },
    pull_request: {
      number: 42,
      title: "Bump effect to 4.1.7",
      html_url: "https://github.com/Acme/Site/pull/42",
      draft: false,
      created_at: "2026-12-30T19:00:00Z",
      updated_at: "2026-12-30T19:05:00Z",
      user: { login: "renovate[bot]" },
      base: { ref: "main" },
      head: { ref: "renovate/effect-4.x", sha: "a".repeat(40) },
      labels: [{ name: "dependencies" }, { name: "automated" }],
      ...overrides,
    },
  });

const pullRequestApiEvent = (input: {
  readonly id: string;
  readonly action: string;
  readonly prNumber: number;
  readonly title: string;
  readonly headSha: string;
  readonly createdAt: string;
  readonly draft: boolean;
}) => ({
  id: input.id,
  type: "PullRequestEvent",
  created_at: input.createdAt,
  repo: { name: "Acme/Site" },
  actor: { login: "renovate[bot]" },
  payload: {
    action: input.action,
    pull_request: {
      number: input.prNumber,
      title: input.title,
      html_url: `https://github.com/Acme/Site/pull/${input.prNumber}`,
      draft: input.draft,
      created_at: input.createdAt,
      updated_at: input.createdAt,
      user: { login: "renovate[bot]" },
      base: { ref: "main" },
      head: { ref: `pr-${input.prNumber}`, sha: input.headSha },
      labels: [{ name: "dependencies" }],
    },
  },
});

afterAll(() => {
  for (const { name, maybeValue } of savedEnv) {
    delete process.env[name];
    if (Option.isSome(maybeValue)) process.env[name] = maybeValue.value;
  }
});

describe("secret-free webhookIngress manifest", () => {
  test("githubIdentity.webhookIngress passes WebhookIngressDescriptorSchema validation with zero secrets", () => {
    const validated = validateWebhookIngressDescriptor(githubIdentity.webhookIngress);
    expect(Result.isSuccess(validated)).toBe(true);
    if (Result.isSuccess(validated)) {
      expect(validated.success).toEqual({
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
      });
    }
  });

  test("dist/package/package.json emits validated jive.connector.webhookIngress and GITHUB_WEBHOOK_SECRET env var", () => {
    const builtPackagePath = resolve(import.meta.dir, "..", "dist", "package", "package.json");
    const manifest = Schema.decodeUnknownSync(
      Schema.fromJsonString(
        Schema.Struct({
          jive: Schema.Struct({
            connector: Schema.Struct({
              identity: Schema.String,
              component: Schema.String,
              environment: Schema.Array(Schema.String),
              webhookIngress: Schema.Unknown,
            }),
          }),
        }),
      ),
    )(readFileSync(builtPackagePath, "utf8"));

    expect(manifest.jive.connector.identity).toBe("githubIdentity");
    expect(manifest.jive.connector.component).toBe("github");
    expect(manifest.jive.connector.environment).toContain("GITHUB_WEBHOOK_SECRET");
    expect(manifest.jive.connector.environment).toContain("GITHUB_WEBHOOK_SECRET_PREVIOUS");
    const validated = validateWebhookIngressDescriptor(manifest.jive.connector.webhookIngress);
    expect(Result.isSuccess(validated)).toBe(true);
    if (Result.isSuccess(validated)) {
      expect(validated.success).toEqual(githubIdentity.webhookIngress);
    }
  });
});

describe("events:receive and events:poll on the GitHub Convex component", () => {
  let github: FakeGitHub;
  let t: TestConvex<typeof schema>;
  let connection: string;

  const run = (name: string, args: Readonly<Record<string, unknown>>): Promise<unknown> => t.action(makeFunctionReference<"action">(name), args);
  const ask = (name: string, args: Readonly<Record<string, unknown>>): Promise<unknown> => t.query(makeFunctionReference<"query">(name), args);
  const connected = Schema.decodeUnknownSync(Schema.Struct({ status: Schema.Literal("connected"), connection: Schema.String }));

  beforeEach(async () => {
    github = new FakeGitHub();
    process.env["CONNECTION_KEY"] = `1:${btoa(String.fromCharCode(...new Uint8Array(32).fill(11)))}`;
    process.env["GITHUB_API_URL"] = github.address;
    process.env["GITHUB_WEB_URL"] = github.address;
    delete process.env["GITHUB_WEBHOOK_SECRET"];
    delete process.env["GITHUB_WEBHOOK_SECRET_PREVIOUS"];
    delete process.env["GITHUB_APP_ID"];
    delete process.env["GITHUB_APP_PRIVATE_KEY"];
    t = convexTest(schema, modules);
    const answer = await run("connection:connectShared", {
      owner: "owner",
      uses: [{ organization: "org", reach: ["acme"] }],
      blob: BROUGHT,
      requested: EVERY_RESOURCE_TYPE,
    });
    connection = connected(answer).connection;
    github.seen = [];
  });

  afterEach(() => github.stop());

  test("events:receive verifies HMAC-SHA256 and normalizes pull_request.opened and pull_request.synchronize with schema validation", async () => {
    const openedBody = pullRequestWebhookBody("opened");
    const openedReply = await run("events:receive", {
      organization: "org",
      secret: WEBHOOK_SECRET,
      headers: {
        "X-Hub-Signature-256": signWebhook(openedBody),
        "X-GitHub-Event": "pull_request",
        "X-GitHub-Delivery": "delivery-opened-1",
      },
      body: openedBody,
    });
    expect(openedReply).toEqual({
      status: "received",
      events: [
        {
          provider: "git-host",
          resourceType: "repository",
          instance: "acme/site",
          eventType: "pull_request.opened",
          eventId: "delivery-opened-1",
          occurredAt: Date.parse("2026-12-30T19:05:00Z"),
          payload: {
            repository: "Acme/Site",
            prNumber: 42,
            title: "Bump effect to 4.1.7",
            author: "renovate[bot]",
            baseBranch: "main",
            headBranch: "renovate/effect-4.x",
            headSha: "a".repeat(40),
            url: "https://github.com/Acme/Site/pull/42",
            labels: ["dependencies", "automated"],
            draft: false,
          },
        },
      ],
    });

    // Fallback to GITHUB_WEBHOOK_SECRET env var + lowercase header names + draft synchronize event.
    process.env["GITHUB_WEBHOOK_SECRET"] = WEBHOOK_SECRET;
    const syncBody = pullRequestWebhookBody("synchronize", {
      draft: true,
      head: { ref: "renovate/effect-4.x", sha: "b".repeat(40) },
      updated_at: "2026-12-30T19:15:00Z",
    });
    const syncReply = await run("events:receive", {
      organization: "org",
      headers: {
        "x-hub-signature-256": signWebhook(syncBody),
        "x-github-event": "pull_request",
        "x-github-delivery": "delivery-sync-2",
      },
      body: syncBody,
    });
    expect(syncReply).toEqual({
      status: "received",
      events: [
        {
          provider: "git-host",
          resourceType: "repository",
          instance: "acme/site",
          eventType: "pull_request.synchronize",
          eventId: "delivery-sync-2",
          occurredAt: Date.parse("2026-12-30T19:15:00Z"),
          payload: {
            repository: "Acme/Site",
            prNumber: 42,
            title: "Bump effect to 4.1.7",
            author: "renovate[bot]",
            baseBranch: "main",
            headBranch: "renovate/effect-4.x",
            headSha: "b".repeat(40),
            url: "https://github.com/Acme/Site/pull/42",
            labels: ["dependencies", "automated"],
            draft: true,
          },
        },
      ],
    });
  });

  const receivePush = (body: string, delivery: string) =>
    run("events:receive", {
      organization: "org",
      secret: WEBHOOK_SECRET,
      headers: { "x-hub-signature-256": signWebhook(body), "x-github-event": "push", "x-github-delivery": delivery },
      body,
    });
  const pushOf = (payload: Readonly<Record<string, unknown>>, eventId: string, occurredAt: number) => ({
    provider: "git-host",
    resourceType: "repository",
    instance: "acme/site",
    eventType: "push",
    eventId,
    occurredAt,
    payload,
  });

  test.each([
    {
      name: "commits pushed to a branch",
      body: { ref: "refs/heads/main", before: "a".repeat(40), after: "b".repeat(40), forced: false, deleted: false },
      expected: { branch: "main", before: "a".repeat(40), after: "b".repeat(40), forced: false, deleted: false },
    },
    {
      name: "a forced push to a branch with a slash in its name",
      body: { ref: "refs/heads/release/v2", before: "a".repeat(40), after: "c".repeat(40), forced: true, deleted: false },
      expected: { branch: "release/v2", before: "a".repeat(40), after: "c".repeat(40), forced: true, deleted: false },
    },
    {
      name: "a deleted branch",
      body: { ref: "refs/heads/old", before: "a".repeat(40), after: "0".repeat(40), forced: false, deleted: true },
      expected: { branch: "old", before: "a".repeat(40), after: "0".repeat(40), forced: false, deleted: true },
    },
  ])("events:receive normalizes a push webhook of $name into a git-host.repository push event", async ({ body, expected }) => {
    // GitHub sends `"head_commit": null` for a deleted branch, written here as the JSON text it arrives as.
    const headCommit = body.deleted ? '"head_commit":null' : '"head_commit":{"timestamp":"2026-12-31T08:00:00Z"}';
    const delivered = JSON.stringify({
      ...body,
      created: false,
      installation: { id: 9001 },
      repository: { full_name: "Acme/Site", default_branch: "main" },
    }).replace(/}$/, `,${headCommit}}`);
    expect(await receivePush(delivered, "delivery-push-1")).toEqual({
      status: "received",
      events: [
        pushOf(
          { repository: "Acme/Site", defaultBranch: "main", ...expected },
          "delivery-push-1",
          body.deleted ? expect.any(Number) : Date.parse("2026-12-31T08:00:00Z"),
        ),
      ],
    });
  });

  test("events:receive ignores a push of a tag, which moves no branch, and refuses a push payload it can't read", async () => {
    const tag = JSON.stringify({
      ref: "refs/tags/v1.0.0",
      before: "0".repeat(40),
      after: "d".repeat(40),
      forced: false,
      deleted: false,
      repository: { full_name: "Acme/Site", default_branch: "main" },
    });
    expect(await receivePush(tag, "delivery-tag")).toEqual({ status: "ignored", reason: "GitHub push of refs/tags/v1.0.0 moves no branch" });
    expect(await receivePush(JSON.stringify({ ref: "refs/heads/main" }), "delivery-bad")).toEqual({
      status: "refused",
      reason: "Invalid GitHub push webhook payload.",
    });
  });

  test("events:poll normalizes branch PushEvents, reading the default branch once and comparing commits for a forced push", async () => {
    github.add({ owner: "Acme", name: "Site" });
    const pushEvent = (id: string, ref: string, before: string, head: string) => ({
      id,
      type: "PushEvent",
      created_at: "2026-12-31T09:00:00Z",
      repo: { name: "Acme/Site" },
      payload: { repository_id: 1000, push_id: Number(id), ref, head, before },
    });
    github.compares.set(`${"1".repeat(40)}...${"2".repeat(40)}`, "ahead");
    github.compares.set(`${"2".repeat(40)}...${"3".repeat(40)}`, "diverged");
    github.orgEvents.set("acme", {
      etag: '"etag-push"',
      // Newest first, as GitHub answers: a tag, a push whose old commit is gone, a deleted branch, a new branch, a forced
      // push, a fast-forward.
      events: [
        pushEvent("60", "refs/tags/v1", "0".repeat(40), "9".repeat(40)),
        pushEvent("50", "refs/heads/main", "4".repeat(40), "5".repeat(40)),
        pushEvent("40", "refs/heads/old", "6".repeat(40), "0".repeat(40)),
        pushEvent("30", "refs/heads/feature", "0".repeat(40), "7".repeat(40)),
        pushEvent("20", "refs/heads/main", "2".repeat(40), "3".repeat(40)),
        pushEvent("10", "refs/heads/main", "1".repeat(40), "2".repeat(40)),
      ],
    });
    const polled = await run("events:poll", {
      connection,
      organization: "org",
      cursor: JSON.stringify({ owner: "acme" }),
    });
    const at = Date.parse("2026-12-31T09:00:00Z");
    const payload = (branch: string, before: string, after: string, forced: boolean, deleted: boolean) => ({
      repository: "Acme/Site",
      branch,
      defaultBranch: "main",
      before,
      after,
      forced,
      deleted,
    });
    expect(polled).toMatchObject({
      status: "polled",
      events: [
        pushOf(payload("main", "1".repeat(40), "2".repeat(40), false, false), "gh-event:10", at),
        pushOf(payload("main", "2".repeat(40), "3".repeat(40), true, false), "gh-event:20", at),
        pushOf(payload("feature", "0".repeat(40), "7".repeat(40), false, false), "gh-event:30", at),
        pushOf(payload("old", "6".repeat(40), "0".repeat(40), false, true), "gh-event:40", at),
        pushOf(payload("main", "4".repeat(40), "5".repeat(40), true, false), "gh-event:50", at),
      ],
    });
    // One read of the repository for its default branch, and a compare only for the three pushes that have two commits.
    const reads = github.seen.map(({ path }) => path);
    expect(reads.filter((path) => path === "/repos/Acme/Site")).toHaveLength(1);
    expect(reads.filter((path) => path.includes("/compare/"))).toHaveLength(3);
  });

  const pushApiEvent = (id: string, repository: string, before: string, head: string) => ({
    id,
    type: "PushEvent",
    created_at: "2026-12-31T10:00:00Z",
    repo: { name: repository },
    payload: { repository_id: 1000, push_id: Number(id), ref: "refs/heads/main", head, before },
  });
  const organization = "org";

  test.each([
    { name: "a repository that was deleted (404)", repository: "Acme/Gone", refusal: Option.none<{ status: number; message: string }>() },
    {
      name: "a repository this connection may no longer read (403)",
      repository: "Acme/Site",
      refusal: Option.some({ status: 403, message: "Resource not accessible by integration" }),
    },
  ])("events:poll leaves out a push to $name, and still delivers the events after it", async ({ repository, refusal }) => {
    github.add({ owner: "Acme", name: "Site" });
    github.maybeRepositoryRefusal = refusal;
    github.orgEvents.set("acme", {
      etag: '"etag-gone"',
      events: [
        pullRequestApiEvent({
          id: "300",
          action: "opened",
          prNumber: 9,
          title: "After",
          headSha: "9".repeat(40),
          createdAt: "2026-12-31T10:05:00Z",
          draft: false,
        }),
        pushApiEvent("200", repository, "1".repeat(40), "2".repeat(40)),
      ],
    });
    const polled = await run("events:poll", { connection, organization, cursor: JSON.stringify({ owner: "acme" }) });
    expect(polled).toMatchObject({ status: "polled", events: [{ eventId: "gh-event:300", eventType: "pull_request.opened" }] });
    expect(polled).toHaveProperty("events", [expect.objectContaining({ eventId: "gh-event:300" })]);
    expect(JSON.parse(Schema.decodeUnknownSync(Schema.Struct({ nextCursor: Schema.String }))(polled).nextCursor)).toMatchObject({ lastEventId: "300" });
  });

  test.each([
    { name: "GitHub limits its rate", refusal: { status: 403, message: "API rate limit exceeded for installation ID 9001." } },
    { name: "GitHub fails", refusal: { status: 502, message: "Server Error" } },
  ])("events:poll fails, so its cursor stays and nothing is lost, when $name, and delivers the push once GitHub answers", async ({ refusal }) => {
    github.add({ owner: "Acme", name: "Site" });
    github.maybeRepositoryRefusal = Option.some(refusal);
    github.orgEvents.set("acme", { etag: '"etag-busy"', events: [pushApiEvent("400", "Acme/Site", "1".repeat(40), "2".repeat(40))] });
    github.compares.set(`${"1".repeat(40)}...${"2".repeat(40)}`, "ahead");
    const cursor = JSON.stringify({ owner: "acme" });
    expect(await run("events:poll", { connection, organization, cursor })).toMatchObject({ status: "refused" });
    github.maybeRepositoryRefusal = Option.none();
    expect(await run("events:poll", { connection, organization, cursor })).toMatchObject({
      status: "polled",
      events: [{ eventId: "gh-event:400", eventType: "push", payload: { forced: false, deleted: false } }],
    });
  });

  test("events:receive refuses missing secret, missing signature, malformed signature, or invalid HMAC without leaking the secret", async () => {
    const body = pullRequestWebhookBody("opened");

    // No secret passed and no env var.
    expect(
      await run("events:receive", {
        organization: "org",
        headers: {
          "x-hub-signature-256": signWebhook(body),
          "x-github-event": "pull_request",
          "x-github-delivery": "d-1",
        },
        body,
      }),
    ).toEqual({ status: "refused", reason: "GitHub webhook secret is not configured." });

    // Missing signature header.
    expect(
      await run("events:receive", {
        organization: "org",
        secret: WEBHOOK_SECRET,
        headers: { "x-github-event": "pull_request", "x-github-delivery": "d-2" },
        body,
      }),
    ).toEqual({ status: "refused", reason: "Missing X-Hub-Signature-256 header." });

    // Wrong signature / tampered body / malformed prefix.
    for (const badSig of ["sha256=deadbeef", signWebhook(body, "wrong-secret"), `sha1=${"0".repeat(40)}`]) {
      const reply = await run("events:receive", {
        organization: "org",
        secret: WEBHOOK_SECRET,
        headers: {
          "x-hub-signature-256": badSig,
          "x-github-event": "pull_request",
          "x-github-delivery": "d-3",
        },
        body,
      });
      expect(reply).toEqual({ status: "refused", reason: "Invalid GitHub webhook signature." });
      expect(JSON.stringify(reply)).not.toContain(WEBHOOK_SECRET);
    }

    // Even ping is refused when signature is invalid!
    const pingBody = JSON.stringify({ zen: "Keep it logically awesome." });
    expect(
      await run("events:receive", {
        organization: "org",
        secret: WEBHOOK_SECRET,
        headers: {
          "x-hub-signature-256": signWebhook(pingBody, "wrong-secret"),
          "x-github-event": "ping",
          "x-github-delivery": "d-ping-bad",
        },
        body: pingBody,
      }),
    ).toEqual({ status: "refused", reason: "Invalid GitHub webhook signature." });
  });

  test("events:receive ignores ping, non-PR events, and unhandled pull_request actions", async () => {
    const pingBody = JSON.stringify({ zen: "Speak like a human." });
    expect(
      await run("events:receive", {
        organization: "org",
        secret: WEBHOOK_SECRET,
        headers: {
          "x-hub-signature-256": signWebhook(pingBody),
          "x-github-event": "ping",
          "x-github-delivery": "d-ping",
        },
        body: pingBody,
      }),
    ).toEqual({ status: "ignored", reason: "GitHub ping event" });

    const issuesBody = JSON.stringify({ action: "opened" });
    expect(
      await run("events:receive", {
        organization: "org",
        secret: WEBHOOK_SECRET,
        headers: {
          "x-hub-signature-256": signWebhook(issuesBody),
          "x-github-event": "issues",
          "x-github-delivery": "d-issues",
        },
        body: issuesBody,
      }),
    ).toEqual({ status: "ignored", reason: 'Unhandled GitHub event "issues"' });

    const closedBody = JSON.stringify({ action: "closed" });
    expect(
      await run("events:receive", {
        organization: "org",
        secret: WEBHOOK_SECRET,
        headers: {
          "x-hub-signature-256": signWebhook(closedBody),
          "x-github-event": "pull_request",
          "x-github-delivery": "d-closed",
        },
        body: closedBody,
      }),
    ).toEqual({ status: "ignored", reason: 'Unhandled GitHub pull_request action "closed"' });
  });

  test("events:poll polls org events with conditional ETag, returns empty on 304, and advances cursor without re-emitting old events", async () => {
    const Polled = Schema.decodeUnknownSync(
      Schema.Struct({
        status: Schema.Literal("polled"),
        events: Schema.Array(Schema.Unknown),
        nextCursor: Schema.OptionFromNullOr(Schema.String),
        hasMore: Schema.Boolean,
      }),
    );

    // GitHub Events API returns newest first: sync (#200), non-PR PushEvent (#150), opened (#100), closed (#90).
    github.orgEvents.set("acme", {
      etag: '"etag-v1"',
      events: [
        pullRequestApiEvent({
          id: "200",
          action: "synchronize",
          prNumber: 7,
          title: "Fix docs",
          headSha: "2".repeat(40),
          createdAt: "2026-12-30T20:05:00Z",
          draft: false,
        }),
        { id: "150", type: "PushEvent", created_at: "2026-12-30T20:03:00Z", repo: { name: "Acme/Site" }, payload: {} },
        pullRequestApiEvent({
          id: "100",
          action: "opened",
          prNumber: 7,
          title: "Fix docs",
          headSha: "1".repeat(40),
          createdAt: "2026-12-30T20:00:00Z",
          draft: false,
        }),
        pullRequestApiEvent({
          id: "90",
          action: "closed",
          prNumber: 6,
          title: "Old PR",
          headSha: "0".repeat(40),
          createdAt: "2026-12-30T19:00:00Z",
          draft: false,
        }),
      ],
    });

    const rawFirst = await run("events:poll", {
      connection,
      organization: "org",
      cursor: JSON.stringify({ owner: "acme" }),
    });
    expect(rawFirst).toMatchObject({ status: "polled" });
    const first = Polled(rawFirst);
    expect(first.hasMore).toBe(false);
    // Chronological order: opened (#100) then synchronize (#200).
    expect(first.events).toEqual([
      {
        provider: "git-host",
        resourceType: "repository",
        instance: "acme/site",
        eventType: "pull_request.opened",
        eventId: "gh-event:100",
        occurredAt: Date.parse("2026-12-30T20:00:00Z"),
        payload: {
          repository: "Acme/Site",
          prNumber: 7,
          title: "Fix docs",
          author: "renovate[bot]",
          baseBranch: "main",
          headBranch: "pr-7",
          headSha: "1".repeat(40),
          url: "https://github.com/Acme/Site/pull/7",
          labels: ["dependencies"],
          draft: false,
        },
      },
      {
        provider: "git-host",
        resourceType: "repository",
        instance: "acme/site",
        eventType: "pull_request.synchronize",
        eventId: "gh-event:200",
        occurredAt: Date.parse("2026-12-30T20:05:00Z"),
        payload: {
          repository: "Acme/Site",
          prNumber: 7,
          title: "Fix docs",
          author: "renovate[bot]",
          baseBranch: "main",
          headBranch: "pr-7",
          headSha: "2".repeat(40),
          url: "https://github.com/Acme/Site/pull/7",
          labels: ["dependencies"],
          draft: false,
        },
      },
    ]);
    const cursor1 = Option.getOrThrow(first.nextCursor);
    expect(JSON.parse(cursor1)).toEqual({ owner: "acme", etag: '"etag-v1"', lastEventId: "200" });

    // Second poll with same ETag -> 304 Not Modified, empty events, unchanged cursor!
    github.seen = [];
    const rawSecond = await run("events:poll", { connection, organization: "org", cursor: cursor1 });
    expect(rawSecond).toMatchObject({ status: "polled" });
    const second = Polled(rawSecond);
    expect(second.events).toEqual([]);
    expect(Option.getOrThrow(second.nextCursor)).toBe(cursor1);
    expect(github.seen.map(({ maybeIfNoneMatch }) => maybeIfNoneMatch)).toEqual([Option.some('"etag-v1"')]);

    // Third poll with new ETag and one new PR event (#300) alongside old events (#200, #100) -> only #300 emitted!
    github.orgEvents.set("acme", {
      etag: '"etag-v2"',
      events: [
        pullRequestApiEvent({
          id: "300",
          action: "opened",
          prNumber: 8,
          title: "New PR",
          headSha: "3".repeat(40),
          createdAt: "2026-12-30T20:10:00Z",
          draft: true,
        }),
        pullRequestApiEvent({
          id: "200",
          action: "synchronize",
          prNumber: 7,
          title: "Fix docs",
          headSha: "2".repeat(40),
          createdAt: "2026-12-30T20:05:00Z",
          draft: false,
        }),
      ],
    });
    const third = Polled(await run("events:poll", { connection, organization: "org", cursor: cursor1 }));
    expect(third.events).toEqual([
      expect.objectContaining({
        eventId: "gh-event:300",
        eventType: "pull_request.opened",
        payload: expect.objectContaining({ prNumber: 8, title: "New PR", draft: true }),
      }),
    ]);
    expect(JSON.parse(Option.getOrThrow(third.nextCursor))).toEqual({ owner: "acme", etag: '"etag-v2"', lastEventId: "300" });
  });

  test("events:poll polls authenticated individual-account /users/{login}/received_events when no owner is given and marks SignInExpired on 401", async () => {
    github.userLogin = "ozyman42";
    github.userReceivedEvents.set("ozyman42", {
      etag: '"user-etag-1"',
      events: [
        pullRequestApiEvent({
          id: "500",
          action: "opened",
          prNumber: 12,
          title: "Personal repo PR",
          headSha: "5".repeat(40),
          createdAt: "2026-12-30T20:20:00Z",
          draft: false,
        }),
      ],
    });

    const first = await run("events:poll", { connection, organization: "org" });
    expect(first).toEqual({
      status: "polled",
      events: [
        expect.objectContaining({
          eventId: "gh-event:500",
          eventType: "pull_request.opened",
          instance: "acme/site",
        }),
      ],
      nextCursor: JSON.stringify({ etag: '"user-etag-1"', lastEventId: "500" }),
      hasMore: false,
    });
    expect(github.requests("GET")).toEqual(["/user", "/users/ozyman42/received_events"]);

    // Invalid cursor and out-of-reach owner are refused cleanly before touching GitHub.
    github.seen = [];
    expect(await run("events:poll", { connection, organization: "org", cursor: "not-json" })).toEqual({
      status: "refused",
      reason: "Invalid GitHub poll cursor.",
    });
    expect(await run("events:poll", { connection, organization: "org", cursor: JSON.stringify({ owner: "other" }) })).toEqual({
      status: "refused",
      reason: 'the connection doesn\'t reach "other"',
    });
    expect(github.seen).toEqual([]);

    // 401 marks the connection SignInExpired.
    github.tokens.clear();
    expect(await run("events:poll", { connection, organization: "org" })).toMatchObject({ status: "refused" });
    expect(await ask("connection:forOrganization", { organization: "org" })).toEqual([
      expect.objectContaining({ connection, status: { _tag: "SignInExpired" } }),
    ]);
  });

  test("events:receive verifies X-Hub-Signature-256 against per-connection sealed webhookSecret matched by installation.id with NO GITHUB_WEBHOOK_SECRET env var", async () => {
    delete process.env["GITHUB_WEBHOOK_SECRET"];
    delete process.env["GITHUB_WEBHOOK_SECRET_PREVIOUS"];
    delete process.env["GITHUB_APP_ID"];
    delete process.env["GITHUB_APP_PRIVATE_KEY"];
    const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const privateKeyPem = pair.privateKey.export({ type: "pkcs1", format: "pem" }).toString();
    const publicKeySpki = pair.publicKey.export({ type: "spki", format: "der" });
    const importedPublicKey = await crypto.subtle.importKey("spki", publicKeySpki, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
    github.maybeAppPublicKey = Option.some(importedPublicKey);
    github.installations = [
      {
        id: 9001,
        owner: "acme",
        ownerType: "Organization",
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
        maybeSuspendedAt: Option.none(),
      },
    ];
    github.installationAppMeta.set(9001, { appId: "777001", appSlug: "acme-bot" });

    const perConnectionSecret = "whsec_sealed_per_connection_9001";
    const customConnected = connected(
      await run("connection:connect", {
        organization: "org",
        reach: ["acme"],
        method: GITHUB_CUSTOM_APP_OPTION_ID,
        requested: EVERY_RESOURCE_TYPE,
        blob: JSON.stringify({
          appId: "777001",
          installationId: "9001",
          privateKey: privateKeyPem,
          webhookSecret: perConnectionSecret,
        }),
      }),
    );

    const body = pullRequestWebhookBody("opened");

    // Matches by installation.id (9001) without passing connectionId or secret and with NO GITHUB_WEBHOOK_SECRET env var!
    const byInstallation = await run("events:receive", {
      organization: "org",
      headers: {
        "x-hub-signature-256": signWebhook(body, perConnectionSecret),
        "x-github-event": "pull_request",
        "x-github-delivery": "delivery-sealed-inst-1",
      },
      body,
    });
    expect(byInstallation).toMatchObject({
      status: "received",
      events: [expect.objectContaining({ eventId: "delivery-sealed-inst-1", eventType: "pull_request.opened", instance: "acme/site" })],
    });

    // Also matches explicitly by connectionId!
    const byConnId = await run("events:receive", {
      organization: "org",
      connectionId: customConnected.connection,
      headers: {
        "x-hub-signature-256": signWebhook(body, perConnectionSecret),
        "x-github-event": "pull_request",
        "x-github-delivery": "delivery-sealed-conn-2",
      },
      body,
    });
    expect(byConnId).toMatchObject({
      status: "received",
      events: [expect.objectContaining({ eventId: "delivery-sealed-conn-2", eventType: "pull_request.opened" })],
    });

    // Wrong signature is refused without leaking the sealed webhook secret!
    const badReply = await run("events:receive", {
      organization: "org",
      headers: {
        "x-hub-signature-256": signWebhook(body, "wrong-secret"),
        "x-github-event": "pull_request",
        "x-github-delivery": "delivery-sealed-bad-3",
      },
      body,
    });
    expect(badReply).toEqual({ status: "refused", reason: "Invalid GitHub webhook signature." });
    expect(JSON.stringify(badReply)).not.toContain(perConnectionSecret);
  });

  test("custom-app webhook verification NEVER falls back to Jive's GITHUB_WEBHOOK_SECRET or GITHUB_WEBHOOK_SECRET_PREVIOUS", async () => {
    const jiveCurrent = "whsec_jive_shared_current_secret";
    const jivePrevious = "whsec_jive_shared_previous_secret";
    process.env["GITHUB_WEBHOOK_SECRET"] = jiveCurrent;
    process.env["GITHUB_WEBHOOK_SECRET_PREVIOUS"] = jivePrevious;

    const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const privateKeyPem = pair.privateKey.export({ type: "pkcs1", format: "pem" }).toString();
    const publicKeySpki = pair.publicKey.export({ type: "spki", format: "der" });
    const importedPublicKey = await crypto.subtle.importKey("spki", publicKeySpki, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
    github.maybeAppPublicKey = Option.some(importedPublicKey);
    const fullPermissions = {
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
    github.installations = [
      { id: 9101, owner: "acme", ownerType: "Organization", permissions: fullPermissions, maybeSuspendedAt: Option.none() },
      { id: 9102, owner: "acme", ownerType: "Organization", permissions: fullPermissions, maybeSuspendedAt: Option.none() },
    ];
    github.installationAppMeta.set(9101, { appId: "777101", appSlug: "acme-no-whsec" });
    github.installationAppMeta.set(9102, { appId: "777102", appSlug: "acme-own-whsec" });

    // 1. Custom app with NO webhookSecret MUST refuse payloads signed with Jive's current or previous webhook secrets.
    const noSecretConn = connected(
      await run("connection:connect", {
        organization: "org",
        reach: ["acme"],
        method: GITHUB_CUSTOM_APP_OPTION_ID,
        requested: EVERY_RESOURCE_TYPE,
        blob: JSON.stringify({ appId: "777101", installationId: "9101", privateKey: privateKeyPem }),
      }),
    );
    const noSecretBody = pullRequestWebhookBody("opened", {}, 9101);
    for (const forgedSecret of [jiveCurrent, jivePrevious]) {
      for (const extra of [{}, { connectionId: noSecretConn.connection }]) {
        const reply = await run("events:receive", {
          organization: "org",
          ...extra,
          headers: {
            "x-hub-signature-256": signWebhook(noSecretBody, forgedSecret),
            "x-github-event": "pull_request",
            "x-github-delivery": "delivery-custom-no-whsec",
          },
          body: noSecretBody,
        });
        expect(reply).toEqual({ status: "refused", reason: "GitHub webhook secret is not configured." });
      }
    }

    // 2. Custom app with its own webhookSecret MUST refuse payloads signed with Jive's secrets and accept only its own.
    const customSecret = "whsec_custom_isolated_9102";
    const ownSecretConn = connected(
      await run("connection:connect", {
        organization: "org",
        reach: ["acme"],
        method: GITHUB_CUSTOM_APP_OPTION_ID,
        requested: EVERY_RESOURCE_TYPE,
        blob: JSON.stringify({ appId: "777102", installationId: "9102", privateKey: privateKeyPem, webhookSecret: customSecret }),
      }),
    );
    const ownSecretBody = pullRequestWebhookBody("opened", {}, 9102);
    for (const jiveSecret of [jiveCurrent, jivePrevious]) {
      for (const extra of [{}, { connectionId: ownSecretConn.connection }]) {
        const reply = await run("events:receive", {
          organization: "org",
          ...extra,
          headers: {
            "x-hub-signature-256": signWebhook(ownSecretBody, jiveSecret),
            "x-github-event": "pull_request",
            "x-github-delivery": "delivery-custom-jive-secret-rejected",
          },
          body: ownSecretBody,
        });
        expect(reply).toEqual({ status: "refused", reason: "Invalid GitHub webhook signature." });
      }
    }

    const acceptedOwn = await run("events:receive", {
      organization: "org",
      headers: {
        "x-hub-signature-256": signWebhook(ownSecretBody, customSecret),
        "x-github-event": "pull_request",
        "x-github-delivery": "delivery-custom-own-secret-ok",
      },
      body: ownSecretBody,
    });
    expect(acceptedOwn).toMatchObject({
      status: "received",
      events: [expect.objectContaining({ eventId: "delivery-custom-own-secret-ok", eventType: "pull_request.opened" })],
    });
  });

  test("jive-app webhook rotation accepts GITHUB_WEBHOOK_SECRET or GITHUB_WEBHOOK_SECRET_PREVIOUS and rejects forged secrets", async () => {
    const jiveCurrent = "whsec_jive_rotation_current_2027";
    const jivePrevious = "whsec_jive_rotation_previous_2026";
    process.env["GITHUB_WEBHOOK_SECRET"] = jiveCurrent;
    process.env["GITHUB_WEBHOOK_SECRET_PREVIOUS"] = jivePrevious;
    expect(readWebhookSecretsFromEnv()).toEqual([jiveCurrent, jivePrevious]);

    const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const privateKeyPem = pair.privateKey.export({ type: "pkcs1", format: "pem" }).toString();
    const publicKeySpki = pair.publicKey.export({ type: "spki", format: "der" });
    const importedPublicKey = await crypto.subtle.importKey("spki", publicKeySpki, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
    process.env["GITHUB_APP_PRIVATE_KEY"] = privateKeyPem;
    github.maybeAppPublicKey = Option.some(importedPublicKey);
    const fullPermissions = {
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
    github.installations = [
      { id: 9201, owner: "acme", ownerType: "Organization", permissions: fullPermissions, maybeSuspendedAt: Option.none() },
      { id: 9202, owner: "acme", ownerType: "Organization", permissions: fullPermissions, maybeSuspendedAt: Option.none() },
    ];
    github.installationAppMeta.set(9202, { appId: "777202", appSlug: "acme-sidecar" });

    const jiveConn = connected(
      await run("connection:connect", {
        organization: "org",
        reach: ["acme"],
        method: GITHUB_APP_OPTION_ID,
        requested: EVERY_RESOURCE_TYPE,
        blob: JSON.stringify({ kind: "github-app", owner: "acme" }),
      }),
    );
    const unrelatedCustomSecret = "whsec_unrelated_custom_app_secret";
    await run("connection:connect", {
      organization: "org",
      reach: ["acme"],
      method: GITHUB_CUSTOM_APP_OPTION_ID,
      requested: EVERY_RESOURCE_TYPE,
      blob: JSON.stringify({ appId: "777202", installationId: "9202", privateKey: privateKeyPem, webhookSecret: unrelatedCustomSecret }),
    });

    const jiveBody = pullRequestWebhookBody("opened", {}, 9201);

    // Direct helper accepts either current or previous secret (ignoring empty entries) and rejects forged signatures.
    const verifyRotation = (webhookSecrets: ReadonlyArray<string>, secret: string) =>
      Effect.runPromise(verifyGitHubWebhookSignature({ webhookSecrets, body: jiveBody, signatureHeader: signWebhook(jiveBody, secret) }));
    expect(await verifyRotation(["  ", jiveCurrent, jivePrevious], jiveCurrent)).toBe(true);
    expect(await verifyRotation([jiveCurrent, jivePrevious], jivePrevious)).toBe(true);
    expect(await verifyRotation([jiveCurrent, jivePrevious], "whsec_forged_attacker_secret")).toBe(false);

    // events:receive accepts jive-app delivery signed with CURRENT or PREVIOUS secret (with or without explicit connectionId).
    const rotationSecrets = [
      { label: "current", secret: jiveCurrent },
      { label: "previous", secret: jivePrevious },
    ];
    for (const { label, secret } of rotationSecrets) {
      for (const extra of [{}, { connectionId: jiveConn.connection }]) {
        const reply = await run("events:receive", {
          organization: "org",
          ...extra,
          headers: {
            "x-hub-signature-256": signWebhook(jiveBody, secret),
            "x-github-event": "pull_request",
            "x-github-delivery": `delivery-jive-${label}`,
          },
          body: jiveBody,
        });
        expect(reply).toMatchObject({
          status: "received",
          events: [expect.objectContaining({ eventId: `delivery-jive-${label}`, eventType: "pull_request.opened", instance: "acme/site" })],
        });
      }
    }

    // Forged signature or another custom-app's webhookSecret MUST be refused without leaking Jive's secrets.
    for (const badSecret of ["whsec_forged_attacker", unrelatedCustomSecret]) {
      for (const extra of [{}, { connectionId: jiveConn.connection }]) {
        const refused = await run("events:receive", {
          organization: "org",
          ...extra,
          headers: {
            "x-hub-signature-256": signWebhook(jiveBody, badSecret),
            "x-github-event": "pull_request",
            "x-github-delivery": "delivery-jive-forged",
          },
          body: jiveBody,
        });
        expect(refused).toEqual({ status: "refused", reason: "Invalid GitHub webhook signature." });
        expect(JSON.stringify(refused)).not.toContain(jiveCurrent);
        expect(JSON.stringify(refused)).not.toContain(jivePrevious);
      }
    }
  });

  /** An `issue_comment` delivery as GitHub documents it (https://docs.github.com/en/webhooks/webhook-events-and-payloads#issue_comment). */
  const issueCommentBody = (action: string, onPullRequest: boolean, commentId = 3001): string =>
    JSON.stringify({
      action,
      installation: { id: 9001 },
      repository: { full_name: "Acme/Site" },
      issue: {
        number: 42,
        title: "Bump effect to 4.1.7",
        ...(onPullRequest
          ? { pull_request: { url: "https://api.github.com/repos/Acme/Site/pulls/42", html_url: "https://github.com/Acme/Site/pull/42" } }
          : {}),
      },
      comment: {
        id: commentId,
        html_url: `https://github.com/Acme/Site/${onPullRequest ? "pull" : "issues"}/42#issuecomment-${commentId}`,
        body: "@clanker why does this pin effect?",
        created_at: "2027-01-01T09:00:00Z",
        updated_at: "2027-01-01T09:00:00Z",
        user: { login: "Maintainer" },
      },
      sender: { login: "Maintainer" },
    });
  const receiveIssueComment = (body: string, delivery: string, signature = signWebhook(body)) =>
    run("events:receive", {
      organization: "org",
      secret: WEBHOOK_SECRET,
      headers: { "x-hub-signature-256": signature, "x-github-event": "issue_comment", "x-github-delivery": delivery },
      body,
    });

  test("events:receive emits pull_request.comment.created for a signed issue_comment created on a pull request, named by the comment", async () => {
    const body = issueCommentBody("created", true);
    const expected = {
      status: "received",
      events: [
        {
          provider: "git-host",
          resourceType: "repository",
          instance: "acme/site",
          eventType: "pull_request.comment.created",
          eventId: "pull_request.comment.created:3001",
          occurredAt: Date.parse("2027-01-01T09:00:00Z"),
          payload: {
            repository: "Acme/Site",
            prNumber: 42,
            commentId: "3001",
            author: "Maintainer",
            url: "https://github.com/Acme/Site/pull/42#issuecomment-3001",
          },
        },
      ],
    };
    expect(await receiveIssueComment(body, "delivery-comment-1")).toEqual(expected);
    // GitHub redelivering it is another delivery of the same comment: the same event, which the organization's server takes once.
    expect(await receiveIssueComment(body, "delivery-comment-1-redelivered")).toEqual(expected);
  });

  test.each([
    { name: "a comment on a plain issue", action: "created", onPullRequest: false, reason: "GitHub issue_comment on a plain issue, not a pull request" },
    { name: "an edit", action: "edited", onPullRequest: true, reason: 'Unhandled GitHub issue_comment action "edited"' },
    { name: "a deletion", action: "deleted", onPullRequest: true, reason: 'Unhandled GitHub issue_comment action "deleted"' },
  ])("events:receive emits nothing for $name", async ({ action, onPullRequest, reason }) => {
    expect(await receiveIssueComment(issueCommentBody(action, onPullRequest), "delivery-comment-2")).toEqual({ status: "ignored", reason });
  });

  test("events:receive emits no pull_request.comment.created from an issue_comment signed with another secret, or unsigned", async () => {
    const body = issueCommentBody("created", true);
    expect(await receiveIssueComment(body, "delivery-comment-3", signWebhook(body, "not-the-secret"))).toEqual({
      status: "refused",
      reason: "Invalid GitHub webhook signature.",
    });
    expect(
      await run("events:receive", {
        organization: "org",
        secret: WEBHOOK_SECRET,
        headers: { "x-github-event": "issue_comment", "x-github-delivery": "delivery-comment-4" },
        body,
      }),
    ).toEqual({ status: "refused", reason: "Missing X-Hub-Signature-256 header." });
  });
});
