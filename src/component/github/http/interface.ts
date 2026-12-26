import { Context, type Effect, type Option } from "effect";
import type { GitHubFailure } from "../failure";

export interface GitHubToken {
  readonly accessToken: string;
  /** Only so an answer holding it is refused; no call of GitHub's API carries it. */
  readonly maybeRefreshToken: Option.Option<string>;
}

/** A path as segments, each escaped on its own, so no value in one can reach another part of GitHub's API. */
export interface ApiCall {
  readonly token: GitHubToken;
  readonly path: ReadonlyArray<string>;
}

export interface ApiRead extends ApiCall {
  readonly query: Readonly<Record<string, string>>;
}

export interface ApiWrite extends ApiCall {
  readonly method: "POST" | "PATCH";
  readonly body: Readonly<Record<string, unknown>>;
}

export interface GitHubAnswer {
  readonly status: number;
  /** The `Location` header, whose address is never requested here. */
  readonly maybeLocation: Option.Option<string>;
  readonly text: string;
}

/** GitHub over HTTPS. No redirect is followed, so a token reaches only the host a request names. */
export interface IGitHubHttp {
  read(request: ApiRead): Effect.fn.Return<GitHubAnswer, GitHubFailure>;
  write(request: ApiWrite): Effect.fn.Return<GitHubAnswer, GitHubFailure>;
  remove(request: ApiCall): Effect.fn.Return<GitHubAnswer, GitHubFailure>;
  /** GitHub's OAuth token endpoint, authenticated as the OAuth app. */
  oauthToken(form: Readonly<Record<string, string>>): Effect.fn.Return<GitHubAnswer, GitHubFailure>;
  deviceCode(scope: string): Effect.fn.Return<GitHubAnswer, GitHubFailure>;
  deviceToken(deviceCode: string): Effect.fn.Return<GitHubAnswer, GitHubFailure>;
  /** Ends one access token. Never the app's whole grant, which would end every GitHub CLI sign-in the person has. */
  endToken(token: GitHubToken): Effect.fn.Return<GitHubAnswer, GitHubFailure>;
}

export class GitHubHttp extends Context.Service<GitHubHttp, IGitHubHttp>()("GitHubHttp") {}
