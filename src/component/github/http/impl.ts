import { Effect, Layer, pipe } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { OAUTH_CLIENT_ID, OAUTH_CLIENT_SECRET } from "../../../oauth-app";
import { GitHubFailure } from "../failure";
import { GitHubHttp, type ApiRequest, type GitHubAnswer, type GitHubToken, type IGitHubHttp } from "./interface";

const API_VERSION = "2026-03-10";
const TIMEOUT = "20 seconds";

export interface GitHubAddresses {
  readonly api: string;
  readonly web: string;
}

export const GITHUB: GitHubAddresses = { api: "https://api.github.com", web: "https://github.com" };

/** An address a token may be sent to: HTTPS, or this machine, where tests serve a fake. */
export const mayReceiveToken = (address: string): boolean => {
  if (!URL.canParse(address)) return false;
  const url = new URL(address);
  return url.protocol === "https:" || (url.protocol === "http:" && url.hostname === "127.0.0.1");
};

class GitHubHttpImpl implements IGitHubHttp {
  constructor(
    private readonly client: HttpClient.HttpClient,
    private readonly addresses: GitHubAddresses,
  ) {}

  apiUrl(path: ReadonlyArray<string>): string {
    return `${this.addresses.api}/${path.map(encodeURIComponent).join("/")}`;
  }

  *api({ token, method, path, query, body }: ApiRequest): Effect.fn.Return<GitHubAnswer, GitHubFailure> {
    const request = pipe(
      HttpClientRequest.make(method)(this.apiUrl(path)),
      HttpClientRequest.setUrlParams(query ?? {}),
      HttpClientRequest.bearerToken(token.accessToken),
    );
    return yield* this.send({
      request: body === undefined ? request : pipe(request, HttpClientRequest.bodyText(JSON.stringify(body), "application/json")),
      named: `${method} /${path.join("/")}`,
    });
  }

  *oauthToken(form: Readonly<Record<string, string>>): Effect.fn.Return<GitHubAnswer, GitHubFailure> {
    return yield* this.send({
      request: pipe(
        HttpClientRequest.post(`${this.addresses.web}/login/oauth/access_token`),
        HttpClientRequest.bodyUrlParams({ client_id: OAUTH_CLIENT_ID, client_secret: OAUTH_CLIENT_SECRET, ...form }),
      ),
      named: "POST /login/oauth/access_token",
    });
  }

  *deviceCode(scope: string): Effect.fn.Return<GitHubAnswer, GitHubFailure> {
    return yield* this.deviceRequest("/login/device/code", { scope });
  }

  *deviceToken(deviceCode: string): Effect.fn.Return<GitHubAnswer, GitHubFailure> {
    return yield* this.deviceRequest("/login/oauth/access_token", {
      device_code: deviceCode,
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
    });
  }

  private *deviceRequest(path: string, form: Readonly<Record<string, string>>): Effect.fn.Return<GitHubAnswer, GitHubFailure> {
    return yield* this.send({
      request: pipe(
        HttpClientRequest.post(this.addresses.web + path),
        HttpClientRequest.bodyUrlParams({ client_id: OAUTH_CLIENT_ID, ...form }),
      ),
      named: `POST ${path}`,
    });
  }

  *endToken(token: GitHubToken): Effect.fn.Return<GitHubAnswer, GitHubFailure> {
    return yield* this.send({
      request: pipe(
        HttpClientRequest.make("DELETE")(`${this.addresses.api}/applications/${OAUTH_CLIENT_ID}/token`),
        HttpClientRequest.basicAuth(OAUTH_CLIENT_ID, OAUTH_CLIENT_SECRET),
        HttpClientRequest.bodyText(JSON.stringify({ access_token: token.accessToken }), "application/json"),
      ),
      named: "DELETE /applications/{client_id}/token",
    });
  }

  private *send({ request, named }: { readonly request: HttpClientRequest.HttpClientRequest; readonly named: string }): Effect.fn.Return<GitHubAnswer, GitHubFailure> {
    if (!mayReceiveToken(this.addresses.api) || !mayReceiveToken(this.addresses.web)) {
      return yield* new GitHubFailure({ message: "GitHub's address isn't HTTPS, so nothing was sent" });
    }
    const exchange = Effect.gen({ self: this }, function* () {
      const response = yield* this.client.execute(pipe(
        request,
        HttpClientRequest.setHeaders({ accept: "application/json", "x-github-api-version": API_VERSION, "user-agent": "jive-connector" }),
      ));
      const scopes = response.headers["x-oauth-scopes"];
      return {
        status: response.status, location: response.headers["location"] ?? null, text: yield* response.text,
        ...(scopes === undefined ? {} : { oauthScopes: scopes.split(",").map((name) => name.trim()) }),
      };
    });
    return yield* pipe(
      exchange,
      Effect.timeout(TIMEOUT),
      // The cause is dropped: an HTTP client's error can print its request, headers included.
      Effect.mapError(() => new GitHubFailure({ message: `GitHub didn't answer ${named}` })),
    );
  }
}

export const gitHubHttpLayer = (addresses: GitHubAddresses): Layer.Layer<GitHubHttp> => pipe(
  Layer.effect(GitHubHttp, Effect.map(HttpClient.HttpClient, (client) => new GitHubHttpImpl(client, addresses))),
  Layer.provide(FetchHttpClient.layer),
  Layer.provide(Layer.succeed(FetchHttpClient.RequestInit, { redirect: "manual" })),
);
