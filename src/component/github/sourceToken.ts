import { Option, Record, Schema, type Effect } from "effect";
import { decoded, succeeded, unexpected } from "./answers";
import { signGitHubAppJwt, type GitHubAppConfig } from "./appAuth";
import { gitHubFailure, type GitHubFailure } from "./failure";
import { GitHubHttp, isGitHubAppToken, type GitHubAppInstallationToken, type GitHubToken } from "./http/interface";
import { NO_NARROWER_CREDENTIAL } from "./issue";
import { found } from "./organizations";
import { createInstallationAccessToken, secretsOf } from "./signIn";

/**
 * What a source token may do in every repository of the organization: read and push source, open and update pull requests
 * and issues, and read metadata, which every token can. Never `administration`, `members`, `pages`, `workflows` or
 * `actions`.
 */
export const SOURCE_TOKEN_PERMISSIONS: Readonly<Record<string, "read" | "write">> = {
  contents: "write",
  pull_requests: "write",
  issues: "write",
  metadata: "read",
};

/** The longest a source token may live: GitHub's installation tokens live an hour, and one that lives longer is refused. */
export const LONGEST_SOURCE_TOKEN_MS = 3_600_000;

/** How far GitHub's clock may run ahead of this one before an hour's token reads as a longer one. */
const CLOCK_SKEW_MS = 60_000;

/** A GitHub App installation token, as GitHub writes one: nothing a header or a path could read as more. */
const INSTALLATION_TOKEN = /^ghs_[A-Za-z0-9_]{16,255}$/;

const APP_NOT_CONFIGURED = "GITHUB_APP_PRIVATE_KEY is not configured for this GitHub connector.";

const Installation = Schema.fromJsonString(Schema.Struct({ app_slug: Schema.String }));
const Account = Schema.fromJsonString(Schema.Struct({ id: Schema.Int.check(Schema.isGreaterThan(0)), login: Schema.String }));

type Refused = { readonly status: "refused"; readonly reason: string };
const refused = (reason: string): Refused => ({ status: "refused", reason });

export type SourceTokenAnswer =
  | {
      readonly status: "issued";
      readonly token: string;
      readonly expiresAt: number;
      readonly account: { readonly login: string; readonly email: string };
    }
  | { readonly status: "missing" }
  | Refused;

/** The connection's installation, carrying another of its access tokens: what GitHub's revocation is sent with. */
const carrying = (token: GitHubAppInstallationToken, accessToken: string): GitHubAppInstallationToken => ({
  ...token,
  accessToken,
  maybeRefreshToken: Option.none(),
});

/** Ends a token this connector just made. One already ended is fine. */
function* endIssued(token: GitHubAppInstallationToken, accessToken: string): Effect.fn.Return<void, GitHubFailure, GitHubHttp> {
  const http = yield* GitHubHttp;
  const answer = yield* http.endInstallationToken(carrying(token, accessToken));
  if (!succeeded(answer) && answer.status !== 401) return yield* unexpected({ answer, doing: "revoking the source token" });
}

/** Whether GitHub gave no permission beyond what was asked, at no higher level. */
const isWithinAsked = (granted: Readonly<Record<string, string>>): boolean =>
  Object.entries(granted).every(([permission, level]) =>
    Option.exists(Record.get(SOURCE_TOKEN_PERMISSIONS, permission), (asked) => level === asked || (asked === "write" && level === "read")),
  );

/**
 * The account an installation's tokens act as, and the address GitHub attributes its commits to: the app's bot user,
 * `<slug>[bot]`, whose noreply address is `<id>+<login>@users.noreply.github.com`.
 */
function* botAccountOf(
  token: GitHubAppInstallationToken,
  appJwt: string,
): Effect.fn.Return<{ readonly login: string; readonly email: string }, GitHubFailure, GitHubHttp> {
  const doing = "reading which account the source token acts as";
  const http = yield* GitHubHttp;
  const installationAnswer = yield* http.appRead({ appJwt, path: ["app", "installations", String(token.installationId)] });
  if (!succeeded(installationAnswer)) return yield* unexpected({ answer: installationAnswer, doing });
  const { app_slug } = yield* decoded({ schema: Installation, answer: installationAnswer, doing });
  const accountAnswer = yield* http.read({ token, path: ["users", `${app_slug}[bot]`], query: {} });
  if (!succeeded(accountAnswer)) return yield* unexpected({ answer: accountAnswer, doing });
  const { id, login } = yield* decoded({ schema: Account, answer: accountAnswer, doing });
  if (login.toLowerCase() !== `${app_slug}[bot]`.toLowerCase()) return yield* gitHubFailure(`${doing}: GitHub answered the account ${login}`);
  return { login, email: `${id}+${login}@users.noreply.github.com` };
}

/**
 * A fresh installation token for every repository the installation reaches in the organization `id` names (its name, or
 * its numeric GitHub id), narrowed to `SOURCE_TOKEN_PERMISSIONS`. GitHub ends it an hour after it is made; one GitHub gives
 * for longer, or with more than was asked, is revoked at once and refused. A personal-account OAuth sign-in makes no
 * narrower credential than itself, so it is refused without calling GitHub, and the connection's own token is never
 * answered.
 */
export function* sourceToken({
  token,
  id,
  reach,
  maybeAppConfig,
}: {
  readonly token: GitHubToken;
  readonly id: string;
  readonly reach: ReadonlyArray<string>;
  readonly maybeAppConfig: Option.Option<GitHubAppConfig>;
}): Effect.fn.Return<SourceTokenAnswer, GitHubFailure, GitHubHttp> {
  if (!isGitHubAppToken(token)) return refused(NO_NARROWER_CREDENTIAL);
  const maybeSigningKey = Option.orElse(token.maybePrivateKeyPem, () => Option.map(maybeAppConfig, ({ privateKey }) => privateKey));
  if (Option.isNone(maybeSigningKey)) return refused(APP_NOT_CONFIGURED);
  const maybeOrganization = yield* found({ token, id, reach });
  if (Option.isNone(maybeOrganization)) return { status: "missing" };
  const { name } = maybeOrganization.value.organization;
  if (name.toLowerCase() !== token.owner.toLowerCase()) return refused(`This GitHub App installation belongs to "${token.owner}", not "${name}".`);

  const appId = token.appId.trim().length > 0 ? token.appId.trim() : Option.match(maybeAppConfig, { onNone: () => "", onSome: (config) => config.appId });
  const appJwt = yield* signGitHubAppJwt({ appId, privateKey: maybeSigningKey.value, nowMs: Date.now() });
  const account = yield* botAccountOf(token, appJwt);
  // Measured before the request, so a token GitHub makes to last an hour never reads as a longer one.
  const askedAt = Date.now();
  const minted = yield* createInstallationAccessToken({
    installationId: token.installationId,
    appJwt,
    maybePermissions: Option.some(SOURCE_TOKEN_PERMISSIONS),
    maybeRepositories: Option.none(),
    doing: "issuing a source token",
  });
  if (secretsOf(token).includes(minted.token)) {
    return yield* gitHubFailure("GitHub returned the connection's own token instead of a fresh source token.");
  }
  if (minted.expiresAtMs > askedAt + LONGEST_SOURCE_TOKEN_MS + CLOCK_SKEW_MS) {
    yield* endIssued(token, minted.token);
    return refused("GitHub gave a token that lives longer than an hour, so it was revoked");
  }
  if (Option.exists(minted.maybePermissions, (granted) => !isWithinAsked(granted))) {
    yield* endIssued(token, minted.token);
    return refused("GitHub gave a token with more permissions than were asked for, so it was revoked");
  }
  return { status: "issued", token: minted.token, expiresAt: minted.expiresAtMs, account };
}

/**
 * Revokes an installation token `sourceToken` made, at once. One already expired or revoked is revoked too: GitHub
 * answers it 401. The connection's own token is refused, since revoking it would end the sign-in, and so is any text that
 * isn't an installation token. What it sends the token to is GitHub's revocation, authenticated by the token itself, so
 * it ends that one token and nothing else.
 */
export function* revokeToken({
  token,
  accessToken,
}: {
  readonly token: GitHubToken;
  readonly accessToken: string;
}): Effect.fn.Return<{ readonly status: "revoked" } | Refused, GitHubFailure, GitHubHttp> {
  if (!isGitHubAppToken(token)) return refused(NO_NARROWER_CREDENTIAL);
  if (!INSTALLATION_TOKEN.test(accessToken)) return refused("that isn't a GitHub App installation token");
  if (secretsOf(token).includes(accessToken)) return refused("that is the connection's own credential, which revokeToken never ends");
  yield* endIssued(token, accessToken);
  return { status: "revoked" };
}
