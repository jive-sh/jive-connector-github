import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import { connectionTables, deviceSignInTable } from "jive-abstract-connector";

// The component's own tables; an installing app cannot read them except through the component's functions.
export default defineSchema({
  ...connectionTables,
  deviceSignIns: deviceSignInTable.index("by_organization", ["organization"]),
  deployKeys: defineTable({
    connectionId: v.string(),
    organization: v.string(),
    repository: v.string(),
    repositoryImmutableId: v.string(),
    ownerImmutableId: v.string(),
    keyId: v.number(),
    title: v.string(),
    expiresAt: v.number(),
  })
    .index("by_connection_and_repository", ["connectionId", "repository"])
    .index("by_connection_repository_and_expires_at", ["connectionId", "repository", "expiresAt"])
    .index("by_expires_at", ["expiresAt"]),
});
