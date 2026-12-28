import { v } from "convex/values";
import { Array as Arr, Effect, Option, Result, Schema } from "effect";
import { defineDeviceSignIn, DeviceVerification, type DeviceSignInAttempt } from "jive-abstract-connector";
import { api } from "./_generated/api";
import { query } from "./_generated/server";
import { github } from "./connector";
import { credentialFor } from "./github/credential";
import { deviceRefusals, verificationUrl } from "./github/signIn";

const deviceSignIn = defineDeviceSignIn({
  system: "github",
  name: "GitHub",
  verification: DeviceVerification.Page({ url: verificationUrl }),
  maybeSealingKey: () => Option.fromUndefinedOr(process.env["CONNECTION_KEY"]),
  begin: async ({ requested }) => {
    const asked = credentialFor({ requested });
    if (asked.status === "refused") return asked;
    const answer = await Effect.runPromise(Effect.result(github.startDevice({ scopes: asked.scopes })));
    if (Result.isFailure(answer)) return { status: "failed" };
    return { status: "granted", grant: { ...answer.success, maybeVerificationUrl: Option.none(), maybeVerificationUrlComplete: Option.none() } };
  },
  approve: async (ctx, { owner, organization, uses, deviceCode, requested }): Promise<DeviceSignInAttempt> => {
    const blob = JSON.stringify({ deviceCode });
    // An unconfigured reach belongs only to the organization that started the sign-in.
    const maybeUnconfigured = Option.filter(
      Arr.head(uses),
      (use) => uses.length === 1 && use.organization === organization && use.reach.length === 1 && use.reach.includes("*"),
    );
    const answer = Option.isSome(maybeUnconfigured)
      ? await ctx.runAction(api.connection.connect, { organization, reach: maybeUnconfigured.value.reach, requested, blob })
      : await ctx.runAction(api.connection.connectShared, { owner, uses, requested, blob });
    if (answer.status === "connected")
      return {
        status: "connected",
        account: answer.account.name,
        maybeConnectionId: Option.some(answer.connection),
        maybePreviousNotEnded:
          "previousNotEnded" in answer && typeof answer.previousNotEnded === "string" ? Option.some(answer.previousNotEnded) : Option.none(),
      };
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
