import { Array as Arr, Option } from "effect";
import { githubIdentity } from "./identity";

/** GitHub REST & GraphQL API upstream hostname (`https://api.github.com`). */
export const GITHUB_API_HOST = "api.github.com";

/** GitHub OAuth device-flow & token-exchange upstream hostname (`https://github.com`). */
export const GITHUB_WEB_HOST = "github.com";

/** Cloudflare Workers runtime compatibility date targeted by the GitHub Dynamic Worker bundle. */
export const GITHUB_WORKER_COMPATIBILITY_DATE = "2026-04-01";

/** Maximum number of entries permitted in `jive.connector.worker.allowedHosts`. */
export const MAX_WORKER_ALLOWED_HOSTS = 64;

/**
 * Static upstream egress allowlist for the GitHub Dynamic Worker (`globalOutbound`).
 *
 * Every entry is a strict lowercase public DNS hostname:
 * - `api.github.com`: GitHub REST API v3, GraphQL API, GitHub App JWT/installation endpoints, token revocation
 *   (`DELETE /applications/{client_id}/token`, `DELETE /installation/token`), Git Data & GitHub Pages APIs, and
 *   Gateway webhook IP allowlist metadata (`https://api.github.com/meta`).
 * - `github.com`: GitHub OAuth & RFC 8628 device authorization endpoints (`POST /login/device/code` and
 *   `POST /login/oauth/access_token`).
 *
 * Hosts intentionally omitted because the connector Worker never contacts them over HTTP:
 * - `codeload.github.com`: validated only in the 302 `Location` header returned by `repositories.archiveLink`
 *   (`redirect: "manual"`); the caller/job downloads the archive directly.
 * - `token.actions.githubusercontent.com`: declarative OIDC `pipelineIdentity` metadata verified outside the Worker.
 * - `*.github.io`, `raw.githubusercontent.com`, `objects.githubusercontent.com`, `uploads.github.com`, `docs.github.com`:
 *   never contacted by the connector.
 *
 * All GitHub.com API and OAuth traffic goes solely to `api.github.com` and `github.com`, so
 * `allowDynamicConnectionHost` is strictly `false`.
 */
export const GITHUB_ALLOWED_HOSTS = [GITHUB_API_HOST, GITHUB_WEB_HOST] as const;

/**
 * Zero-binding Cloudflare Dynamic Worker bundle manifest matching `jive-abstract-connector`'s
 * `WorkerBundleManifestSchema` (`jive.connector.worker`).
 */
export interface GitHubWorkerManifest {
  readonly connector: "github";
  readonly mainModule: "dist/worker.mjs";
  readonly compatibilityDate: string;
  readonly allowedHosts: ReadonlyArray<string>;
  readonly allowDynamicConnectionHost: false;
}

/** Declarative Cloudflare Dynamic Worker manifest for `jive-connector-github`. */
export const GITHUB_WORKER_MANIFEST = {
  connector: githubIdentity.system,
  mainModule: "dist/worker.mjs",
  compatibilityDate: GITHUB_WORKER_COMPATIBILITY_DATE,
  allowedHosts: GITHUB_ALLOWED_HOSTS,
  allowDynamicConnectionHost: false,
} as const satisfies GitHubWorkerManifest;

const MAX_HOSTNAME_LENGTH = 253;
const HOST_LABEL_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const HOST_TLD_PATTERN = /^(?:[a-z]{2,}|xn--[a-z0-9-]{1,59}[a-z0-9])$/;
const NUMERIC_LABEL_PATTERN = /^[0-9]+$/;
const HEX_NUMERIC_LABEL_PATTERN = /^0x[0-9a-f]+$/;
const CONTROL_OR_WHITESPACE_PATTERN = /[\s\p{Cc}]/u;

const FORBIDDEN_HOST_SUFFIXES = [".localhost", ".local", ".internal", ".home.arpa", ".localdomain", ".invalid", ".intranet", ".lan", ".corp", ".arpa"] as const;

function hasForbiddenHostSuffix(hostname: string): boolean {
  return FORBIDDEN_HOST_SUFFIXES.some((suffix) => hostname.endsWith(suffix));
}

function rawAuthorityHasUserinfo(rawUrl: string): boolean {
  const schemeSeparatorIndex = rawUrl.indexOf("://");
  if (schemeSeparatorIndex < 0) return false;
  const afterScheme = rawUrl.slice(schemeSeparatorIndex + 3);
  let authorityEnd = afterScheme.length;
  for (let index = 0; index < afterScheme.length; index += 1) {
    const ch = afterScheme.charAt(index);
    if (ch === "/" || ch === "?" || ch === "#" || ch === "\\") {
      authorityEnd = index;
      break;
    }
  }
  return afterScheme.slice(0, authorityEnd).includes("@");
}

/**
 * Whether `hostname` is a strict lowercase public DNS hostname eligible for `globalOutbound` allowlisting.
 * Rejects wildcards, schemes, paths, ports, userinfo, IPv4/IPv6/numeric/hex literals, single-label hosts, `localhost`,
 * private/link-local/internal suffixes, uppercase, whitespace/control characters, and invalid DNS labels.
 */
export function isSafePublicHostname(hostname: string): boolean {
  if (hostname.length === 0 || hostname.length > MAX_HOSTNAME_LENGTH) return false;
  if (hostname !== hostname.trim() || hostname !== hostname.toLowerCase()) return false;
  if (CONTROL_OR_WHITESPACE_PATTERN.test(hostname)) return false;
  if (hostname.includes(":") || hostname.includes("[") || hostname.includes("]")) return false;
  if (hostname === "localhost" || hasForbiddenHostSuffix(hostname)) return false;
  const labels = hostname.split(".");
  if (labels.length < 2) return false;
  let allNumericLike = true;
  for (const label of labels) {
    if (!HOST_LABEL_PATTERN.test(label)) return false;
    if (!NUMERIC_LABEL_PATTERN.test(label) && !HEX_NUMERIC_LABEL_PATTERN.test(label)) {
      allNumericLike = false;
    }
  }
  if (allNumericLike) return false;
  const maybeTld = Arr.last(labels);
  if (Option.isNone(maybeTld) || !HOST_TLD_PATTERN.test(maybeTld.value)) return false;
  if (!URL.canParse(`https://${hostname}`)) return false;
  const parsed = new URL(`https://${hostname}`);
  return parsed.hostname === hostname && parsed.host === hostname;
}

/**
 * Whether `pattern` is a valid `allowedHosts` entry under the Dynamic Workers contract: either a strict lowercase
 * public DNS hostname (`api.github.com`) or a single-level wildcard (`*.example.com`). Rejects bare `*`, `*.tld`,
 * multi-level or inline wildcards (`*.*.example.com`, `a.*.example.com`), IPs, `localhost`, private/reserved suffixes,
 * schemes, paths, ports, uppercase, and whitespace/control characters.
 */
export function isValidAllowedHost(pattern: string): boolean {
  if (pattern.length === 0 || pattern.length > MAX_HOSTNAME_LENGTH) return false;
  if (pattern.startsWith("*.")) {
    return isSafePublicHostname(pattern.slice(2));
  }
  return isSafePublicHostname(pattern);
}

/**
 * Whether a concrete lowercase public `hostname` matches a validated `allowedHosts` `pattern` (exact match or
 * single-level `*.example.com` wildcard matching exactly one DNS label).
 */
export function matchesAllowedHost(pattern: string, hostname: string): boolean {
  if (!isValidAllowedHost(pattern) || !isSafePublicHostname(hostname)) return false;
  if (!pattern.startsWith("*.")) return pattern === hostname;
  const suffix = pattern.slice(1);
  if (!hostname.endsWith(suffix)) return false;
  const prefix = hostname.slice(0, hostname.length - suffix.length);
  return prefix.length > 0 && !prefix.includes(".");
}

/** Whether `hostname` is permitted by GitHub's declarative Dynamic Worker egress allowlist. */
export function isHostAllowedForGitHubWorker(hostname: string): boolean {
  if (!isSafePublicHostname(hostname)) return false;
  return GITHUB_WORKER_MANIFEST.allowedHosts.some((pattern) => matchesAllowedHost(pattern, hostname));
}

/**
 * Resolves and validates a GitHub API or Web OAuth service URL without reading `process.env`.
 * Defaults to `defaultUrl` when `maybeConfiguredUrl` is `Option.none()`. Accepts HTTPS URLs or loopback
 * `http://127.0.0.1:<port>` URLs for local tests, rejecting embedded credentials, queries, fragments, whitespace, and
 * control characters.
 */
export function gitHubServiceUrlOf(maybeConfiguredUrl: Option.Option<string>, defaultUrl: string): Option.Option<string> {
  const raw = Option.getOrElse(maybeConfiguredUrl, () => defaultUrl);
  if (raw.length === 0 || raw.trim() !== raw || CONTROL_OR_WHITESPACE_PATTERN.test(raw)) return Option.none();
  if (rawAuthorityHasUserinfo(raw) || !URL.canParse(raw)) return Option.none();
  const parsed = new URL(raw);
  if (parsed.username !== "" || parsed.password !== "" || parsed.search !== "" || parsed.hash !== "") return Option.none();
  const isLoopback = parsed.protocol === "http:" && /^http:\/\/127\.0\.0\.1:\d+(\/|$)/.test(raw);
  if (parsed.protocol !== "https:" && !isLoopback) return Option.none();
  return Option.some(raw);
}
