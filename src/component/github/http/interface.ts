import { Context, type Effect } from "effect";
import type { GitHubFailure } from "../failure";

export interface GitHubToken {
  readonly accessToken: string;
  readonly registrationAttempt?: string;
  /** Only so an answer holding it is refused; no call of GitHub's API carries it. */
  readonly refreshToken: string | null;
}

/** A path as segments, each escaped on its own, so no value in one can reach another part of GitHub's API. */
export interface ApiRequest {
  readonly token: GitHubToken;
  readonly method: "GET" | "POST" | "PATCH";
  readonly path: ReadonlyArray<string>;
  readonly query?: Readonly<Record<string, string>>;
  readonly body?: Readonly<Record<string, unknown>>;
}

export interface GitHubAnswer {
  readonly status: number;
  /** GitHub's current authorization for the token. Absence cannot authorize key management. */
  readonly oauthScopes?: ReadonlyArray<string>;
  /** The `Location` header, whose address is never requested here. */
  readonly location: string | null;
  readonly text: string;
}

/** GitHub over HTTPS. No redirect is followed, so a token reaches only the host a request names. */
export interface IGitHubHttp {
  /** Builds the same address as api() for comparing a Location header without sending a request. */
  apiUrl(path: ReadonlyArray<string>): string;
  api(request: ApiRequest): Effect.fn.Return<GitHubAnswer, GitHubFailure>;
  /** GitHub's OAuth token endpoint, authenticated as the OAuth app. */
  oauthToken(form: Readonly<Record<string, string>>): Effect.fn.Return<GitHubAnswer, GitHubFailure>;
  deviceCode(scope: string): Effect.fn.Return<GitHubAnswer, GitHubFailure>;
  deviceToken(deviceCode: string): Effect.fn.Return<GitHubAnswer, GitHubFailure>;
  /** Ends one access token. Never the app's whole grant, which would end every GitHub CLI sign-in the person has. */
  endToken(token: GitHubToken): Effect.fn.Return<GitHubAnswer, GitHubFailure>;
}

export class GitHubHttp extends Context.Service<GitHubHttp, IGitHubHttp>()("GitHubHttp") {}
