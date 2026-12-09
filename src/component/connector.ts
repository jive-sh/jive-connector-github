import { defineConnector } from "jive-abstract-connector";
import { gitHost } from "jive-abstract-resource-provider-git-host";
import { staticSiteHost } from "jive-abstract-resource-provider-static-site-host";
import { GITHUB } from "./github/http/impl";
import type { GitHubToken } from "./github/http/interface";
import { gitHubSystem } from "./github/system";

/** GitHub behind `defineConnector`'s check of the grant and the connection's reach, which every function here goes through. */
export const github = gitHubSystem(() => ({ api: process.env["GITHUB_API_URL"] ?? GITHUB.api, web: process.env["GITHUB_WEB_URL"] ?? GITHUB.web }));

/** One GitHub sign-in for both providers: organizations and repositories (git-host), and GitHub Pages sites (static-site-host). */
export const connector: ReturnType<typeof defineConnector<readonly [typeof gitHost, typeof staticSiteHost], GitHubToken>> = defineConnector({
  providers: [gitHost, staticSiteHost],
  system: github,
  requireAccountActivation: () => process.env["REQUIRE_ACCOUNT_ACTIVATION"] === "true",
});
