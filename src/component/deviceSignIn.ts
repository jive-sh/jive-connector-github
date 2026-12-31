import { v } from "convex/values";
import { Array as Arr, Effect, Option, Record, Result, Schema } from "effect";
import { defineDeviceSignIn, DeviceVerification, recordSetupStep, type DeviceSignInAttempt, type SystemCtx } from "jive-abstract-connector";
import { GITHUB_APP_OPTION_ID, INDIVIDUAL_ACCOUNT_OPTION_ID } from "../identity";
import { api } from "./_generated/api";
import { query } from "./_generated/server";
import { github } from "./connector";
import { GITHUB_APP_INSTALL_URL, importGitHubAppPrivateKey, readGitHubAppConfigFromEnv } from "./github/appAuth";
import { credentialFor, githubAppCredentialFor } from "./github/credential";
import { isOrganizationName } from "./github/names";
import { SSH_KEY_STEP } from "./github/orgSshKey";
import { deviceRefusals, verificationUrl } from "./github/signIn";

const APP_INSTALL_TTL_MS = 15 * 60 * 1000;
const APP_POLL_INTERVAL_MS = 5_000;

const SealedAppInstallState = Schema.fromJsonString(
  Schema.Struct({
    kind: Schema.Literal("github-app"),
    owner: Schema.String,
  }),
);
const encodeAppInstallState = Schema.encodeSync(SealedAppInstallState);

const connectWithReach = async (
  ctx: SystemCtx,
  {
    owner,
    organization,
    uses,
    method,
    requested,
    blob,
  }: {
    readonly owner: string;
    readonly organization: string;
    readonly uses: Array<{ readonly organization: string; readonly reach: Array<string> }>;
    readonly method: string;
    readonly requested: Array<{ readonly provider: string; readonly resourceType: string }>;
    readonly blob: string;
  },
) => {
  // An unconfigured reach belongs only to the organization that started the sign-in.
  const maybeUnconfigured = Option.filter(
    Arr.head(uses),
    (use) => uses.length === 1 && use.organization === organization && use.reach.length === 1 && use.reach.includes("*"),
  );
  return Option.isSome(maybeUnconfigured)
    ? await ctx.runAction(api.connection.connect, { organization, reach: maybeUnconfigured.value.reach, method, requested, blob })
    : await ctx.runAction(api.connection.connectShared, { owner, uses, method, requested, blob });
};

const connectedAttemptOf = (answer: {
  readonly status: "connected";
  readonly account: { readonly id: string; readonly name: string };
  readonly connection: string;
}): DeviceSignInAttempt => ({
  status: "connected",
  account: answer.account.name,
  maybeConnectionId: Option.some(answer.connection),
  maybePreviousNotEnded: "previousNotEnded" in answer && typeof answer.previousNotEnded === "string" ? Option.some(answer.previousNotEnded) : Option.none(),
});

/** Resolves the GitHub owner login to poll for a `jive-app` installation, from the explicit input or the org's reach. */
const resolveAppTargetOwner = ({
  sealedOwner,
  organization,
  uses,
}: {
  readonly sealedOwner: string;
  readonly organization: string;
  readonly uses: ReadonlyArray<{ readonly organization: string; readonly reach: ReadonlyArray<string> }>;
}): Option.Option<string> => {
  if (sealedOwner.length > 0) return Option.some(sealedOwner);
  const maybeUse = Arr.findFirst(uses, (use) => use.organization === organization);
  if (Option.isNone(maybeUse)) return Option.none();
  const namedReach = maybeUse.value.reach.filter((entry) => entry !== "*");
  if (namedReach.length === 1) {
    return Option.filter(Arr.head(namedReach), isOrganizationName);
  }
  return Option.none();
};

const deviceSignIn = defineDeviceSignIn({
  system: "github",
  name: "GitHub",
  maybeSealingKey: () => Option.fromUndefinedOr(process.env["CONNECTION_KEY"]),
  methods: {
    [INDIVIDUAL_ACCOUNT_OPTION_ID]: {
      verification: DeviceVerification.Page({ url: verificationUrl }),
      begin: async ({ requested }) => {
        const asked = credentialFor({ requested });
        if (asked.status === "refused") return asked;
        const answer = await Effect.runPromise(Effect.result(github.startDevice({ scopes: asked.scopes })));
        if (Result.isFailure(answer)) return { status: "failed" };
        return { status: "granted", grant: { ...answer.success, maybeVerificationUrl: Option.none(), maybeVerificationUrlComplete: Option.none() } };
      },
      approve: async (ctx, { owner, organization, uses, method, deviceCode, requested }): Promise<DeviceSignInAttempt> => {
        const blob = JSON.stringify({ deviceCode });
        const answer = await connectWithReach(ctx, { owner, organization, uses, method, requested, blob });
        if (answer.status === "connected") return connectedAttemptOf(answer);
        switch (answer.reason) {
          case `connecting failed: ${deviceRefusals.pending}`:
            return { status: "retry", extraMs: 0 };
          case `connecting failed: ${deviceRefusals.slowDown}`:
            return { status: "retry", extraMs: 5000 };
          case `connecting failed: ${deviceRefusals.denied}`:
            return { status: "denied", reason: deviceRefusals.denied };
          case `connecting failed: ${deviceRefusals.expired}`:
            return { status: "expired" };
          default:
            return answer;
        }
      },
    },
    [GITHUB_APP_OPTION_ID]: {
      verification: DeviceVerification.Page({ url: GITHUB_APP_INSTALL_URL }),
      auditProbe: { skip: "Requires deployment-time GITHUB_APP_PRIVATE_KEY secret unavailable during audit." },
      begin: async ({ inputs, requested }) => {
        const asked = githubAppCredentialFor({ requested });
        if (asked.status === "refused") return asked;
        const maybeAppConfig = readGitHubAppConfigFromEnv();
        if (Option.isNone(maybeAppConfig)) {
          return { status: "refused", reason: deviceRefusals.appNotConfigured };
        }
        const keyCheck = await Effect.runPromise(Effect.result(importGitHubAppPrivateKey(maybeAppConfig.value.privateKey)));
        if (Result.isFailure(keyCheck)) {
          return { status: "refused", reason: deviceRefusals.appNotConfigured };
        }
        const maybeExplicitOwner = Option.filter(
          Option.map(Record.get(inputs, "organization"), (value) => value.trim()),
          (value) => value.length > 0,
        );
        if (Option.isSome(maybeExplicitOwner) && !isOrganizationName(maybeExplicitOwner.value)) {
          return { status: "refused", reason: `"${maybeExplicitOwner.value}" isn't a valid GitHub organization or user login.` };
        }
        const owner = Option.getOrElse(maybeExplicitOwner, () => "");
        return {
          status: "granted",
          grant: {
            userCode: "",
            deviceCode: encodeAppInstallState({ kind: "github-app", owner }),
            expiresAt: Date.now() + APP_INSTALL_TTL_MS,
            intervalMs: APP_POLL_INTERVAL_MS,
            maybeVerificationUrl: Option.some(GITHUB_APP_INSTALL_URL),
            maybeVerificationUrlComplete: Option.some(GITHUB_APP_INSTALL_URL),
          },
        };
      },
      approve: async (ctx, { owner, organization, uses, method, deviceCode, requested }): Promise<DeviceSignInAttempt> => {
        const maybeState = Schema.decodeUnknownOption(SealedAppInstallState)(deviceCode);
        if (Option.isNone(maybeState)) {
          return { status: "refused", reason: "The Jive GitHub App installation request could not be read. Start again." };
        }
        const maybeTargetOwner = resolveAppTargetOwner({ sealedOwner: maybeState.value.owner, organization, uses });
        if (Option.isNone(maybeTargetOwner)) {
          return { status: "refused", reason: "Specify the GitHub organization or user login in the organization input to connect the Jive GitHub App." };
        }
        const targetOwner = maybeTargetOwner.value;
        const blob = encodeAppInstallState({ kind: "github-app", owner: targetOwner });
        const answer = await connectWithReach(ctx, { owner, organization, uses, method, requested, blob });
        if (answer.status === "connected") {
          const servedOrgs = Arr.dedupe([organization, ...uses.map((use) => use.organization)]);
          for (const org of servedOrgs) {
            await Effect.runPromise(Effect.ignore(recordSetupStep(ctx, { connection: answer.connection, organization: org, step: SSH_KEY_STEP })));
          }
          return connectedAttemptOf(answer);
        }
        if (answer.reason === `connecting failed: ${deviceRefusals.installationPending}`) {
          return { status: "retry", extraMs: 0 };
        }
        return answer;
      },
    },
  },
});

export const { start, reserve, cancelStart, activate, poll, claim, finishPoll, present } = deviceSignIn;

/** Where a sign-in is, with null for what its state doesn't have. */
const encodeDiagnostic = Schema.encodeSync(
  Schema.Struct({
    createdAt: Schema.Number,
    expiresAt: Schema.Number,
    state: Schema.Literals(["starting", "waiting", "finished"]),
    result: Schema.OptionFromNullOr(Schema.Literals(["connected", "denied", "expired", "refused"])),
    pollAt: Schema.OptionFromNullOr(Schema.Number),
    intervalMs: Schema.OptionFromNullOr(Schema.Number),
  }),
);

/** Recent states only. The organization can diagnose a sign-in without opening its code or credential. */
export const diagnostics = query({
  args: { organization: v.string() },
  handler: async (ctx, { organization }) =>
    (
      await ctx.db
        .query("deviceSignIns")
        .withIndex("by_organization", (q) => q.eq("organization", organization))
        .order("desc")
        .take(20)
    ).map(({ _creationTime, expiresAt, state }) =>
      encodeDiagnostic({
        createdAt: _creationTime,
        expiresAt,
        state: state.status,
        result: state.status === "finished" ? Option.some(state.result.status) : Option.none(),
        pollAt: state.status === "waiting" ? Option.some(state.pollAt) : Option.none(),
        intervalMs: state.status === "waiting" ? Option.some(state.intervalMs) : Option.none(),
      }),
    ),
});
