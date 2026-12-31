import { v } from "convex/values";
import { Option, Record } from "effect";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { internalMutation } from "./_generated/server";
import { pendingSshKeySetup, sshKeyBinding } from "./schema";

// Outlast the abstract's 30-second system call timeout. A failed worker cannot lock the request indefinitely.
const POLL_LEASE_MS = 60_000;

export const begin = internalMutation({
  args: pendingSshKeySetup,
  handler: async (ctx, request): Promise<Id<"pendingSshKeySetup">> => {
    const id = await ctx.db.insert("pendingSshKeySetup", { ...request, nextPollAt: Date.now() + request.pollAfterMs });
    // Also discard the sealed device code when the owner closes setup without polling again.
    await ctx.scheduler.runAt(request.expiresAt, internal.pendingSshKeySetup.expire, { id });
    return id;
  },
});

export const expire = internalMutation({
  args: { id: v.id("pendingSshKeySetup") },
  handler: async (ctx, { id }) => {
    const maybeRequest = Option.fromNullOr(await ctx.db.get(id));
    if (Option.exists(maybeRequest, (request) => request.expiresAt <= Date.now())) await ctx.db.delete(id);
  },
});

export const claim = internalMutation({
  args: { requestId: v.string(), ...sshKeyBinding },
  handler: async (ctx, { requestId, connection, organization, accountId, normalizedKey }) => {
    const maybeId = Option.fromNullOr(ctx.db.normalizeId("pendingSshKeySetup", requestId));
    if (Option.isNone(maybeId)) return { status: "invalid" } as const;
    const maybeRequest = Option.fromNullOr(await ctx.db.get(maybeId.value));
    if (
      Option.isNone(maybeRequest) ||
      maybeRequest.value.connection !== connection ||
      maybeRequest.value.organization !== organization ||
      maybeRequest.value.accountId !== accountId ||
      maybeRequest.value.normalizedKey !== normalizedKey
    ) {
      return { status: "invalid" } as const;
    }
    const request = maybeRequest.value;
    const now = Date.now();
    if (request.expiresAt <= now) {
      await ctx.db.delete(request._id);
      return { status: "expired" } as const;
    }
    const { verificationUrl, userCode, expiresAt, pollAfterMs } = request;
    const step = {
      kind: "device-code" as const,
      verificationUrl,
      ...Record.getSomes({ verificationUrlComplete: Option.fromUndefinedOr(request.verificationUrlComplete) }),
      userCode,
      expiresAt,
      pollAfterMs,
    };
    if (request.nextPollAt > now) return { status: "waiting", requestId, step } as const;
    // Reserve the next poll atomically so concurrent callers cannot race the device exchange.
    const leaseUntil = now + Math.max(POLL_LEASE_MS, pollAfterMs);
    await ctx.db.patch(request._id, { nextPollAt: leaseUntil });
    return { status: "ready", id: request._id, leaseUntil, sealed: request.sealed, keyVersion: request.keyVersion, step } as const;
  },
});

export const finish = internalMutation({
  args: { id: v.id("pendingSshKeySetup"), leaseUntil: v.number(), pollAfterMs: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const { id, leaseUntil } = args;
    const maybeRequest = Option.fromNullOr(await ctx.db.get(id));
    if (Option.isNone(maybeRequest) || maybeRequest.value.nextPollAt !== leaseUntil) return false;
    const request = maybeRequest.value;
    const now = Date.now();
    const valid = request.expiresAt > now;
    const maybePollAfterMs = Option.fromUndefinedOr(args.pollAfterMs);
    if (!valid || Option.isNone(maybePollAfterMs)) await ctx.db.delete(id);
    else await ctx.db.patch(id, { pollAfterMs: maybePollAfterMs.value, nextPollAt: now + maybePollAfterMs.value });
    return valid;
  },
});
