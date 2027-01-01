import { Data, Effect, Option, Schema, pipe } from "effect";
import { GITHUB_APP_OPTION_ID, GITHUB_CUSTOM_APP_OPTION_ID, INDIVIDUAL_ACCOUNT_OPTION_ID } from "../../identity";
import { EXPIRING_TOKEN_SCOPE } from "../../oauth-app";
import { decoded, succeeded, unexpected } from "./answers";
import { createPemGitHubAppJwtSigner, GITHUB_APP_BOT_LOGIN, normalizeGitHubAppPrivateKeyPem, type GitHubAppConfig, type GitHubAppJwtSigner } from "./appAuth";
import { githubAppResourceTypesCoveredBy, missingGitHubAppPermissions, resourceTypesCoveredBy, sameScopes, type RequestedResource } from "./credential";
import { GitHubFailure, gitHubFailure } from "./failure";
import { GitHubHttp, isGitHubAppToken, type GitHubAppMode, type GitHubToken } from "./http/interface";
import { isNumericId } from "./names";

const APP_ACCOUNT_PREFIX = "app:";
const CUSTOM_APP_ACCOUNT_PREFIX = "custom-app:";

export const legacyMethod = ({ id }: { readonly id: string; readonly name: string }): Option.Option<string> => {
  if (isNumericId(id)) return Option.some(INDIVIDUAL_ACCOUNT_OPTION_ID);
  if (id.startsWith(APP_ACCOUNT_PREFIX) && isNumericId(id.slice(APP_ACCOUNT_PREFIX.length))) return Option.some(GITHUB_APP_OPTION_ID);
  if (id.startsWith(CUSTOM_APP_ACCOUNT_PREFIX)) {
    const parts = id.slice(CUSTOM_APP_ACCOUNT_PREFIX.length).split(":");
    if (parts.length === 2 && parts.every(isNumericId)) return Option.some(GITHUB_CUSTOM_APP_OPTION_ID);
  }
  return Option.none();
};

/** Exchanges the one-time code or GitHub App installation, renews the sealed credential, and ends this sign-in. */

export interface Credential {
  readonly blob: string;
  readonly maybeExpiresAt: Option.Option<number>;
  readonly refreshable: boolean;
}

const CustomAppBlobFields = {
  appId: Schema.String,
  installationId: Schema.Union([Schema.Int.check(Schema.isGreaterThan(0)), Schema.String]),
  privateKey: Schema.OptionFromOptionalKey(Schema.String),
  webhookSecret: Schema.OptionFromOptionalKey(Schema.String),
};

const ConnectBlob = Schema.fromJsonString(
  Schema.Union([
    Schema.Struct({ code: Schema.String, codeVerifier: Schema.String, redirectUri: Schema.String }),
    Schema.Struct({ deviceCode: Schema.String }),
    Schema.Struct({ kind: Schema.Literal("github-app"), owner: Schema.String }),
    Schema.Struct({
      kind: Schema.Literal("custom-app"),
      ...CustomAppBlobFields,
    }),
    Schema.Struct(CustomAppBlobFields),
  ]),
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
  invalidSshKey: "The organization's SSH public key is not a valid OpenSSH public key.",
  invalidSshRequest: "This approval does not match a pending SSH key request. Start setup again.",
  wrongSshAccount: "A different GitHub account approved the request. Start setup again with the connected account.",
  sshPermission: "GitHub did not grant the requested SSH key permissions. Start setup again.",
  sshInstall: "GitHub could not add both SSH key entries. Check your GitHub SSH keys and try setup again.",
  sshVerification: "GitHub could not confirm both SSH key entries. Check your GitHub SSH keys and verify again.",
  installationPending: "Waiting for the GitHub App to be installed on GitHub.",
  installationSuspended: "The GitHub App installation is suspended on GitHub. Unsuspend it in GitHub settings and try again.",
  missingPermissions:
    "The GitHub App installation is missing required permissions for the selected resources. Update the app's permissions on GitHub and try again.",
  appNotConfigured: "GitHub App is not configured on this server (GITHUB_APP_PRIVATE_KEY is missing or invalid).",
  invalidCustomApp: "Custom GitHub App requires a numeric appId and a positive numeric installationId.",
  missingPrivateKey: "Custom GitHub App requires its own private key (.pem); it cannot fall back to Jive's GitHub App key.",
  invalidPrivateKey: "Custom GitHub App private key is not a valid PEM or base64-encoded RSA private key.",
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
    verification_uri_complete: Schema.OptionFromOptionalKey(Schema.String),
    interval: Schema.Number,
    expires_in: Schema.Number,
  }),
);

export const verificationUrl = "https://github.com/login/device";

export function* startDevice(scope: string) {
  const http = yield* GitHubHttp;
  const startedAt = Date.now();
  const answer = yield* http.deviceCode(scope);
  const doing = "starting GitHub authorization";
  if (!succeeded(answer)) return yield* unexpected({ answer, doing });
  const grant = yield* decoded({ schema: DeviceCode, answer, doing });
  if (
    grant.verification_uri !== verificationUrl ||
    grant.user_code === grant.device_code ||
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
  const maybeComplete = Option.filter(grant.verification_uri_complete, (url) => url === `${verificationUrl}?user_code=${grant.user_code}`);
  return {
    ...(Option.isSome(maybeComplete) ? { verificationUrlComplete: maybeComplete.value } : {}),
    userCode: grant.user_code,
    deviceCode: grant.device_code,
    expiresAt: startedAt + grant.expires_in * 1000,
    intervalMs: grant.interval * 1000,
  };
}

/**
 * Sealed OAuth credential. Existing organizations hold these exact bytes without a `kind` field, so encoding keeps the
 * legacy keys, order, and null while decoding accepts both legacy blobs and explicit `kind: "oauth"` blobs.
 */
const StoredOAuthToken = Schema.fromJsonString(
  Schema.Struct({
    accessToken: Schema.String,
    refreshToken: Schema.OptionFromNullOr(Schema.String),
    scopes: Schema.OptionFromOptionalKey(Schema.Array(Schema.String)),
  }),
);
const StoredTaggedOAuthToken = Schema.fromJsonString(
  Schema.Struct({
    kind: Schema.Literals(["oauth", "personal-account", "individual-account"]),
    accessToken: Schema.String,
    refreshToken: Schema.OptionFromNullOr(Schema.String),
    scopes: Schema.OptionFromOptionalKey(Schema.Array(Schema.String)),
  }),
);

/** Sealed GitHub App installation credential, refreshed automatically via App JWT before its 1-hour expiry. */
const StoredGitHubAppToken = Schema.fromJsonString(
  Schema.Struct({
    kind: Schema.Literal("github-app"),
    accessToken: Schema.String,
    installationId: Schema.Int.check(Schema.isGreaterThan(0)),
    appId: Schema.String,
    owner: Schema.String,
    ownerType: Schema.Literals(["Organization", "User"]),
    permissions: Schema.Record(Schema.String, Schema.String),
    appMode: Schema.OptionFromOptionalKey(Schema.Literals(["jive-app", "custom-app"])),
    privateKeyPem: Schema.OptionFromOptionalKey(Schema.String),
    webhookSecret: Schema.OptionFromOptionalKey(Schema.String),
  }),
);

const storedAppTokenOf = Schema.decodeUnknownOption(StoredGitHubAppToken);
const storedOAuthTokenOf = (blob: string) =>
  Option.orElse(Schema.decodeUnknownOption(StoredTaggedOAuthToken)(blob), () => Schema.decodeUnknownOption(StoredOAuthToken)(blob));
const oauthBlobOf = Schema.encodeSync(StoredOAuthToken);
const appBlobOf = Schema.encodeSync(StoredGitHubAppToken);

/** GitHub answers 200 for a refused exchange too, with `error` in the body. */
export const TokenAnswer = Schema.fromJsonString(
  Schema.Struct({
    access_token: Schema.OptionFromOptionalKey(Schema.String),
    token_type: Schema.OptionFromOptionalKey(Schema.String),
    scope: Schema.OptionFromOptionalKey(Schema.String),
    expires_in: Schema.OptionFromOptionalKey(Schema.Number),
    refresh_token: Schema.OptionFromOptionalKey(Schema.String),
    error: Schema.OptionFromOptionalKey(Schema.String),
  }),
);

const InstallationAnswer = Schema.fromJsonString(
  Schema.Struct({
    id: Schema.Int.check(Schema.isGreaterThan(0)),
    account: Schema.Struct({
      login: Schema.String,
      type: Schema.Literals(["Organization", "User"]),
    }),
    permissions: Schema.Record(Schema.String, Schema.String),
    suspended_at: Schema.OptionFromOptionalNullOr(Schema.String),
    app_slug: Schema.OptionFromOptionalKey(Schema.String),
  }),
);

const InstallationTokenAnswer = Schema.fromJsonString(
  Schema.Struct({
    token: Schema.String,
    expires_at: Schema.String,
    permissions: Schema.OptionFromOptionalKey(Schema.Record(Schema.String, Schema.String)),
  }),
);

const User = Schema.fromJsonString(Schema.Struct({ id: Schema.Number, login: Schema.String }));

const namesOf = (scope: string): ReadonlyArray<string> => scope.split(/[\s,]+/).filter((name) => name !== "" && name !== EXPIRING_TOKEN_SCOPE);

/** The OAuth scopes a sealed credential holds (empty for non-OAuth or unreadable blobs). */
export const scopesOf = (blob: string): ReadonlyArray<string> => {
  if (Option.isSome(storedAppTokenOf(blob))) return [];
  return pipe(
    storedOAuthTokenOf(blob),
    Option.match({ onNone: () => [], onSome: ({ scopes }) => Option.getOrElse(scopes, () => SCOPES_BEFORE_THEY_WERE_STORED) }),
  );
};

/** Extracts the sealed installation ID and webhook secret from an opened GitHub App credential blob, if present. */
export const storedAppWebhookSecretOf = (blob: string): Option.Option<{ readonly installationId: number; readonly webhookSecret: string }> =>
  Option.flatMap(storedAppTokenOf(blob), (stored) =>
    Option.map(
      Option.filter(
        Option.map(stored.webhookSecret, (value) => value.trim()),
        (value) => value.length > 0,
      ),
      (webhookSecret) => ({ installationId: stored.installationId, webhookSecret }),
    ),
  );

/** Extracts custody metadata (`installationId`, `appId`, `maybeAppMode`, `hasPrivateKey`, `maybeWebhookSecret`) from an opened GitHub App blob. */
export const storedAppMetadataOf = (
  blob: string,
): Option.Option<{
  readonly installationId: number;
  readonly appId: string;
  readonly maybeAppMode: Option.Option<GitHubAppMode>;
  readonly hasPrivateKey: boolean;
  readonly maybeWebhookSecret: Option.Option<string>;
}> =>
  Option.map(storedAppTokenOf(blob), (stored) => {
    const maybeWebhookSecret = Option.filter(
      Option.map(stored.webhookSecret, (value) => value.trim()),
      (value) => value.length > 0,
    );
    const hasPrivateKey = Option.isSome(
      Option.filter(
        Option.map(stored.privateKeyPem, (value) => value.trim()),
        (value) => value.length > 0,
      ),
    );
    return {
      installationId: stored.installationId,
      appId: stored.appId.trim(),
      maybeAppMode: stored.appMode,
      hasPrivateKey,
      maybeWebhookSecret,
    };
  });

export type ResolvedGitHubAppSigner =
  | { readonly status: "ready"; readonly mode: GitHubAppMode; readonly appId: string; readonly signer: GitHubAppJwtSigner }
  | { readonly status: "jiveAppNotConfigured" }
  | { readonly status: "customAppMissingPrivateKey" }
  | { readonly status: "invalidAppId" };

/**
 * Resolves the RS256 JWT signer for a stored GitHub App connection under strict multi-tenant custody isolation:
 * - `jive-app` exclusively uses Jive's configured `GITHUB_APP_ID` + `GITHUB_APP_PRIVATE_KEY`.
 * - `custom-app` strictly requires its own sealed `privateKeyPem` with ZERO fallback to Jive's env key.
 * - Legacy blobs without an explicit `appMode` are treated as `custom-app` whenever they carry a `privateKeyPem` or
 *   their `appId` differs from Jive's configured `GITHUB_APP_ID`, failing closed when `privateKeyPem` is missing.
 */
export const resolveGitHubAppSigner = ({
  appId,
  maybeAppMode,
  maybePrivateKeyPem,
  maybeAppConfig,
}: {
  readonly appId: string;
  readonly maybeAppMode: Option.Option<GitHubAppMode>;
  readonly maybePrivateKeyPem: Option.Option<string>;
  readonly maybeAppConfig: Option.Option<GitHubAppConfig>;
}): ResolvedGitHubAppSigner => {
  const trimmedAppId = appId.trim();
  const maybeNonEmptyKey = Option.filter(
    Option.map(maybePrivateKeyPem, (value) => value.trim()),
    (value) => value.length > 0,
  );

  if (Option.contains(maybeAppMode, "custom-app")) {
    if (!isNumericId(trimmedAppId)) return { status: "invalidAppId" };
    if (Option.isNone(maybeNonEmptyKey)) return { status: "customAppMissingPrivateKey" };
    return {
      status: "ready",
      mode: "custom-app",
      appId: trimmedAppId,
      signer: createPemGitHubAppJwtSigner(trimmedAppId, maybeNonEmptyKey.value),
    };
  }

  if (Option.contains(maybeAppMode, "jive-app")) {
    if (Option.isNone(maybeAppConfig)) return { status: "jiveAppNotConfigured" };
    const config = maybeAppConfig.value;
    if (trimmedAppId.length > 0 && trimmedAppId !== config.appId) return { status: "invalidAppId" };
    return {
      status: "ready",
      mode: "jive-app",
      appId: config.appId,
      signer: createPemGitHubAppJwtSigner(config.appId, config.privateKey),
    };
  }

  // Legacy blob created before explicit `appMode`:
  if (Option.isSome(maybeNonEmptyKey)) {
    if (!isNumericId(trimmedAppId)) return { status: "invalidAppId" };
    return {
      status: "ready",
      mode: "custom-app",
      appId: trimmedAppId,
      signer: createPemGitHubAppJwtSigner(trimmedAppId, maybeNonEmptyKey.value),
    };
  }
  if (Option.isNone(maybeAppConfig)) return { status: "jiveAppNotConfigured" };
  const config = maybeAppConfig.value;
  if (trimmedAppId.length > 0 && trimmedAppId !== config.appId) {
    return { status: "customAppMissingPrivateKey" };
  }
  return {
    status: "ready",
    mode: "jive-app",
    appId: config.appId,
    signer: createPemGitHubAppJwtSigner(config.appId, config.privateKey),
  };
};

/** The token GitHub's own calls carry, out of a sealed blob. A blob this connector didn't write holds none. */
export const tokenOf = (blob: string): GitHubToken => {
  const maybeApp = storedAppTokenOf(blob);
  if (Option.isSome(maybeApp)) {
    const {
      accessToken,
      installationId,
      appId,
      owner,
      ownerType,
      appMode: maybeAppMode,
      privateKeyPem: maybePrivateKeyPem,
      webhookSecret: maybeWebhookSecret,
    } = maybeApp.value;
    return {
      kind: "github-app",
      accessToken,
      maybeRefreshToken: Option.none(),
      installationId,
      appId,
      owner,
      ownerType,
      maybeAppMode,
      maybePrivateKeyPem,
      maybeWebhookSecret,
    };
  }
  return pipe(
    storedOAuthTokenOf(blob),
    Option.match({
      onNone: (): GitHubToken => ({ accessToken: "", maybeRefreshToken: Option.none() }),
      onSome: ({ accessToken, refreshToken }) => ({ accessToken, maybeRefreshToken: refreshToken }),
    }),
  );
};

/** Every secret in the token. Never an empty text, which every answer would hold. */
export const secretsOf = (token: GitHubToken): ReadonlyArray<string> => {
  const base = [token.accessToken, ...Option.toArray(token.maybeRefreshToken)];
  const appSecrets = isGitHubAppToken(token) ? [...Option.toArray(token.maybePrivateKeyPem), ...Option.toArray(token.maybeWebhookSecret)] : [];
  return [...base, ...appSecrets].filter((secret) => secret !== "");
};

/** Ends this one token at GitHub. One already ended is fine. */
export function* endToken(token: GitHubToken): Effect.fn.Return<void, GitHubFailure, GitHubHttp> {
  const http = yield* GitHubHttp;
  if (isGitHubAppToken(token)) {
    const answer = yield* http.endInstallationToken(token);
    if (!succeeded(answer) && answer.status !== 401 && answer.status !== 404) return yield* unexpected({ answer, doing: "ending the installation token" });
    return;
  }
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
      blob: oauthBlobOf({ accessToken: token.accessToken, refreshToken: token.maybeRefreshToken, scopes: Option.some(scopes) }),
      maybeExpiresAt: Option.map(body.expires_in, (seconds) => askedAt + seconds * 1000),
      refreshable: Option.isSome(body.refresh_token),
    },
  };
}

export const refusalWithCode = (code: keyof typeof deviceRefusals): GitHubFailure =>
  new GitHubFailure({ message: deviceRefusals[code], maybeCode: Option.some(code), signInExpired: false });

export interface MintedInstallationToken {
  readonly token: string;
  readonly expiresAtMs: number;
  readonly maybePermissions: Option.Option<Readonly<Record<string, string>>>;
}

/**
 * Mints a 1-hour installation access token via `POST /app/installations/{installationId}/access_tokens`, optionally
 * narrowed to specific `repositories` and/or `permissions`.
 */
export function* createInstallationAccessToken({
  installationId,
  appJwt,
  maybePermissions,
  maybeRepositories,
  doing,
}: {
  readonly installationId: number;
  readonly appJwt: string;
  readonly maybePermissions: Option.Option<Readonly<Record<string, string>>>;
  readonly maybeRepositories: Option.Option<ReadonlyArray<string>>;
  readonly doing: string;
}): Effect.fn.Return<MintedInstallationToken, GitHubFailure, GitHubHttp> {
  const http = yield* GitHubHttp;
  const body: Record<string, unknown> = {};
  if (Option.isSome(maybeRepositories)) body["repositories"] = [...maybeRepositories.value];
  if (Option.isSome(maybePermissions)) body["permissions"] = { ...maybePermissions.value };
  const answer = yield* http.appPost({
    appJwt,
    path: ["app", "installations", String(installationId), "access_tokens"],
    body,
  });
  if (answer.status === 404) {
    return yield* new GitHubFailure({
      message: `${doing}: the GitHub App installation no longer exists`,
      maybeCode: Option.none(),
      signInExpired: true,
    });
  }
  if (!succeeded(answer)) return yield* unexpected({ answer, doing });
  const minted = yield* decoded({ schema: InstallationTokenAnswer, answer, doing });
  const expiresAtMs = Date.parse(minted.expires_at);
  if (!Number.isFinite(expiresAtMs) || minted.token.length === 0) {
    return yield* gitHubFailure(`${doing}: GitHub returned an invalid installation access token`);
  }
  return {
    token: minted.token,
    expiresAtMs,
    maybePermissions: minted.permissions,
  };
}

/** Mints a 1-hour installation access token for `installationId` using the configured GitHub App private key. */
function* mintInstallationToken({
  installationId,
  appId,
  owner,
  ownerType,
  fallbackPermissions,
  maybeAppMode,
  maybePrivateKeyPem,
  maybeWebhookSecret,
  appJwt,
  doing,
}: {
  readonly installationId: number;
  readonly appId: string;
  readonly owner: string;
  readonly ownerType: "Organization" | "User";
  readonly fallbackPermissions: Readonly<Record<string, string>>;
  readonly maybeAppMode: Option.Option<GitHubAppMode>;
  readonly maybePrivateKeyPem: Option.Option<string>;
  readonly maybeWebhookSecret: Option.Option<string>;
  readonly appJwt: string;
  readonly doing: string;
}): Effect.fn.Return<{ readonly credential: Credential; readonly permissions: Readonly<Record<string, string>> }, GitHubFailure, GitHubHttp> {
  const minted = yield* createInstallationAccessToken({
    installationId,
    appJwt,
    maybePermissions: Option.none(),
    maybeRepositories: Option.none(),
    doing,
  });
  const permissions = Option.getOrElse(minted.maybePermissions, () => fallbackPermissions);
  return {
    permissions,
    credential: {
      blob: appBlobOf({
        kind: "github-app",
        accessToken: minted.token,
        installationId,
        appId,
        owner,
        ownerType,
        permissions,
        appMode: maybeAppMode,
        privateKeyPem: maybePrivateKeyPem,
        webhookSecret: maybeWebhookSecret,
      }),
      maybeExpiresAt: Option.some(minted.expiresAtMs),
      refreshable: true,
    },
  };
}

function* exchangeGitHubApp({
  owner,
  requested,
  maybeAppConfig,
}: {
  readonly owner: string;
  readonly requested: ReadonlyArray<RequestedResource>;
  readonly maybeAppConfig: Option.Option<GitHubAppConfig>;
}): Effect.fn.Return<
  {
    readonly credential: Credential;
    readonly account: { readonly id: string; readonly name: string };
    readonly covers: ReadonlyArray<RequestedResource>;
  },
  GitHubFailure,
  GitHubHttp
> {
  const doing = "connecting Jive GitHub App";
  if (Option.isNone(maybeAppConfig)) return yield* refusalWithCode("appNotConfigured");
  const appConfig = maybeAppConfig.value;
  const signer = createPemGitHubAppJwtSigner(appConfig.appId, appConfig.privateKey);
  const appJwt = yield* pipe(
    signer.signJwt(Date.now()),
    Effect.mapError(() => refusalWithCode("appNotConfigured")),
  );
  const http = yield* GitHubHttp;
  let answer = yield* http.appRead({ appJwt, path: ["orgs", owner, "installation"] });
  if (answer.status === 404) {
    answer = yield* http.appRead({ appJwt, path: ["users", owner, "installation"] });
  }
  if (answer.status === 404) return yield* refusalWithCode("installationPending");
  if (!succeeded(answer)) return yield* unexpected({ answer, doing });
  const installation = yield* decoded({ schema: InstallationAnswer, answer, doing });
  if (Option.isSome(installation.suspended_at)) return yield* refusalWithCode("installationSuspended");
  if (installation.account.login.toLowerCase() !== owner.toLowerCase()) {
    return yield* gitHubFailure(`${doing}: GitHub returned installation for ${installation.account.login}, not ${owner}`);
  }
  const missing = missingGitHubAppPermissions({ requested, granted: installation.permissions });
  if (missing.length > 0) return yield* refusalWithCode("missingPermissions");
  const { credential, permissions } = yield* mintInstallationToken({
    installationId: installation.id,
    appId: appConfig.appId,
    owner: installation.account.login,
    ownerType: installation.account.type,
    fallbackPermissions: installation.permissions,
    maybeAppMode: Option.some("jive-app"),
    maybePrivateKeyPem: Option.none(),
    maybeWebhookSecret: Option.none(),
    appJwt,
    doing,
  });
  return {
    credential,
    account: { id: `${APP_ACCOUNT_PREFIX}${installation.id}`, name: `${GITHUB_APP_BOT_LOGIN} (${installation.account.login})` },
    covers: [...githubAppResourceTypesCoveredBy(permissions)],
  };
}

function* exchangeCustomGitHubApp({
  appId,
  installationId,
  maybePrivateKey,
  maybeWebhookSecret,
  requested,
}: {
  readonly appId: string;
  readonly installationId: number | string;
  readonly maybePrivateKey: Option.Option<string>;
  readonly maybeWebhookSecret: Option.Option<string>;
  readonly requested: ReadonlyArray<RequestedResource>;
}): Effect.fn.Return<
  {
    readonly credential: Credential;
    readonly account: { readonly id: string; readonly name: string };
    readonly covers: ReadonlyArray<RequestedResource>;
  },
  GitHubFailure,
  GitHubHttp
> {
  const doing = "connecting Custom GitHub App";
  const normalizedAppId = appId.trim();
  const normalizedInstallationId = typeof installationId === "number" ? String(installationId) : installationId.trim();
  if (!isNumericId(normalizedAppId) || !isNumericId(normalizedInstallationId)) {
    return yield* refusalWithCode("invalidCustomApp");
  }
  const parsedInstallationId = Number(normalizedInstallationId);
  if (!Number.isSafeInteger(parsedInstallationId) || parsedInstallationId <= 0) {
    return yield* refusalWithCode("invalidCustomApp");
  }
  const maybeProvidedKey = Option.filter(
    Option.map(maybePrivateKey, (value) => value.trim()),
    (value) => value.length > 0,
  );
  if (Option.isNone(maybeProvidedKey)) {
    return yield* refusalWithCode("missingPrivateKey");
  }
  const normalizedPem = yield* pipe(
    normalizeGitHubAppPrivateKeyPem(maybeProvidedKey.value),
    Effect.mapError(() => refusalWithCode("invalidPrivateKey")),
  );
  const maybeNormalizedWebhookSecret = Option.filter(
    Option.map(maybeWebhookSecret, (value) => value.trim()),
    (value) => value.length > 0,
  );
  const signer = createPemGitHubAppJwtSigner(normalizedAppId, normalizedPem);
  const appJwt = yield* pipe(
    signer.signJwt(Date.now()),
    Effect.mapError(() => refusalWithCode("invalidPrivateKey")),
  );
  const http = yield* GitHubHttp;
  const answer = yield* http.appRead({ appJwt, path: ["app", "installations", normalizedInstallationId] });
  if (answer.status === 404) return yield* refusalWithCode("installationPending");
  if (!succeeded(answer)) return yield* unexpected({ answer, doing });
  const installation = yield* decoded({ schema: InstallationAnswer, answer, doing });
  if (Option.isSome(installation.suspended_at)) return yield* refusalWithCode("installationSuspended");
  const missing = missingGitHubAppPermissions({ requested, granted: installation.permissions });
  if (missing.length > 0) return yield* refusalWithCode("missingPermissions");
  const { credential, permissions } = yield* mintInstallationToken({
    installationId: installation.id,
    appId: normalizedAppId,
    owner: installation.account.login,
    ownerType: installation.account.type,
    fallbackPermissions: installation.permissions,
    maybeAppMode: Option.some("custom-app"),
    maybePrivateKeyPem: Option.some(normalizedPem),
    maybeWebhookSecret: maybeNormalizedWebhookSecret,
    appJwt,
    doing,
  });
  const label = Option.match(installation.app_slug, {
    onNone: () => `github-app:${normalizedAppId}`,
    onSome: (slug) => `${slug}[bot]`,
  });
  return {
    credential,
    account: { id: `${CUSTOM_APP_ACCOUNT_PREFIX}${normalizedAppId}:${installation.id}`, name: `${label} (${installation.account.login})` },
    covers: [...githubAppResourceTypesCoveredBy(permissions)],
  };
}

export function* exchange({
  blob,
  scopes,
  requested,
  maybeAppConfig,
  maybeMethod,
}: {
  readonly blob: string;
  readonly scopes: ReadonlyArray<string>;
  readonly requested: ReadonlyArray<RequestedResource>;
  readonly maybeAppConfig: Option.Option<GitHubAppConfig>;
  readonly maybeMethod: Option.Option<string>;
}): Effect.fn.Return<
  {
    readonly credential: Credential;
    readonly account: { readonly id: string; readonly name: string };
    readonly covers: ReadonlyArray<RequestedResource>;
  },
  GitHubFailure,
  GitHubHttp
> {
  const doing = "connecting GitHub";
  const maybeBrought = Schema.decodeUnknownOption(ConnectBlob)(blob);
  if (Option.isNone(maybeBrought)) return yield* gitHubFailure(`${doing}: what the connect code brought isn't a GitHub sign-in`);
  const brought = maybeBrought.value;
  if ("appId" in brought && "installationId" in brought) {
    if ("kind" in brought || Option.isNone(maybeMethod) || Option.contains(maybeMethod, GITHUB_CUSTOM_APP_OPTION_ID)) {
      return yield* exchangeCustomGitHubApp({
        appId: brought.appId,
        installationId: brought.installationId,
        maybePrivateKey: brought.privateKey,
        maybeWebhookSecret: brought.webhookSecret,
        requested,
      });
    }
    return yield* gitHubFailure(`${doing}: custom-app credentials require the custom-app connection option`);
  }
  if ("kind" in brought) {
    return yield* exchangeGitHubApp({ owner: brought.owner, requested, maybeAppConfig });
  }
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
  return {
    credential,
    account: { id: String(account.id), name: account.login },
    covers: [...resourceTypesCoveredBy(scopesOf(credential.blob))],
  };
}

export function* refresh({
  blob,
  maybeAppConfig,
}: {
  readonly blob: string;
  readonly maybeAppConfig: Option.Option<GitHubAppConfig>;
}): Effect.fn.Return<Credential, GitHubFailure, GitHubHttp> {
  const doing = "renewing the GitHub sign-in";
  const maybeApp = storedAppTokenOf(blob);
  if (Option.isSome(maybeApp)) {
    const stored = maybeApp.value;
    const resolved = resolveGitHubAppSigner({
      appId: stored.appId,
      maybeAppMode: stored.appMode,
      maybePrivateKeyPem: stored.privateKeyPem,
      maybeAppConfig,
    });
    if (resolved.status === "jiveAppNotConfigured") return yield* refusalWithCode("appNotConfigured");
    if (resolved.status === "customAppMissingPrivateKey") return yield* refusalWithCode("missingPrivateKey");
    if (resolved.status === "invalidAppId") return yield* refusalWithCode("invalidCustomApp");
    const appJwt = yield* pipe(
      resolved.signer.signJwt(Date.now()),
      Effect.mapError(() => refusalWithCode(resolved.mode === "custom-app" ? "invalidPrivateKey" : "appNotConfigured")),
    );
    const { credential } = yield* mintInstallationToken({
      installationId: stored.installationId,
      appId: resolved.appId,
      owner: stored.owner,
      ownerType: stored.ownerType,
      fallbackPermissions: stored.permissions,
      maybeAppMode: Option.some(resolved.mode),
      maybePrivateKeyPem: resolved.mode === "custom-app" ? stored.privateKeyPem : Option.none(),
      maybeWebhookSecret: resolved.mode === "custom-app" ? stored.webhookSecret : Option.none(),
      appJwt,
      doing,
    });
    return credential;
  }
  const { maybeRefreshToken } = tokenOf(blob);
  if (Option.isNone(maybeRefreshToken)) return yield* gitHubFailure(`${doing}: the credential has no refresh token`);
  // GitHub renews a token with the scopes it had, so the renewed one must still have exactly those.
  const request = TokenRequest.Form({ form: { grant_type: "refresh_token", refresh_token: maybeRefreshToken.value } });
  const { credential } = yield* askForToken({ request, doing, scopes: scopesOf(blob) });
  return credential;
}
