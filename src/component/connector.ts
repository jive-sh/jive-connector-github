import { Option } from "effect";
import { connectionOptionsOf, defineConnector } from "jive-abstract-connector";
import { gitHost } from "jive-resource-provider-git-host";
import { githubIdentity } from "../identity";
import { GITHUB } from "./github/http/impl";
import type { GitHubToken } from "./github/http/interface";
import { staticSiteHostProvider } from "./github/pages/provider";
import { legacyMethod } from "./github/signIn";
import { gitHubSystem } from "./github/system";

/** GitHub behind `defineConnector`'s check of the grant and the connection's reach, which every function here goes through. */
export const github = gitHubSystem(() => ({
  api: Option.getOrElse(Option.fromUndefinedOr(process.env["GITHUB_API_URL"]), () => GITHUB.api),
  web: Option.getOrElse(Option.fromUndefinedOr(process.env["GITHUB_WEB_URL"]), () => GITHUB.web),
}));

/** One GitHub sign-in for both providers: organizations and repositories (git-host), and GitHub Pages sites (static-site-host). */
export const connector: ReturnType<typeof defineConnector<readonly [typeof gitHost, typeof staticSiteHostProvider], GitHubToken>> = defineConnector({
  providers: [gitHost, staticSiteHostProvider],
  system: github,
  connectionOptions: connectionOptionsOf(githubIdentity.signIn),
  legacyMethod,
  requireAccountActivation: () => Option.contains(Option.fromUndefinedOr(process.env["REQUIRE_ACCOUNT_ACTIVATION"]), "true"),
});
