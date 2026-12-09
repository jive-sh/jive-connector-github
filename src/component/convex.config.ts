import { defineComponent } from "convex/server";
import { v } from "convex/values";

export default defineComponent("github", {
  env: {
    // Seals each connection's credential. Unset, nothing connects and nothing is opened.
    CONNECTION_KEY: v.optional(v.string()),
    REQUIRE_ACCOUNT_ACTIVATION: v.optional(v.literal("true")),
    // Unset, GitHub itself. Tests name a fake on this machine; any other address must be HTTPS.
    GITHUB_API_URL: v.optional(v.string()),
    GITHUB_WEB_URL: v.optional(v.string()),
  },
});
