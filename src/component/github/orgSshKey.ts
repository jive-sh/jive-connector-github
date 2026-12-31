import { Array as Arr, Effect, Option, Record, Schema, pipe } from "effect";
import {
  openCredential,
  organizationSshKeyStep,
  sealCredential,
  type OrganizationSshKeyAutomation,
  type OrganizationSshKeySetupStep,
  type SetupStepFlowOutcome,
  type SystemError,
} from "jive-abstract-connector";
import { INDIVIDUAL_ACCOUNT_OPTION_ID } from "../../identity";
import { internal } from "../_generated/api";
import { decoded, succeeded, unexpected } from "./answers";
import { sameScopes } from "./credential";
import { gitHubFailure, type GitHubFailure } from "./failure";
import { GitHubHttp, isGitHubAppToken, type GitHubToken } from "./http/interface";
import { pages } from "./pages";
import { refusalWithCode, startDevice, TokenAnswer, verificationUrl } from "./signIn";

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

type SetupInput = Parameters<OrganizationSshKeyAutomation<GitHubToken>["start"]>[0];
type PollInput = Parameters<OrganizationSshKeyAutomation<GitHubToken>["poll"]>[0];
type Proof = Pick<SetupInput, "token" | "organization" | "account" | "sshPublicKey">;

function* requiredKey(sshPublicKey: string): Effect.fn.Return<string, GitHubFailure> {
  const maybeWanted = normalizeOpenSshPublicKey(sshPublicKey);
  if (Option.isNone(maybeWanted)) return yield* refusalWithCode("invalidSshKey");
  return maybeWanted.value;
}

type KeysInput = Pick<Proof, "token" | "account"> & { readonly normalizedKey: string };
type RegisteredKeys = { readonly login: string; readonly hasAuthKey: boolean; readonly hasSigningKey: boolean };

/** Check the live login and both public key lists with the standing token, including after a rename. */
function* registeredKeys({ token, account, normalizedKey }: KeysInput): Effect.fn.Return<RegisteredKeys, GitHubFailure, GitHubHttp> {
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
    listed.some(({ key }) => Option.contains(normalizeOpenSshPublicKey(key), normalizedKey));

  return { login: user.login, hasAuthKey: matches(authKeys), hasSigningKey: matches(signingKeys) };
}

export function* proveOrganizationSshKey({ token, organization, account, sshPublicKey }: Proof): Effect.fn.Return<void, GitHubFailure, GitHubHttp> {
  if (isGitHubAppToken(token)) return;
  const normalizedKey = yield* requiredKey(sshPublicKey);
  const { login, hasAuthKey, hasSigningKey } = yield* registeredKeys({ token, account, normalizedKey });
  if (hasAuthKey && hasSigningKey) return;

  const title = sshKeyTitle(organization);
  if (!hasAuthKey && !hasSigningKey) {
    return yield* gitHubFailure(
      `GitHub account ${login} is missing ${organization}'s SSH key as both an Authentication Key and a Signing Key. Add it twice at ${GITHUB_SSH_NEW_URL} titled "${title}" — once as an Authentication Key and once as a Signing Key — then verify again.`,
    );
  }
  if (!hasAuthKey) {
    return yield* gitHubFailure(
      `GitHub account ${login} has ${organization}'s SSH key as a Signing Key, but is missing it as an Authentication Key. Add it at ${GITHUB_SSH_NEW_URL} titled "${title}" with Key type "Authentication Key", then verify again.`,
    );
  }
  return yield* gitHubFailure(
    `GitHub account ${login} has ${organization}'s SSH key as an Authentication Key, but is missing it as a Signing Key. Add it at ${GITHUB_SSH_NEW_URL} titled "${title}" with Key type "Signing Key", then verify again.`,
  );
}

const SSH_SCOPES = ["write:public_key", "write:ssh_signing_key"] as const;
const completed = { status: "completed" } as const;
const pending = internal.pendingSshKeySetup;

// Recognize an issued token before inspecting any other fields so even malformed grants get revoked.
const DevicePoll = Schema.fromJsonString(
  Schema.Union([
    Schema.Struct({ access_token: Schema.NonEmptyString }),
    Schema.Struct({ error: Schema.String, interval: Schema.OptionFromOptionalKey(Schema.Number) }),
  ]),
);

const bindingOf = ({ connection, organization, account }: SetupInput, normalizedKey: string) => ({
  connection,
  organization,
  accountId: account.id,
  normalizedKey,
});
const sealingKey = () => Option.fromUndefinedOr(process.env["CONNECTION_KEY"]);
const sealBinding = (binding: ReturnType<typeof bindingOf>) => `github-ssh-setup:${JSON.stringify(binding)}`;

const setupState = <A>(operation: () => Promise<A>) => Effect.tryPromise({ try: operation, catch: () => refusalWithCode("invalidSshRequest") });

function* startSetup(input: SetupInput): Effect.fn.Return<SetupStepFlowOutcome, GitHubFailure, GitHubHttp> {
  if (isGitHubAppToken(input.token)) return completed;
  const normalizedKey = yield* requiredKey(input.sshPublicKey);
  const keys = yield* registeredKeys({ ...input, normalizedKey });
  if (keys.hasAuthKey && keys.hasSigningKey) return completed;

  const binding = bindingOf(input, normalizedKey);
  const started = yield* startDevice(SSH_SCOPES.join(" "));
  const sealed = yield* setupState(() => sealCredential(sealingKey(), started.deviceCode, sealBinding(binding)));
  if (typeof sealed === "string") return yield* refusalWithCode("invalidSshRequest");
  const step = {
    verificationUrl,
    ...Record.getSomes({ verificationUrlComplete: Option.fromUndefinedOr(started.verificationUrlComplete) }),
    userCode: started.userCode,
    expiresAt: started.expiresAt,
    pollAfterMs: started.intervalMs,
  };
  const requestId = yield* setupState(() => input.ctx.runMutation(pending.begin, { ...binding, ...sealed, ...step }));
  return { status: "waiting", requestId, step: { kind: "device-code", ...step } };
}

function* revokeTemporaryToken(token: GitHubToken): Effect.fn.Return<void, never, GitHubHttp> {
  const http = yield* GitHubHttp;
  const warning = Effect.logWarning("GitHub did not confirm revocation of the temporary SSH key token.");
  yield* pipe(
    Effect.gen(function* () {
      const answer = yield* http.endToken(token);
      if (!succeeded(answer)) yield* warning;
    }),
    Effect.catchCause(() => warning),
  );
}

function* installKeys(input: PollInput, token: GitHubToken, normalizedKey: string): Effect.fn.Return<void, GitHubFailure, GitHubHttp> {
  const http = yield* GitHubHttp;
  // A 401 with temporary permission says nothing about the standing connection.
  const user = yield* pipe(
    Effect.gen(function* () {
      const answer = yield* http.read({ token, path: ["user"], query: {} });
      if (!succeeded(answer)) return yield* refusalWithCode("sshPermission");
      return yield* decoded({ schema: AuthenticatedUser, answer, doing: "checking the temporary GitHub approval" });
    }),
    Effect.mapError(() => refusalWithCode("sshPermission")),
  );
  if (String(user.id) !== input.account.id) return yield* refusalWithCode("wrongSshAccount");

  const { hasAuthKey, hasSigningKey } = yield* registeredKeys({ ...input, normalizedKey });
  const body = { title: sshKeyTitle(input.organization), key: input.sshPublicKey };
  const missing: Array<"keys" | "ssh_signing_keys"> = [];
  if (!hasAuthKey) missing.push("keys");
  if (!hasSigningKey) missing.push("ssh_signing_keys");
  for (const path of missing) {
    const answer = yield* pipe(
      Effect.gen(() => http.write({ method: "POST", path: ["user", path], token, body })),
      Effect.mapError(() => refusalWithCode("sshInstall")),
    );
    // A concurrent setup can win the race. Only the live proof below can accept a 422.
    if (!succeeded(answer) && answer.status !== 422) return yield* refusalWithCode("sshInstall");
  }
  yield* pipe(
    Effect.gen(() => proveOrganizationSshKey(input)),
    Effect.mapError((error) => (error.signInExpired ? error : refusalWithCode("sshVerification"))),
  );
}

function* pollSetup(input: PollInput): Effect.fn.Return<SetupStepFlowOutcome, GitHubFailure, GitHubHttp> {
  if (isGitHubAppToken(input.token)) return completed;
  const normalizedKey = yield* requiredKey(input.sshPublicKey);
  const binding = bindingOf(input, normalizedKey);
  const { ctx, requestId } = input;
  const claim = yield* setupState(() => ctx.runMutation(pending.claim, { requestId, ...binding }));
  if (claim.status === "invalid") return yield* refusalWithCode("invalidSshRequest");
  if (claim.status === "expired") return yield* refusalWithCode("expired");
  if (claim.status === "waiting") return claim;
  const { id, leaseUntil, step } = claim;
  const consume = setupState(() => ctx.runMutation(pending.finish, { id, leaseUntil }));
  const keys = yield* registeredKeys({ ...input, normalizedKey });
  if (keys.hasAuthKey && keys.hasSigningKey) {
    if (!(yield* consume)) return yield* refusalWithCode("expired");
    return completed;
  }
  const code = yield* setupState(() => openCredential(sealingKey(), claim, sealBinding(binding)));
  if (typeof code === "string") {
    yield* consume;
    return yield* refusalWithCode("invalidSshRequest");
  }
  const http = yield* GitHubHttp;
  // Keep acquisition and finalizer registration together even if the caller times out during the exchange.
  return yield* Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* (): Effect.fn.Return<SetupStepFlowOutcome, GitHubFailure, GitHubHttp> {
      const answer = yield* http.deviceToken(code.plaintext);
      const result = yield* decoded({ schema: DevicePoll, answer, doing: "checking GitHub SSH key approval" });
      if ("error" in result) {
        if (result.error === "authorization_pending" || result.error === "slow_down") {
          const requestedMs = Option.getOrElse(result.interval, () => 0) * 1000;
          const pollAfterMs = result.error === "slow_down" ? Math.max(step.pollAfterMs + 5000, requestedMs) : step.pollAfterMs;
          const active = yield* setupState(() => ctx.runMutation(pending.finish, { id, leaseUntil, pollAfterMs }));
          if (!active) return yield* refusalWithCode("expired");
          return { status: "waiting", requestId, step: { ...step, pollAfterMs } };
        }
        yield* consume;
        if (result.error === "access_denied") return yield* refusalWithCode("denied");
        if (result.error === "expired_token" || result.error === "token_expired") return yield* refusalWithCode("expired");
        return yield* refusalWithCode("sshPermission");
      }
      if (result.access_token === input.token.accessToken) {
        yield* consume;
        return yield* refusalWithCode("sshPermission");
      }
      const token = { accessToken: result.access_token, maybeRefreshToken: Option.none<string>() };
      return yield* pipe(
        Effect.gen(function* () {
          if (!(yield* consume)) return yield* refusalWithCode("expired");
          const grant = yield* decoded({ schema: TokenAnswer, answer, doing: "checking GitHub SSH key permission" });
          if (
            !succeeded(answer) ||
            Option.isSome(grant.error) ||
            !Option.exists(grant.token_type, (type) => type.toLowerCase() === "bearer") ||
            !Option.exists(grant.scope, (scope) => sameScopes({ granted: scope.split(/[\s,]+/), asked: SSH_SCOPES }))
          ) {
            return yield* refusalWithCode("sshPermission");
          }
          yield* restore(Effect.gen(() => installKeys(input, token, normalizedKey)));
          return completed;
        }),
        Effect.ensuring(Effect.gen(() => revokeTemporaryToken(token))),
      );
    }),
  );
}

/** Builds the connector's `OrganizationSshKey` setup step wired through `run`. */
export const organizationSshKeySetupStep = (
  run: <A>(step: () => Effect.fn.Return<A, GitHubFailure, GitHubHttp>) => Effect.Effect<A, SystemError>,
): OrganizationSshKeySetupStep<GitHubToken> =>
  organizationSshKeyStep({
    step: SSH_KEY_STEP,
    host: GITHUB_HOST,
    methods: [INDIVIDUAL_ACCOUNT_OPTION_ID],
    keyTitle: ({ organization }) => sshKeyTitle(organization),
    instructions: ({ organization }) => sshKeySetupInstructions(organization),
    pagePathSegmentsOf: () => Option.some(GITHUB_SSH_NEW_PATH),
    prove: ({ token, organization, account, sshPublicKey }) => run(() => proveOrganizationSshKey({ token, organization, account, sshPublicKey })),
    automate: {
      start: (input) => run(() => startSetup(input)),
      poll: (input) => run(() => pollSetup(input)),
    },
  });
