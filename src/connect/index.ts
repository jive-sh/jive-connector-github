import { Effect, Option } from "effect";
import type { Connect, ConnectFailed, ConnectHost } from "jive-abstract-connector";
import { credentialFor, EVERY_RESOURCE_TYPE, scopeParameter, type RequestedResource } from "../component/github/credential";
import { OAUTH_CLIENT_ID } from "../oauth-app";

const AUTHORIZE = "https://github.com/login/oauth/authorize";
/** RFC 7636's alphabet and lengths, which GitHub checks the verifier against. */
const PKCE_VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;
/**
 * Where GitHub sends the browser back. Nothing listens there: the extension reads the address. The port is fixed so the
 * extension's permission can name this one address, and something else listening on it gets a code it can't use.
 */
const REDIRECT_URI = "http://127.0.0.1:51739/callback";

const failed = (reason: string): ConnectFailed => ({ _tag: "ConnectFailed", reason });

const toBase64Url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");

const sha256 = (text: string): Effect.Effect<Uint8Array> =>
  Effect.map(
    Effect.promise(() => crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))),
    (digest) => new Uint8Array(digest),
  );

/**
 * Signs in to GitHub as the GitHub CLI's OAuth app. GitHub's page asks the person, and nothing here answers for them.
 * An account that already authorized the app is sent straight back by GitHub without being asked, so
 * `prompt=select_account` keeps one click of the person's in every sign-in.
 *
 * It brings back GitHub's one-time code, never a token: the component exchanges it with the PKCE verifier, so a token
 * first exists there. The code is useless to anything that sees it without the verifier.
 */
function* signIn(host: ConnectHost, requested: ReadonlyArray<RequestedResource>): Effect.fn.Return<string, ConnectFailed> {
  if (host.kind !== "extension")
    return yield* Effect.fail(failed("GitHub is connected from the Jive extension, which can read the address GitHub sends the browser back to"));
  const credential = credentialFor({ requested });
  if (credential.status === "refused") return yield* Effect.fail(failed(credential.reason));
  const state = yield* host.random();
  const codeVerifier = yield* host.random();
  if (!PKCE_VERIFIER.test(codeVerifier) || state === codeVerifier) return yield* Effect.fail(failed("the extension gave no usable random value"));
  const challenge = toBase64Url(yield* sha256(codeVerifier));

  const address = new URL(AUTHORIZE);
  for (const [name, value] of Object.entries({
    client_id: OAUTH_CLIENT_ID,
    redirect_uri: REDIRECT_URI,
    scope: scopeParameter(credential.scopes),
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
    prompt: "select_account",
    allow_signup: "false",
  }))
    address.searchParams.set(name, value);

  const page = yield* host.open(address.href);
  const answer = yield* page.redirectTo((url) => `${url.origin}${url.pathname}` === REDIRECT_URI);
  const parameter = (name: string) => Option.fromNullOr(answer.searchParams.get(name));
  if (!Option.contains(parameter("state"), state)) return yield* Effect.fail(failed("the answer isn't for this sign-in, so it wasn't used"));
  const maybeRefusal = parameter("error");
  if (Option.isSome(maybeRefusal)) {
    return yield* Effect.fail(
      failed(maybeRefusal.value === "access_denied" ? "the sign-in was declined on GitHub's page" : `GitHub refused the sign-in (${maybeRefusal.value})`),
    );
  }
  const maybeCode = Option.filter(parameter("code"), (code) => code !== "");
  if (Option.isNone(maybeCode)) return yield* Effect.fail(failed("GitHub sent no code back"));
  return JSON.stringify({ code: maybeCode.value, codeVerifier, redirectUri: REDIRECT_URI });
}

export const connect = {
  hosts: ["extension"],
  run: (host: ConnectHost, requested = EVERY_RESOURCE_TYPE) =>
    Effect.map(
      Effect.gen(() => signIn(host, requested)),
      (blob) => ({ blob, maybeExpiresAt: Option.none(), refreshable: false }),
    ),
} satisfies Connect;

export default connect;
