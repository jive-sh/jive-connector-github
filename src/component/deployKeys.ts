import { makeFunctionReference } from "convex/server";
import { v } from "convex/values";
import { Option } from "effect";
import { internalAction, internalMutation, internalQuery } from "./_generated/server";
import { connector, github } from "./connector";

/**
 * Internal tracking and scheduled revocation for ephemeral GitHub Pages deploy keys.
 * Only non-secret metadata is persisted; revocation opens the connection via `connector.maintainStoredResource`.
 */

const MAX_RETRY_ATTEMPTS = 5;
const RETRY_DELAY_MS = 60_000;

interface StoredDeployKeyRecord {
  readonly id: string;
  readonly connectionId: string;
  readonly organization: string;
  readonly repository: string;
  readonly repositoryImmutableId: string;
  readonly ownerImmutableId: string;
  readonly keyId: number;
  readonly title: string;
  readonly expiresAt: number;
}

type ReadResult = { readonly status: "missing" } | { readonly status: "found"; readonly record: StoredDeployKeyRecord };

const own = {
  read: makeFunctionReference<"query", { readonly id: string }, ReadResult>("deployKeys:read"),
  remove: makeFunctionReference<"mutation", { readonly id: string }, void>("deployKeys:remove"),
  scheduleRevoke: makeFunctionReference<"mutation", { readonly id: string; readonly delayMs: number; readonly attempt: number }, void>(
    "deployKeys:scheduleRevoke",
  ),
  revoke: makeFunctionReference<"action", { readonly id: string; readonly attempt: number }, { readonly status: string }>("deployKeys:revoke"),
};

/** Stores a newly registered deploy key (without secrets) and schedules its automatic revocation at expiry. */
export const record = internalMutation({
  args: {
    connectionId: v.string(),
    organization: v.string(),
    repository: v.string(),
    repositoryImmutableId: v.string(),
    ownerImmutableId: v.string(),
    keyId: v.number(),
    title: v.string(),
    expiresAt: v.number(),
  },
  returns: v.string(),
  handler: async (ctx, args) => {
    const id = await ctx.db.insert("deployKeys", args);
    const delayMs = Math.max(0, args.expiresAt - Date.now());
    await ctx.scheduler.runAfter(delayMs, own.revoke, { id: String(id), attempt: 0 });
    return String(id);
  },
});

export const read = internalQuery({
  args: { id: v.string() },
  returns: v.union(
    v.object({ status: v.literal("missing") }),
    v.object({
      status: v.literal("found"),
      record: v.object({
        id: v.string(),
        connectionId: v.string(),
        organization: v.string(),
        repository: v.string(),
        repositoryImmutableId: v.string(),
        ownerImmutableId: v.string(),
        keyId: v.number(),
        title: v.string(),
        expiresAt: v.number(),
      }),
    }),
  ),
  handler: async (ctx, args) => {
    const maybeId = Option.fromNullOr(ctx.db.normalizeId("deployKeys", args.id));
    if (Option.isNone(maybeId)) return { status: "missing" as const };
    const maybeRow = Option.fromNullOr(await ctx.db.get(maybeId.value));
    if (Option.isNone(maybeRow)) return { status: "missing" as const };
    const row = maybeRow.value;
    return {
      status: "found" as const,
      record: {
        id: String(row._id),
        connectionId: row.connectionId,
        organization: row.organization,
        repository: row.repository,
        repositoryImmutableId: row.repositoryImmutableId,
        ownerImmutableId: row.ownerImmutableId,
        keyId: row.keyId,
        title: row.title,
        expiresAt: row.expiresAt,
      },
    };
  },
});

export const expiredForRepository = internalQuery({
  args: { connectionId: v.string(), repository: v.string(), now: v.number() },
  returns: v.array(
    v.object({
      id: v.string(),
      repositoryImmutableId: v.string(),
      ownerImmutableId: v.string(),
      keyId: v.number(),
      expiresAt: v.number(),
    }),
  ),
  handler: async (ctx, args) => {
    const rows = await ctx.db
      .query("deployKeys")
      .withIndex("by_connection_and_repository", (q) => q.eq("connectionId", args.connectionId).eq("repository", args.repository))
      .collect();
    return rows
      .filter((row) => row.expiresAt <= args.now)
      .map((row) => ({
        id: String(row._id),
        repositoryImmutableId: row.repositoryImmutableId,
        ownerImmutableId: row.ownerImmutableId,
        keyId: row.keyId,
        expiresAt: row.expiresAt,
      }));
  },
});

export const remove = internalMutation({
  args: { id: v.string() },
  returns: v.null(),
  handler: async (ctx, args) => {
    const maybeId = Option.fromNullOr(ctx.db.normalizeId("deployKeys", args.id));
    if (Option.isNone(maybeId)) return;
    const maybeRow = Option.fromNullOr(await ctx.db.get(maybeId.value));
    if (Option.isSome(maybeRow)) await ctx.db.delete(maybeRow.value._id);
  },
});

export const scheduleRevoke = internalMutation({
  args: { id: v.string(), delayMs: v.number(), attempt: v.number() },
  returns: v.null(),
  handler: async (ctx, args) => {
    const maybeId = Option.fromNullOr(ctx.db.normalizeId("deployKeys", args.id));
    if (Option.isNone(maybeId)) return;
    const maybeRow = Option.fromNullOr(await ctx.db.get(maybeId.value));
    if (Option.isSome(maybeRow)) await ctx.scheduler.runAfter(Math.max(0, args.delayMs), own.revoke, { id: args.id, attempt: args.attempt });
  },
});

/**
 * Revokes an expired deploy key on GitHub through `connector.maintainStoredResource` and removes its tracking row.
 * Keeps the tracking row and schedules a bounded retry when GitHub returns a transient error.
 */
export const revoke = internalAction({
  args: { id: v.string(), attempt: v.optional(v.number()) },
  returns: v.object({ status: v.union(v.literal("revoked"), v.literal("missing"), v.literal("deferred"), v.literal("retry")) }),
  handler: async (ctx, args) => {
    const found = await ctx.runQuery(own.read, { id: args.id });
    if (found.status === "missing") return { status: "missing" as const };
    const { record: tracked } = found;
    const now = Date.now();
    const attempt = Option.getOrElse(Option.fromUndefinedOr(args.attempt), () => 0);
    if (tracked.expiresAt > now) {
      await ctx.runMutation(own.scheduleRevoke, { id: tracked.id, delayMs: tracked.expiresAt - now, attempt });
      return { status: "deferred" as const };
    }
    const maintained = await connector.maintainStoredResource(
      ctx,
      { connection: tracked.connectionId, organization: tracked.organization, resourceType: "site", id: tracked.repository },
      ({ token }) =>
        github.revokeDeployKey({
          token,
          repository: tracked.repository,
          repositoryImmutableId: tracked.repositoryImmutableId,
          ownerImmutableId: tracked.ownerImmutableId,
          keyId: tracked.keyId,
        }),
    );
    if (maintained.status === "maintained") {
      await ctx.runMutation(own.remove, { id: tracked.id });
      return { status: "revoked" as const };
    }
    if (attempt < MAX_RETRY_ATTEMPTS) {
      await ctx.runMutation(own.scheduleRevoke, { id: tracked.id, delayMs: RETRY_DELAY_MS * (attempt + 1), attempt: attempt + 1 });
    }
    return { status: "retry" as const };
  },
});
