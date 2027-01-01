import { Context, type Effect, type Option } from "effect";
import type { GitHubFailure } from "../failure";

export interface GitHubOAuthToken {
  readonly accessToken: string;
  /** Only so an answer holding it is refused; no call of GitHub's API carries it. */
  readonly maybeRefreshToken: Option.Option<string>;
}

export type GitHubAppMode = "jive-app" | "custom-app";

export interface GitHubAppInstallationToken {
  readonly kind: "github-app";
  readonly accessToken: string;
  readonly maybeRefreshToken: Option.Option<string>;
  readonly installationId: number;
  readonly appId: string;
  readonly owner: string;
  readonly ownerType: "Organization" | "User";
  readonly maybeAppMode: Option.Option<GitHubAppMode>;
  readonly maybePrivateKeyPem: Option.Option<string>;
  readonly maybeWebhookSecret: Option.Option<string>;
}

export type GitHubToken = GitHubOAuthToken | GitHubAppInstallationToken;

export const isGitHubAppToken = (token: GitHubToken): token is GitHubAppInstallationToken => "kind" in token && token.kind === "github-app";

/** A path as segments, each escaped on its own, so no value in one can reach another part of GitHub's API. */
interface ApiCall {
  readonly token: GitHubToken;
  readonly path: ReadonlyArray<string>;
}

export interface ApiRead extends ApiCall {
  readonly query: Readonly<Record<string, string>>;
}

export interface ApiConditionalRead extends ApiRead {
  readonly maybeIfNoneMatch: Option.Option<string>;
}

export interface ApiWrite extends ApiCall {
  readonly method: "POST" | "PATCH" | "PUT" | "DELETE";
  readonly body: Readonly<Record<string, unknown>>;
}

export interface AppApiRead {
  readonly appJwt: string;
  readonly path: ReadonlyArray<string>;
}

export interface AppApiPost {
  readonly appJwt: string;
  readonly path: ReadonlyArray<string>;
  readonly body: Readonly<Record<string, unknown>>;
}

export interface GitHubAnswer {
  readonly status: number;
  /** The `Location` header, whose address is never requested here. */
  readonly maybeLocation: Option.Option<string>;
  /** The `ETag` response header, used for conditional `If-None-Match` event polling. */
  readonly maybeEtag: Option.Option<string>;
  readonly text: string;
}

/** GitHub over HTTPS. No redirect is followed, so a token reaches only the host a request names. */
export interface IGitHubHttp {
  read(request: ApiRead): Effect.fn.Return<GitHubAnswer, GitHubFailure>;
  readConditional(request: ApiConditionalRead): Effect.fn.Return<GitHubAnswer, GitHubFailure>;
  write(request: ApiWrite): Effect.fn.Return<GitHubAnswer, GitHubFailure>;
  /** GitHub App API read authenticated with a short-lived RS256 App JWT. */
  appRead(request: AppApiRead): Effect.fn.Return<GitHubAnswer, GitHubFailure>;
  /** GitHub App API POST authenticated with a short-lived RS256 App JWT (e.g., minting installation access tokens). */
  appPost(request: AppApiPost): Effect.fn.Return<GitHubAnswer, GitHubFailure>;
  /** GitHub's OAuth token endpoint, authenticated as the OAuth app. */
  oauthToken(form: Readonly<Record<string, string>>): Effect.fn.Return<GitHubAnswer, GitHubFailure>;
  deviceCode(scope: string): Effect.fn.Return<GitHubAnswer, GitHubFailure>;
  deviceToken(deviceCode: string): Effect.fn.Return<GitHubAnswer, GitHubFailure>;
  /** Ends one OAuth access token. Never the app's whole grant, which would end every GitHub CLI sign-in the person has. */
  endToken(token: GitHubToken): Effect.fn.Return<GitHubAnswer, GitHubFailure>;
  /** Revokes one GitHub App installation access token via `DELETE /installation/token`. */
  endInstallationToken(token: GitHubAppInstallationToken): Effect.fn.Return<GitHubAnswer, GitHubFailure>;
}

export class GitHubHttp extends Context.Service<GitHubHttp, IGitHubHttp>()("GitHubHttp") {}
