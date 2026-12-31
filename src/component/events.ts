import { v } from "convex/values";
import { Option } from "effect";
import { internalQuery } from "./_generated/server";
import { connector } from "./connector";

export const { receive, poll } = connector.events;

const MAX_WEBHOOK_CONNECTIONS = 100;

/**
 * Bounded indexed lookup of active GitHub connections for `organization` (both owned and shared), used internally by
 * `events:receive` to resolve per-connection sealed webhook secrets without full-table scans.
 */
export const sealedWebhookConnections = internalQuery({
  args: { organization: v.string() },
  returns: v.array(
    v.object({
      connection: v.string(),
      organization: v.string(),
      accountId: v.string(),
      sealed: v.string(),
      keyVersion: v.number(),
    }),
  ),
  handler: async (ctx, { organization }) => {
    const seen = new Set<string>();
    const results: Array<{
      readonly connection: string;
      readonly organization: string;
      readonly accountId: string;
      readonly sealed: string;
      readonly keyVersion: number;
    }> = [];

    const owned = await ctx.db
      .query("connections")
      .withIndex("by_organization_and_system", (q) => q.eq("organization", organization).eq("system", "github"))
      .take(MAX_WEBHOOK_CONNECTIONS);
    for (const row of owned) {
      const id = String(row._id);
      if (seen.has(id)) continue;
      seen.add(id);
      results.push({
        connection: id,
        organization: row.organization,
        accountId: row.account.id,
        sealed: row.sealed,
        keyVersion: row.keyVersion,
      });
    }

    const uses = await ctx.db
      .query("connectionUses")
      .withIndex("by_organization_and_system", (q) => q.eq("organization", organization).eq("system", "github"))
      .take(MAX_WEBHOOK_CONNECTIONS);
    for (const use of uses) {
      const id = String(use.connection);
      if (seen.has(id)) continue;
      const maybeRow = Option.fromNullOr(await ctx.db.get(use.connection));
      if (Option.isNone(maybeRow) || maybeRow.value.system !== "github") continue;
      seen.add(id);
      results.push({
        connection: id,
        organization: maybeRow.value.organization,
        accountId: maybeRow.value.account.id,
        sealed: maybeRow.value.sealed,
        keyVersion: maybeRow.value.keyVersion,
      });
    }

    return results;
  },
});
