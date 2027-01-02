import { describe, expect, test } from "bun:test";
import { Option } from "effect";
import { GITHUB_APP_INSTALL_URL } from "../src/component/github/appAuth";
import { GITHUB } from "../src/component/github/http/impl";
import { verificationUrl } from "../src/component/github/signIn";
import {
  GITHUB_ALLOWED_HOSTS as CLIENT_GITHUB_ALLOWED_HOSTS,
  GITHUB_WORKER_MANIFEST as CLIENT_GITHUB_WORKER_MANIFEST,
  githubIdentity,
} from "../src/client/index";
import {
  GITHUB_ALLOWED_HOSTS,
  GITHUB_API_HOST,
  GITHUB_WEB_HOST,
  GITHUB_WORKER_COMPATIBILITY_DATE,
  GITHUB_WORKER_MANIFEST,
  MAX_WORKER_ALLOWED_HOSTS,
  gitHubServiceUrlOf,
  isHostAllowedForGitHubWorker,
  isSafePublicHostname,
  isValidAllowedHost,
  matchesAllowedHost,
} from "../src/worker-manifest";

const FORBIDDEN_MANIFEST_FIELDS = ["bindings", "scriptName", "entrypoint", "readinessPath", "additionalModules"] as const;

describe("GITHUB_WORKER_MANIFEST", () => {
  test("declares the zero-binding Dynamic Workers descriptor with exact GitHub API and OAuth hosts", () => {
    expect(GITHUB_WORKER_MANIFEST).toEqual({
      connector: "github",
      mainModule: "dist/worker.mjs",
      compatibilityDate: GITHUB_WORKER_COMPATIBILITY_DATE,
      allowedHosts: ["api.github.com", "github.com"],
      allowDynamicConnectionHost: false,
    });
    expect(GITHUB_WORKER_MANIFEST.connector).toBe(githubIdentity.system);
    expect(GITHUB_WORKER_MANIFEST.compatibilityDate).toBe("2026-04-01");
    expect(GITHUB_WORKER_MANIFEST.compatibilityDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(new URL(GITHUB.api).hostname).toBe(GITHUB_API_HOST);
    expect(new URL(GITHUB.web).hostname).toBe(GITHUB_WEB_HOST);
    expect(CLIENT_GITHUB_WORKER_MANIFEST).toBe(GITHUB_WORKER_MANIFEST);
    expect(CLIENT_GITHUB_ALLOWED_HOSTS).toBe(GITHUB_ALLOWED_HOSTS);

    for (const forbidden of FORBIDDEN_MANIFEST_FIELDS) {
      expect(Object.hasOwn(GITHUB_WORKER_MANIFEST, forbidden)).toBe(false);
    }

    expect(GITHUB_ALLOWED_HOSTS.length).toBeGreaterThanOrEqual(1);
    expect(GITHUB_ALLOWED_HOSTS.length).toBeLessThanOrEqual(MAX_WORKER_ALLOWED_HOSTS);
    expect(new Set(GITHUB_ALLOWED_HOSTS).size).toBe(GITHUB_ALLOWED_HOSTS.length);
    for (const entry of GITHUB_ALLOWED_HOSTS) {
      expect(isValidAllowedHost(entry)).toBe(true);
      expect(isSafePublicHostname(entry)).toBe(true);
      expect(entry.includes("*")).toBe(false);
    }
  });

  test("src/worker-manifest.ts has zero convex/*, _generated/*, or process.env dependencies", async () => {
    const source = await Bun.file(new URL("../src/worker-manifest.ts", import.meta.url)).text();
    const codeOnly = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    expect(codeOnly).not.toContain('"convex/');
    expect(codeOnly).not.toContain("'convex/");
    expect(codeOnly).not.toContain("_generated");
    expect(codeOnly).not.toContain("process.env");
  });
});

describe("host allowlist and reserved-TLD / wildcard validation", () => {
  test("covers every audited GitHub upstream host and omits non-fetched archive, OIDC, and static hosts", () => {
    const auditedUpstreamHosts = [
      new URL(GITHUB.api).hostname,
      new URL(GITHUB.web).hostname,
      new URL(githubIdentity.webhookIngress.edgeVerify[0].url).hostname,
      new URL(verificationUrl).hostname,
      new URL(GITHUB_APP_INSTALL_URL).hostname,
    ];
    for (const host of auditedUpstreamHosts) {
      expect(isSafePublicHostname(host)).toBe(true);
      expect(isHostAllowedForGitHubWorker(host)).toBe(true);
    }

    // Hosts returned to callers or declared as metadata, never fetched by the connector Worker.
    const omittedHosts = [
      "codeload.github.com",
      new URL(githubIdentity.pipelineIdentity.issuer).hostname,
      new URL(githubIdentity.pipelineIdentity.jwksUrl).hostname,
      "raw.githubusercontent.com",
      "objects.githubusercontent.com",
      "uploads.github.com",
      "acme.github.io",
      "docs.github.com",
      "sub.api.github.com",
      "sub.github.com",
      "evil.example.com",
    ];
    for (const host of omittedHosts) {
      expect(isHostAllowedForGitHubWorker(host)).toBe(false);
    }
  });

  test("enforces single-level wildcard matching semantics strictly", () => {
    expect(isValidAllowedHost("*.example.com")).toBe(true);
    expect(matchesAllowedHost("*.example.com", "sub.example.com")).toBe(true);
    expect(matchesAllowedHost("*.example.com", "example.com")).toBe(false);
    expect(matchesAllowedHost("*.example.com", "a.b.example.com")).toBe(false);
    expect(matchesAllowedHost("api.github.com", "api.github.com")).toBe(true);
    expect(matchesAllowedHost("api.github.com", "sub.api.github.com")).toBe(false);
  });

  test("rejects malformed, wildcard-abusing, private, loopback, IP-literal, reserved-TLD, and non-lowercase host patterns", () => {
    const longLabel = `${"a".repeat(64)}.example.com`;
    const oversizedHost = `${"a".repeat(60)}.${"b".repeat(60)}.${"c".repeat(60)}.${"d".repeat(60)}.example.com`;
    for (const invalidPattern of [
      "",
      " ",
      "*",
      "*.com",
      "*.github",
      "*.*.github.com",
      "a.*.github.com",
      "*-api.github.com",
      "https://api.github.com",
      "api.github.com:443",
      "api.github.com/repos",
      "API.GITHUB.COM",
      "api.github.com\r\n",
      "127.0.0.1",
      "10.0.0.1",
      "169.254.169.254",
      "0x7f000001",
      "2130706433",
      "[::1]",
      "::1",
      "localhost",
      "api.localhost",
      "*.localhost",
      "github.internal",
      "*.internal",
      "github.local",
      "github.lan",
      "github.corp",
      "github.arpa",
      "github.home.arpa",
      "github.localdomain",
      "github.invalid",
      "github.intranet",
      "singlelabel",
      ".api.github.com",
      "api.github.com.",
      "api..github.com",
      "-api.github.com",
      "api-.github.com",
      "api_v3.github.com",
      longLabel,
      oversizedHost,
    ]) {
      expect(isValidAllowedHost(invalidPattern)).toBe(false);
      expect(isSafePublicHostname(invalidPattern)).toBe(false);
      expect(isHostAllowedForGitHubWorker(invalidPattern)).toBe(false);
    }
  });
});

describe("gitHubServiceUrlOf", () => {
  test("defaults when omitted and accepts valid HTTPS or loopback 127.0.0.1 URLs", () => {
    expect(gitHubServiceUrlOf(Option.none(), GITHUB.api)).toEqual(Option.some(GITHUB.api));
    expect(gitHubServiceUrlOf(Option.none(), GITHUB.web)).toEqual(Option.some(GITHUB.web));
    expect(gitHubServiceUrlOf(Option.some("https://api.github.com"), GITHUB.api)).toEqual(Option.some("https://api.github.com"));
    expect(gitHubServiceUrlOf(Option.some("http://127.0.0.1:4100"), GITHUB.api)).toEqual(Option.some("http://127.0.0.1:4100"));
    expect(gitHubServiceUrlOf(Option.some("http://127.0.0.1:4100/v3"), GITHUB.api)).toEqual(Option.some("http://127.0.0.1:4100/v3"));
  });

  test("rejects insecure non-loopback, credentialed, query/hash, whitespace, and malformed service URLs", () => {
    for (const invalidUrl of [
      "",
      "not-a-url",
      "http://api.github.com",
      "http://localhost:4100",
      "http://127.0.0.1",
      "http://127.0.0.1:4100@evil.example",
      "https://user:pass@api.github.com",
      "https://@api.github.com",
      "https://api.github.com?x=1",
      "https://api.github.com#frag",
      " https://api.github.com",
      "https://api.github.com\n",
    ]) {
      expect(gitHubServiceUrlOf(Option.some(invalidUrl), GITHUB.api)).toEqual(Option.none());
    }
  });
});
