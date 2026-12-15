import { makeFunctionReference, type ApiFromModules, type FunctionArgs, type FunctionReturnType } from "convex/server";
import { v } from "convex/values";
import { Effect, Option, Result } from "effect";
import { defineDeviceSignIn, refused, type DeviceSignInAttempt } from "jive-abstract-connector";
import { approvalFor, deviceSelection, isApproval } from "../git-host/registration";
import { api } from "./_generated/api";
import { action, query } from "./_generated/server";
import { github } from "./connector";
import { credentialFor } from "./github/credential";
import { isNumericId } from "./github/names";
import { deviceRefusals, verificationUrl } from "./github/signIn";

const deviceSignIn = defineDeviceSignIn({
  system: "github",
  name: "GitHub",
  verificationUrl,
  sealingKey: () => process.env["CONNECTION_KEY"],
  begin: async ({ requested }) => {
    const selection = deviceSelection(requested);
    if (!selection) return null;
    const asked = credentialFor({ requested: selection.resources, registerOrganizationSshKey: Option.isSome(selection.registration) });
    if (asked.status === "refused") return asked;
    const answer = await Effect.runPromise(Effect.result(github.startDevice({ scopes: asked.scopes })));
    return Result.isSuccess(answer) ? answer.success : null;
  },
  approve: async (ctx, { owner, organization, uses, deviceCode, requested: selected }): Promise<DeviceSignInAttempt> => {
    const selection = deviceSelection(selected);
    if (!selection) return { status: "refused", reason: "Invalid sign-in selection." };
    const { resources: requested, registration } = selection;
    const consent = Option.getOrUndefined(registration);
    const blob = JSON.stringify({ deviceCode, registration: consent });
    const replacing = consent?.replacing === undefined ? undefined : { organization, ...consent.replacing };
    const [use] = uses;
    // An unconfigured reach belongs only to the organization that started the sign-in.
    const answer = uses.length === 1 && use?.organization === organization && use.reach.length === 1 && use.reach[0] === "*"
      ? replacing === undefined
        ? await ctx.runAction(api.connection.connect, { organization, reach: use.reach, requested, blob })
        : await ctx.runAction(api.connection.reconnect, { organization, reach: use.reach, requested, blob, replacing })
      : await ctx.runAction(api.connection.connectShared, { owner, uses, requested, blob, ...(replacing ? { replacing } : {}) });
    if (answer.status === "connected") return {
      status: "connected", account: answer.account.name, connectionId: answer.connection,
      ...("previousNotEnded" in answer && typeof answer.previousNotEnded === "string" ? { previousNotEnded: answer.previousNotEnded } : {}),
    };
    switch (answer.reason) {
      case `connecting failed: ${deviceRefusals.pending}`: return { status: "retry", extraMs: 0 };
      case `connecting failed: ${deviceRefusals.slowDown}`: return { status: "retry", extraMs: 5000 };
      case `connecting failed: ${deviceRefusals.denied}`: return { status: "denied", reason: deviceRefusals.denied };
      case `connecting failed: ${deviceRefusals.expired}`: return { status: "expired" };
      default: return answer;
    }
  },
});

export const { start: begin, reserve, cancelStart, activate, poll, claim, finishPoll, present } = deviceSignIn;

type Begin = ApiFromModules<{ deviceSignIn: { begin: typeof begin } }>["deviceSignIn"]["begin"];
const beginRequest = makeFunctionReference<"action", FunctionArgs<Begin>, FunctionReturnType<Begin>>("deviceSignIn:begin");
const deviceOwner = { owner: v.string(), organization: v.string() };
const resource = v.object({ provider: v.string(), resourceType: v.string() });
const replacement = v.object({ connection: v.string(), accountId: v.string() });

/** Only the installing organization can bind a registration to its verified organization and current key. */
export const start = action({
  args: {
    ...deviceOwner, inputs: v.optional(v.record(v.string(), v.string())), requested: v.array(resource),
    organizationSshKeyBinding: v.optional(v.string()), replacing: v.optional(replacement),
  },
  returns: v.union(
    v.object({
      status: v.literal("started"), requestId: v.string(), userCode: v.string(),
      verificationUrl: v.string(), verificationUrlComplete: v.optional(v.string()),
      expiresAt: v.number(), pollAfterMs: v.number(),
    }),
    refused,
  ),
  handler: async (ctx, { requested, organizationSshKeyBinding, replacing, ...args }): Promise<FunctionReturnType<Begin>> => {
    if (requested.some(isApproval)) return { status: "refused", reason: "Invalid sign-in selection." };
    if (replacing !== undefined) {
      if (!organizationSshKeyBinding || !replacing.connection.trim() || !isNumericId(replacing.accountId) ||
          !Number.isSafeInteger(Number(replacing.accountId))) {
        return { status: "refused", reason: "Invalid sign-in selection." };
      }
      const current = await ctx.runQuery(api.connection.status, { organization: args.organization, connection: replacing.connection });
      if (current.status !== "connected" || current.account.id !== replacing.accountId ||
          (current.expiresAt !== null && !(current.expiresAt > Date.now()))) {
        return { status: "refused", reason: "The selected connector account did not match." };
      }
    }
    if (organizationSshKeyBinding !== undefined) {
      requested.push(approvalFor({ binding: organizationSshKeyBinding, ...(replacing === undefined ? {} : { replacing }) }));
    }
    return await ctx.runAction(beginRequest, { ...args, requested });
  },
});

/** A finished device result can be replayed. It cannot authorize a replacement credential or a new attempt. */
export const registration = query({
  args: { ...deviceOwner, requestId: v.string(), connection: v.optional(v.string()) },
  returns: v.union(
    v.object({ status: v.literal("ordinary") }),
    v.object({ status: v.literal("denied") }),
    v.object({
      status: v.literal("requested"), binding: v.string(), attempt: v.string(), expiresAt: v.number(), replacing: v.optional(replacement),
    }),
  ),
  handler: async (ctx, { owner, organization, requestId, connection }) => {
    const denied = { status: "denied" } as const;
    const row = await ctx.db.query("deviceSignIns").withIndex("by_owner", (q) => q.eq("owner", owner)).unique();
    if (!row || row.organization !== organization || row.requestId !== requestId) return denied;
    const selection = deviceSelection(row.requested ?? []);
    if (!selection) return denied;
    if (Option.isNone(selection.registration)) return { status: "ordinary" as const };
    if (row.expiresAt <= Date.now()) return denied;
    const { replacing } = selection.registration.value;
    if (connection !== undefined && replacing !== undefined && connection !== replacing.connection) return denied;
    if (connection !== undefined && (row.state.status !== "finished" || row.state.result.status !== "connected" ||
        row.state.result.connectionId !== connection)) return denied;
    return { status: "requested" as const, ...selection.registration.value, expiresAt: row.expiresAt };
  },
});

/** Recent states only. The organization can diagnose a sign-in without opening its code or credential. */
export const diagnostics = query({
  args: { organization: v.string() },
  handler: async (ctx, { organization }) => (await ctx.db.query("deviceSignIns")
    .filter((q) => q.eq(q.field("organization"), organization)).order("desc").take(20)).map(({ _creationTime, expiresAt, state }) => ({
      createdAt: _creationTime, expiresAt, state: state.status,
      result: state.status === "finished" ? state.result.status : null,
      pollAt: state.status === "waiting" ? state.pollAt : null,
      intervalMs: state.status === "waiting" ? state.intervalMs : null,
    })),
});
