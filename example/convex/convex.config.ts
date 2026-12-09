import { defineApp } from "convex/server";
import { v } from "convex/values";
import github from "jive-connector-github/convex.config.js";

const app = defineApp({
  env: { CONNECTION_KEY: v.optional(v.string()), GITHUB_API_URL: v.optional(v.string()), GITHUB_WEB_URL: v.optional(v.string()) },
});
app.use(github, {
  env: { CONNECTION_KEY: app.env.CONNECTION_KEY, GITHUB_API_URL: app.env.GITHUB_API_URL, GITHUB_WEB_URL: app.env.GITHUB_WEB_URL },
});

export default app;
