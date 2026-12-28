import { describe, expect, test } from "bun:test";
import { gitHost } from "jive-resource-provider-git-host";
import { staticSiteHost } from "jive-resource-provider-static-site-host";
import { githubIdentity } from "../src/client/index";
import { credentialFor, EVERY_RESOURCE_TYPE, LEGACY_RESOURCE_TYPES, resourceTypesCoveredBy } from "../src/component/github/credential";

const organization = { provider: "git-host", resourceType: "organization" };
const repository = { provider: "git-host", resourceType: "repository" };
const pullRequest = { provider: "git-host", resourceType: "pullRequest" };
const site = { provider: "static-site-host", resourceType: "site" };

test("a sign-in reaches only the owner of the organization's repositories, and asks for no passkey signature", () => {
  expect(githubIdentity).toMatchObject({ reach: "repositoryOwner", passkeySites: [] });
});

describe("credentialFor", () => {
  test.each([
    { name: "organizations", requested: [organization], scopes: ["read:org"] },
    { name: "repositories", requested: [repository], scopes: ["repo"] },
    { name: "pull requests", requested: [pullRequest], scopes: ["repo"] },
    { name: "sites", requested: [site], scopes: ["repo"] },
    { name: "repositories and sites", requested: [repository, site], scopes: ["repo"] },
    { name: "everything", requested: [site, organization, repository], scopes: ["repo", "read:org"] },
  ])("asks for the narrowest scopes covering $name, in one order", ({ requested, scopes }) => {
    const request = credentialFor({ requested });
    expect(request.status === "requested" ? request.scopes : request.reason).toEqual(scopes);
  });

  test("the warning says what each asked scope lets Jive do, and nothing a scope not asked for would", () => {
    const organizationsOnly = credentialFor({ requested: [organization] });
    const sitesOnly = credentialFor({ requested: [site] });
    if (organizationsOnly.status !== "requested" || sitesOnly.status !== "requested") throw new Error("refused");
    expect(organizationsOnly.warning).toContain("see which organizations and teams");
    expect(organizationsOnly.warning).not.toContain("change the code");
    expect(sitesOnly.warning).toContain("public or private");
    expect(sitesOnly.warning).not.toContain("see which organizations and teams");
    expect(sitesOnly.warning).toContain("can't delete a repository");
  });

  test.each([
    { name: "nothing", requested: [] },
    { name: "a type GitHub doesn't offer", requested: [{ provider: "git-host", resourceType: "pipeline" }] },
    { name: "a type under another provider's name", requested: [{ provider: "git-host", resourceType: "site" }] },
  ])("refuses a request for $name", ({ requested }) => {
    expect(credentialFor({ requested }).status).toBe("refused");
  });
});

describe("resourceTypesCoveredBy", () => {
  test.each([
    { name: "both scopes", scopes: ["repo", "read:org"], covered: [organization, repository, pullRequest, site] },
    { name: "repo alone", scopes: ["repo"], covered: [repository, pullRequest, site] },
    { name: "read:org alone", scopes: ["read:org"], covered: [organization] },
    { name: "no scope", scopes: [], covered: [] },
  ])("a credential with $name covers what each type needs", ({ scopes, covered }) => {
    expect(resourceTypesCoveredBy(scopes)).toEqual(covered);
  });

  test("the scopes every type needs cover every type", () => {
    const request = credentialFor({ requested: EVERY_RESOURCE_TYPE });
    if (request.status !== "requested") throw new Error(request.reason);
    expect(resourceTypesCoveredBy(request.scopes)).toEqual(EVERY_RESOURCE_TYPE);
  });
});

test("every resource type of both providers has its scopes, and nothing else does", () => {
  const declared = [gitHost, staticSiteHost].flatMap((provider) =>
    Object.keys(provider.resourceTypes).map((resourceType) => ({ provider: provider.kind, resourceType })),
  );
  expect([...EVERY_RESOURCE_TYPE].sort((a, b) => a.resourceType.localeCompare(b.resourceType))).toEqual(
    declared.sort((a, b) => a.resourceType.localeCompare(b.resourceType)),
  );
});

test("a sign-in from before resources could be checked serves the types offered then, never pull requests", () => {
  expect(LEGACY_RESOURCE_TYPES).toEqual([organization, repository, site]);
});
