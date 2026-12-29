import { Array as Arr, type Effect, Option, Schema } from "effect";
import { organizationSshKeyStep, type OrganizationSshKeySetupStep, type SystemError } from "jive-abstract-connector";
import { decoded, succeeded, unexpected } from "./answers";
import { gitHubFailure, type GitHubFailure } from "./failure";
import { GitHubHttp, isGitHubAppToken, type GitHubToken } from "./http/interface";
import { pages } from "./pages";

/** Setup step name for verifying the organization's SSH authentication and signing keys on GitHub. */
export const SSH_KEY_STEP = "sshKey";
export const GITHUB_HOST = "github.com";
export const GITHUB_SSH_NEW_PATH = ["settings", "ssh", "new"] as const;
export const GITHUB_SSH_NEW_URL = "https://github.com/settings/ssh/new";

const SSH_KEY_TYPE = /^[a-z0-9][a-z0-9@._-]*$/;
const BASE64_BLOB = /^[A-Za-z0-9+/]+={0,2}$/;

const AuthenticatedUser = Schema.fromJsonString(Schema.Struct({ id: Schema.Number, login: Schema.String }));
const PublicKeys = Schema.fromJsonString(Schema.Array(Schema.Struct({ key: Schema.String })));

/** Exact GitHub SSH key title required for both Authentication and Signing key entries. */
export const sshKeyTitle = (organization: string): string => `Jive - ${organization}`;

/** Actionable setup instructions shown to an organization owner before verification succeeds. */
export const sshKeySetupInstructions = (organization: string): string =>
  `Add ${organization}'s SSH public key to your GitHub account twice — once as an Authentication Key and once as a Signing Key — using the title "${sshKeyTitle(organization)}" for both.`;

/**
 * Extracts `<algorithm> <base64-blob>` from an OpenSSH public key line, stripping any trailing comment (such as
 * `jive.sh`) so it compares cleanly against GitHub's public key API responses.
 */
export const normalizeOpenSshPublicKey = (text: string): Option.Option<string> => {
  const parts = text.trim().split(/\s+/);
  const maybeAlgorithm = Option.filter(Arr.get(parts, 0), (part) => SSH_KEY_TYPE.test(part));
  const maybeBlob = Option.filter(Arr.get(parts, 1), (part) => part.length >= 16 && BASE64_BLOB.test(part));
  return Option.map(Option.all([maybeAlgorithm, maybeBlob]), ([algorithm, blob]) => `${algorithm} ${blob}`);
};

/**
 * Verifies on GitHub that the connected account has the organization's SSH public key registered as BOTH an
 * Authentication Key (`GET /users/{login}/keys`) and a Signing Key (`GET /users/{login}/ssh_signing_keys`).
 * Uses GitHub's public user-key endpoints with the connection's bearer token so no extra OAuth scopes beyond
 * `repo` / `read:org` are required, while still checking token validity (`GET /user`) and live username renames.
 */
export function* proveOrganizationSshKey({
  token,
  organization,
  account,
  sshPublicKey,
}: {
  readonly token: GitHubToken;
  readonly organization: string;
  readonly account: { readonly id: string; readonly name: string };
  readonly sshPublicKey: string;
}): Effect.fn.Return<void, GitHubFailure, GitHubHttp> {
  if (isGitHubAppToken(token)) return;
  const maybeWanted = normalizeOpenSshPublicKey(sshPublicKey);
  if (Option.isNone(maybeWanted)) {
    return yield* gitHubFailure("The organization's SSH public key is not a valid OpenSSH public key.");
  }
  const wanted = maybeWanted.value;
  const http = yield* GitHubHttp;
  const userAnswer = yield* http.read({ token, path: ["user"], query: {} });
  if (!succeeded(userAnswer)) return yield* unexpected({ answer: userAnswer, doing: "reading the connected GitHub account" });
  const user = yield* decoded({ schema: AuthenticatedUser, answer: userAnswer, doing: "reading the connected GitHub account" });
  if (String(user.id) !== account.id) {
    return yield* gitHubFailure(`The GitHub token belongs to ${user.login}, not the connected account ${account.name}.`);
  }

  const authKeys = yield* pages({
    token,
    path: ["users", user.login, "keys"],
    query: {},
    schema: PublicKeys,
    doing: "reading GitHub SSH authentication keys",
  });
  const signingKeys = yield* pages({
    token,
    path: ["users", user.login, "ssh_signing_keys"],
    query: {},
    schema: PublicKeys,
    doing: "reading GitHub SSH signing keys",
  });

  const matches = (listed: ReadonlyArray<{ readonly key: string }>): boolean =>
    listed.some(({ key }) => Option.contains(normalizeOpenSshPublicKey(key), wanted));

  const hasAuthKey = matches(authKeys);
  const hasSigningKey = matches(signingKeys);
  if (hasAuthKey && hasSigningKey) return;

  const title = sshKeyTitle(organization);
  if (!hasAuthKey && !hasSigningKey) {
    return yield* gitHubFailure(
      `GitHub account ${user.login} is missing ${organization}'s SSH key as both an Authentication Key and a Signing Key. Add it twice at ${GITHUB_SSH_NEW_URL} titled "${title}" — once as an Authentication Key and once as a Signing Key — then verify again.`,
    );
  }
  if (!hasAuthKey) {
    return yield* gitHubFailure(
      `GitHub account ${user.login} has ${organization}'s SSH key as a Signing Key, but is missing it as an Authentication Key. Add it at ${GITHUB_SSH_NEW_URL} titled "${title}" with Key type "Authentication Key", then verify again.`,
    );
  }
  return yield* gitHubFailure(
    `GitHub account ${user.login} has ${organization}'s SSH key as an Authentication Key, but is missing it as a Signing Key. Add it at ${GITHUB_SSH_NEW_URL} titled "${title}" with Key type "Signing Key", then verify again.`,
  );
}

/** Builds the connector's `OrganizationSshKey` setup step wired through `run`. */
export const organizationSshKeySetupStep = (
  run: (step: () => Effect.fn.Return<void, GitHubFailure, GitHubHttp>) => Effect.Effect<void, SystemError>,
): OrganizationSshKeySetupStep<GitHubToken> =>
  organizationSshKeyStep({
    step: SSH_KEY_STEP,
    host: GITHUB_HOST,
    keyTitle: ({ organization }) => sshKeyTitle(organization),
    instructions: ({ organization }) => sshKeySetupInstructions(organization),
    pagePathSegmentsOf: () => Option.some(GITHUB_SSH_NEW_PATH),
    prove: ({ token, organization, account, sshPublicKey }) => run(() => proveOrganizationSshKey({ token, organization, account, sshPublicKey })),
  });
