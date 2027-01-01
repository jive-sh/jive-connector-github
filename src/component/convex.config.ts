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
    // Shared Jive GitHub App (`clanker-jive`, default App ID 4617825) private key (PEM or single-line base64 PEM); never used by `custom-app`.
    GITHUB_APP_ID: v.optional(v.string()),
    GITHUB_APP_PRIVATE_KEY: v.optional(v.string()),
    // Shared Jive GitHub App webhook secrets (`_PREVIOUS` optional during zero-downtime rotation); never used by `custom-app`.
    GITHUB_WEBHOOK_SECRET: v.optional(v.string()),
    GITHUB_WEBHOOK_SECRET_PREVIOUS: v.optional(v.string()),
  },
});
