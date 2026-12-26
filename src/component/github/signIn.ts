import { Data, Effect, Option, Schema, pipe } from "effect";
import { EXPIRING_TOKEN_SCOPE } from "../../oauth-app";
import { decoded, succeeded, unexpected } from "./answers";
import { sameScopes, scopeParameter } from "./credential";
import { GitHubFailure, gitHubFailure } from "./failure";
import { GitHubHttp, type GitHubToken } from "./http/interface";

/** Exchanges the one-time code, renews the sealed credential, and ends this sign-in. */

export interface Credential {
  readonly blob: string;
  readonly maybeExpiresAt: Option.Option<number>;
  readonly refreshable: boolean;
}

const ConnectBlob = Schema.fromJsonString(
  Schema.Union([Schema.Struct({ code: Schema.String, codeVerifier: Schema.String, redirectUri: Schema.String }), Schema.Struct({ deviceCode: Schema.String })]),
);

/**
 * The scopes of a credential sealed before credentials named theirs: jive-connector-git-host-github and
 * jive-connector-static-site-host-github-pages kept a token only with exactly these.
 */
const SCOPES_BEFORE_THEY_WERE_STORED: ReadonlyArray<string> = ["repo", "read:org"];

export const deviceRefusals = {
  pending: "GitHub is waiting for authorization.",
  slowDown: "GitHub asked for a longer polling interval.",
  denied: "GitHub authorization was declined.",
  expired: "The GitHub verification code expired.",
};

const deviceErrors = new Map<string, keyof typeof deviceRefusals>([
  ["authorization_pending", "pending"],
  ["slow_down", "slowDown"],
  ["access_denied", "denied"],
  ["expired_token", "expired"],
  ["token_expired", "expired"],
]);

const DeviceCode = Schema.fromJsonString(
  Schema.Struct({
    device_code: Schema.String,
    user_code: Schema.String,
    verification_uri: Schema.String,
    interval: Schema.Number,
    expires_in: Schema.Number,
  }),
);

export const verificationUrl = "https://github.com/login/device";

export function* startDevice({ scopes }: { readonly scopes: ReadonlyArray<string> }) {
  const http = yield* GitHubHttp;
  const startedAt = Date.now();
  const answer = yield* http.deviceCode(scopeParameter(scopes));
  const doing = "starting GitHub authorization";
  if (!succeeded(answer)) return yield* unexpected({ answer, doing });
  const grant = yield* decoded({ schema: DeviceCode, answer, doing });
  if (
    grant.verification_uri !== verificationUrl ||
    !/^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(grant.user_code) ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(grant.device_code) ||
    !Number.isSafeInteger(grant.interval) ||
    grant.interval < 1 ||
    grant.interval > 900 ||
    !Number.isSafeInteger(grant.expires_in) ||
    grant.expires_in < 1 ||
    grant.expires_in > 900
  ) {
    return yield* gitHubFailure("GitHub returned an invalid device authorization request.");
  }
  return {
    userCode: grant.user_code,
    deviceCode: grant.device_code,
    expiresAt: startedAt + grant.expires_in * 1000,
    intervalMs: grant.interval * 1000,
  };
}

/** The sealed credential. Organizations hold these bytes, so its keys, their order and its null stay as they are. */
const StoredToken = Schema.fromJsonString(
  Schema.Struct({
    accessToken: Schema.String,
    refreshToken: Schema.OptionFromNullOr(Schema.String),
    scopes: Schema.OptionFromOptionalKey(Schema.Array(Schema.String)),
  }),
);
const storedTokenOf = Schema.decodeUnknownOption(StoredToken);
const blobOf = Schema.encodeSync(StoredToken);

/** GitHub answers 200 for a refused exchange too, with `error` in the body. */
const TokenAnswer = Schema.fromJsonString(
  Schema.Struct({
    access_token: Schema.OptionFromOptionalKey(Schema.String),
    token_type: Schema.OptionFromOptionalKey(Schema.String),
    scope: Schema.OptionFromOptionalKey(Schema.String),
    expires_in: Schema.OptionFromOptionalKey(Schema.Number),
    refresh_token: Schema.OptionFromOptionalKey(Schema.String),
    error: Schema.OptionFromOptionalKey(Schema.String),
  }),
);

const User = Schema.fromJsonString(Schema.Struct({ id: Schema.Number, login: Schema.String }));

const namesOf = (scope: string): ReadonlyArray<string> => scope.split(/[\s,]+/).filter((name) => name !== "" && name !== EXPIRING_TOKEN_SCOPE);

/** The scopes a sealed credential holds. */
export const scopesOf = (blob: string): ReadonlyArray<string> =>
  pipe(storedTokenOf(blob), Option.match({ onNone: () => [], onSome: ({ scopes }) => Option.getOrElse(scopes, () => SCOPES_BEFORE_THEY_WERE_STORED) }));

/** The token GitHub's own calls carry, out of a sealed blob. A blob this connector didn't write holds none. */
export const tokenOf = (blob: string): GitHubToken =>
  pipe(
    storedTokenOf(blob),
    Option.match({
      onNone: (): GitHubToken => ({ accessToken: "", maybeRefreshToken: Option.none() }),
      onSome: ({ accessToken, refreshToken }) => ({ accessToken, maybeRefreshToken: refreshToken }),
    }),
  );

/** Every secret in the token. Never an empty text, which every answer would hold. */
export const secretsOf = ({ accessToken, maybeRefreshToken }: GitHubToken): ReadonlyArray<string> =>
  [accessToken, ...Option.toArray(maybeRefreshToken)].filter((secret) => secret !== "");

/** Ends this one token at GitHub. One already ended is fine. */
export function* endToken(token: GitHubToken): Effect.fn.Return<void, GitHubFailure, GitHubHttp> {
  const http = yield* GitHubHttp;
  const answer = yield* http.endToken(token);
  if (!succeeded(answer) && answer.status !== 404 && answer.status !== 422) return yield* unexpected({ answer, doing: "ending the token" });
}

/** What GitHub's token endpoint is given: a form it answers at once, or a device code, which a person approves meanwhile. */
type TokenRequest = Data.TaggedEnum<{
  Form: { readonly form: Readonly<Record<string, string>> };
  DeviceCode: { readonly deviceCode: string };
}>;
const TokenRequest = Data.taggedEnum<TokenRequest>();

/** Asks the token endpoint, and keeps a token only when it has exactly the scopes asked for. */
function* askForToken({
  request,
  doing,
  scopes,
}: {
  readonly request: TokenRequest;
  readonly doing: string;
  readonly scopes: ReadonlyArray<string>;
}): Effect.fn.Return<{ readonly token: GitHubToken; readonly credential: Credential }, GitHubFailure, GitHubHttp> {
  const http = yield* GitHubHttp;
  // Measured before the request, so the expiry is never later than GitHub's.
  const askedAt = Date.now();
  const answer = yield* request._tag === "DeviceCode" ? http.deviceToken(request.deviceCode) : http.oauthToken(request.form);
  if (!succeeded(answer)) return yield* gitHubFailure(`${doing}: GitHub answered ${answer.status}`);
  const body = yield* decoded({ schema: TokenAnswer, answer, doing });
  const maybeDeviceRefusal =
    request._tag === "DeviceCode" ? Option.flatMap(body.error, (error) => Option.fromUndefinedOr(deviceErrors.get(error))) : Option.none();
  if (Option.isSome(maybeDeviceRefusal)) {
    return yield* new GitHubFailure({ message: deviceRefusals[maybeDeviceRefusal.value], maybeCode: maybeDeviceRefusal, signInExpired: false });
  }
  if (Option.isSome(body.error) || Option.isNone(body.access_token) || !Option.exists(body.token_type, (type) => type.toLowerCase() === "bearer")) {
    return yield* new GitHubFailure({
      message: `${doing}: GitHub refused (${Option.getOrElse(body.error, () => "no token in its answer")}); connect GitHub again`,
      maybeCode: Option.none(),
      signInExpired: Option.contains(body.error, "bad_refresh_token"),
    });
  }
  const token = { accessToken: body.access_token.value, maybeRefreshToken: body.refresh_token };
  const granted = namesOf(Option.getOrElse(body.scope, () => ""));
  if (!sameScopes({ granted, asked: scopes })) {
    yield* Effect.ignore(Effect.gen(() => endToken(token)));
    return yield* gitHubFailure(`${doing}: GitHub gave the scopes "${granted.join(" ")}" where "${scopes.join(" ")}" were asked for, so the token was ended`);
  }
  return {
    token,
    credential: {
      blob: blobOf({ accessToken: token.accessToken, refreshToken: token.maybeRefreshToken, scopes: Option.some(scopes) }),
      maybeExpiresAt: Option.map(body.expires_in, (seconds) => askedAt + seconds * 1000),
      refreshable: Option.isSome(body.refresh_token),
    },
  };
}

export function* exchange({
  blob,
  scopes,
}: {
  readonly blob: string;
  readonly scopes: ReadonlyArray<string>;
}): Effect.fn.Return<{ readonly credential: Credential; readonly account: { readonly id: string; readonly name: string } }, GitHubFailure, GitHubHttp> {
  const doing = "connecting GitHub";
  const maybeBrought = Schema.decodeUnknownOption(ConnectBlob)(blob);
  if (Option.isNone(maybeBrought)) return yield* gitHubFailure(`${doing}: what the connect code brought isn't a GitHub sign-in`);
  const brought = maybeBrought.value;
  const request =
    "deviceCode" in brought
      ? TokenRequest.DeviceCode({ deviceCode: brought.deviceCode })
      : TokenRequest.Form({ form: { code: brought.code, code_verifier: brought.codeVerifier, redirect_uri: brought.redirectUri } });
  const { token, credential } = yield* askForToken({ request, doing, scopes });
  const http = yield* GitHubHttp;
  const account = yield* pipe(
    Effect.gen(function* () {
      const answer = yield* http.read({ token, path: ["user"], query: {} });
      if (!succeeded(answer)) return yield* unexpected({ answer, doing });
      return yield* decoded({ schema: User, answer, doing });
    }),
    // A connection is stored only with its account, so a token whose account can't be read isn't left behind.
    Effect.tapError(() => Effect.ignore(Effect.gen(() => endToken(token)))),
  );
  return { credential, account: { id: String(account.id), name: account.login } };
}

export function* refresh({ blob }: { readonly blob: string }): Effect.fn.Return<Credential, GitHubFailure, GitHubHttp> {
  const doing = "renewing the GitHub sign-in";
  const { maybeRefreshToken } = tokenOf(blob);
  if (Option.isNone(maybeRefreshToken)) return yield* gitHubFailure(`${doing}: the credential has no refresh token`);
  // GitHub renews a token with the scopes it had, so the renewed one must still have exactly those.
  const request = TokenRequest.Form({ form: { grant_type: "refresh_token", refresh_token: maybeRefreshToken.value } });
  const { credential } = yield* askForToken({ request, doing, scopes: scopesOf(blob) });
  return credential;
}
