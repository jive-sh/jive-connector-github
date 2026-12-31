import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import { connectionTables, deviceSignInTable } from "jive-abstract-connector";

export const sshKeyBinding = {
  connection: v.string(),
  organization: v.string(),
  accountId: v.string(),
  normalizedKey: v.string(),
};

export const pendingSshKeySetup = {
  ...sshKeyBinding,
  sealed: v.string(),
  keyVersion: v.number(),
  verificationUrl: v.string(),
  verificationUrlComplete: v.optional(v.string()),
  userCode: v.string(),
  expiresAt: v.number(),
  pollAfterMs: v.number(),
};

// The component's own tables; an installing app cannot read them except through the component's functions.
export default defineSchema({
  ...connectionTables,
  deviceSignIns: deviceSignInTable,
  pendingSshKeySetup: defineTable({ ...pendingSshKeySetup, nextPollAt: v.number() }),
});
