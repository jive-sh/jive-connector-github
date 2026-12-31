import { Effect, Layer, Option, pipe } from "effect";
import { FetchHttpClient, Headers, HttpClient, HttpClientRequest } from "effect/http";
import { OAUTH_CLIENT_ID, OAUTH_CLIENT_SECRET } from "../../../oauth-app";
import { gitHubFailure, refusedToken, SIGN_IN_REFUSED_STATUS, type GitHubFailure } from "../failure";
import {
  GitHubHttp,
  type ApiConditionalRead,
  type ApiRead,
  type ApiWrite,
  type AppApiPost,
  type AppApiRead,
  type GitHubAnswer,
  type GitHubAppInstallationToken,
  type GitHubToken,
  type IGitHubHttp,
} from "./interface";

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

  *read({ token, path, query }: ApiRead): Effect.fn.Return<GitHubAnswer, GitHubFailure> {
    return yield* this.api({ token, path, request: pipe(HttpClientRequest.get(this.addressOf(path)), HttpClientRequest.setUrlParams(query)) });
  }

  *readConditional({ token, path, query, maybeIfNoneMatch }: ApiConditionalRead): Effect.fn.Return<GitHubAnswer, GitHubFailure> {
    const base = pipe(HttpClientRequest.get(this.addressOf(path)), HttpClientRequest.setUrlParams(query));
    const request = Option.match(maybeIfNoneMatch, {
      onNone: () => base,
      onSome: (etag) => HttpClientRequest.setHeader(base, "if-none-match", etag),
    });
    return yield* this.api({ token, path, request });
  }

  *write({ token, method, path, body }: ApiWrite): Effect.fn.Return<GitHubAnswer, GitHubFailure> {
    const request = pipe(HttpClientRequest.make(method)(this.addressOf(path)), HttpClientRequest.bodyText(JSON.stringify(body), "application/json"));
    return yield* this.api({ token, path, request });
  }

  *appRead({ appJwt, path }: AppApiRead): Effect.fn.Return<GitHubAnswer, GitHubFailure> {
    const request = HttpClientRequest.bearerToken(HttpClientRequest.get(this.addressOf(path)), appJwt);
    return yield* this.send({ request, named: `GET /${path.join("/")}` });
  }

  *appPost({ appJwt, path, body }: AppApiPost): Effect.fn.Return<GitHubAnswer, GitHubFailure> {
    const request = pipe(
      HttpClientRequest.post(this.addressOf(path)),
      HttpClientRequest.bearerToken(appJwt),
      HttpClientRequest.bodyText(JSON.stringify(body), "application/json"),
    );
    return yield* this.send({ request, named: `POST /${path.join("/")}` });
  }

  private addressOf(path: ReadonlyArray<string>): string {
    return `${this.addresses.api}/${path.map(encodeURIComponent).join("/")}`;
  }

  /** Sends a request with the connection's token, and says so when GitHub no longer accepts it. */
  private *api({
    token,
    path,
    request,
  }: {
    readonly token: GitHubToken;
    readonly path: ReadonlyArray<string>;
    readonly request: HttpClientRequest.HttpClientRequest;
  }): Effect.fn.Return<GitHubAnswer, GitHubFailure> {
    const named = `${request.method} /${path.join("/")}`;
    const answer = yield* this.send({ request: HttpClientRequest.bearerToken(request, token.accessToken), named });
    return answer.status === SIGN_IN_REFUSED_STATUS ? yield* refusedToken(named) : answer;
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
      request: pipe(HttpClientRequest.post(this.addresses.web + path), HttpClientRequest.bodyUrlParams({ client_id: OAUTH_CLIENT_ID, ...form })),
      named: `POST ${path}`,
    });
  }

  *endToken(token: GitHubToken): Effect.fn.Return<GitHubAnswer, GitHubFailure> {
    return yield* this.send(
      {
        request: pipe(
          HttpClientRequest.make("DELETE")(`${this.addresses.api}/applications/${OAUTH_CLIENT_ID}/token`),
          HttpClientRequest.basicAuth(OAUTH_CLIENT_ID, OAUTH_CLIENT_SECRET),
          HttpClientRequest.bodyText(JSON.stringify({ access_token: token.accessToken }), "application/json"),
        ),
        named: "DELETE /applications/{client_id}/token",
      },
      "application/vnd.github+json",
    );
  }

  *endInstallationToken(token: GitHubAppInstallationToken): Effect.fn.Return<GitHubAnswer, GitHubFailure> {
    return yield* this.send({
      request: pipe(HttpClientRequest.make("DELETE")(`${this.addresses.api}/installation/token`), HttpClientRequest.bearerToken(token.accessToken)),
      named: "DELETE /installation/token",
    });
  }

  private *send(
    {
      request,
      named,
    }: {
      readonly request: HttpClientRequest.HttpClientRequest;
      readonly named: string;
    },
    accept = "application/json",
  ): Effect.fn.Return<GitHubAnswer, GitHubFailure> {
    if (!mayReceiveToken(this.addresses.api) || !mayReceiveToken(this.addresses.web)) {
      return yield* gitHubFailure("GitHub's address isn't HTTPS, so nothing was sent");
    }
    const exchange = Effect.gen({ self: this }, function* () {
      const response = yield* this.client.execute(
        pipe(request, HttpClientRequest.setHeaders({ accept, "x-github-api-version": API_VERSION, "user-agent": "jive-connector" })),
      );
      return {
        status: response.status,
        maybeLocation: Headers.get(response.headers, "location"),
        maybeEtag: Headers.get(response.headers, "etag"),
        text: yield* response.text,
      };
    });
    return yield* pipe(
      exchange,
      Effect.timeout(TIMEOUT),
      // The cause is dropped: an HTTP client's error can print its request, headers included.
      Effect.mapError(() => gitHubFailure(`GitHub didn't answer ${named}`)),
    );
  }
}

export const gitHubHttpLayer = (addresses: GitHubAddresses): Layer.Layer<GitHubHttp> =>
  pipe(
    Layer.effect(
      GitHubHttp,
      Effect.map(HttpClient.HttpClient, (client) => new GitHubHttpImpl(client, addresses)),
    ),
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(Layer.succeed(FetchHttpClient.RequestInit, { redirect: "manual" })),
  );
