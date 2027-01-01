import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Effect, Option, Result, Schema } from "effect";
import type { SystemError } from "jive-abstract-connector";
import { EVERY_RESOURCE_TYPE, resourceTypesCoveredBy } from "../src/component/github/credential";
import { mayReceiveToken } from "../src/component/github/http/impl";
import { scopesOf } from "../src/component/github/signIn";
import { gitHubSystem, NO_NARROWER_CREDENTIAL } from "../src/component/github/system";
import { CHECK_RUN, CODE, FakeGitHub, MERGE_COMMIT, PULL_REQUEST, REDIRECT, VERIFIER, type FakeCheckRun, type FakePullRequest } from "./fake-github";

let github: FakeGitHub;
let system: ReturnType<typeof gitHubSystem>;
const token = { accessToken: "good-token", maybeRefreshToken: Option.none() };
const reach = ["*"];
const BROUGHT = JSON.stringify({ code: CODE, codeVerifier: VERIFIER, redirectUri: REDIRECT });
const ORGANIZATIONS_ONLY = [{ provider: "git-host", resourceType: "organization" }];
const exchange = (blob: string, requested = EVERY_RESOURCE_TYPE) => system.exchange({ blob, requested, maybeMethod: Option.none() });
/** A sealed credential's text, read as organizations hold it. */
const storedIn = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ accessToken: Schema.String, refreshToken: Schema.String, scopes: Schema.Array(Schema.String) })),
);
const PROTECTING = {
  id: 1,
  target: "branch",
  enforcement: "active",
  maybeBypassActors: Option.some([]),
  conditions: { ref_name: { include: ["~DEFAULT_BRANCH"], exclude: [] } },
  rules: [{ type: "deletion" }, { type: "non_fast_forward" }],
};
const SIGNING = {
  ...PROTECTING,
  id: 2,
  conditions: { ref_name: { include: ["~ALL"], exclude: [] } },
  rules: [{ type: "required_signatures" }],
};

beforeEach(() => {
  github = new FakeGitHub();
  system = gitHubSystem(() => ({ api: github.address, web: github.address }));
});
afterEach(() => github.stop());

const ask = <A>(effect: Effect.Effect<A, SystemError>): Promise<A> => Effect.runPromise(effect);
const failure = async (effect: Effect.Effect<unknown, SystemError>): Promise<string> => {
  const result = await Effect.runPromise(Effect.result(effect));
  if (Result.isSuccess(result)) throw new Error("it succeeded");
  return result.failure._tag === "SignInExpired" ? result.failure._tag : result.failure.message;
};
const spec = { organization: "acme", name: "site", visibility: "public" as const, defaultBranch: "main" };

describe("the sign-in", () => {
  test("exchanges the one-time code, with its verifier, for an expiring credential and its account", async () => {
    const before = Date.now();
    const { credential, account } = await ask(exchange(BROUGHT));
    expect(account).toEqual({ id: "42", name: "Person" });
    expect(JSON.parse(credential.blob)).toEqual({ accessToken: "issued-token-1", refreshToken: "refresh-token-1", scopes: ["repo", "read:org"] });
    expect(credential.refreshable).toBe(true);
    expect(Option.getOrThrow(credential.maybeExpiresAt)).toBeGreaterThanOrEqual(before + 28_800_000);
    expect(Option.getOrThrow(credential.maybeExpiresAt)).toBeLessThanOrEqual(Date.now() + 28_800_000);
  });

  test("a token GitHub gives no end is kept as one that never expires and can't be renewed", async () => {
    github.expires = false;
    const { credential } = await ask(exchange(BROUGHT));
    expect(credential.maybeExpiresAt).toEqual(Option.none());
    expect(credential.refreshable).toBe(false);
  });

  test("a code with another sign-in's verifier is refused", async () => {
    expect(await failure(exchange(JSON.stringify({ code: CODE, codeVerifier: "w".repeat(43), redirectUri: REDIRECT })))).toContain("bad_verification_code");
  });

  test.each([
    { name: "more scopes than asked", scope: "repo,read:org,delete_repo" },
    { name: "fewer scopes than asked", scope: "repo" },
    { name: "as many scopes, but others", scope: "repo,gist" },
    { name: "no scope", scope: "" },
  ])("a token with $name is ended and never kept", async ({ scope }) => {
    github.grantedScope = scope;
    expect(await failure(exchange(BROUGHT))).toContain("were asked for");
    expect(github.ended).toEqual(["issued-token-1"]);
  });

  test("GitHub naming offline_access among the scopes changes nothing", async () => {
    github.grantedScope = "offline_access,read:org,repo";
    expect((await ask(exchange(BROUGHT))).account.name).toBe("Person");
  });

  test("a token whose account can't be read is ended", async () => {
    github.userBroken = true;
    await failure(exchange(BROUGHT));
    expect(github.ended).toEqual(["issued-token-1"]);
  });

  test("a blob that isn't a sign-in is refused before anything is sent", async () => {
    for (const blob of ["", "gho_token", JSON.stringify({ accessToken: "x" })]) await failure(exchange(blob));
    expect(github.seen).toEqual([]);
  });

  test("renews with the refresh token, and the one before it works no more", async () => {
    const { credential } = await ask(exchange(BROUGHT));
    const renewed = await ask(system.refresh({ blob: credential.blob }));
    expect(JSON.parse(renewed.blob)).toEqual({ accessToken: "issued-token-2", refreshToken: "refresh-token-2", scopes: ["repo", "read:org"] });
    expect(await failure(system.refresh({ blob: credential.blob }))).toBe("SignInExpired");
  });

  test("a sign-in that asked for fewer scopes keeps a token with exactly those, and records them", async () => {
    github.grantedScope = "read:org";
    const { credential, covers } = await ask(exchange(BROUGHT, ORGANIZATIONS_ONLY));
    expect(storedIn(credential.blob).scopes).toEqual(["read:org"]);
    expect(covers).toEqual(ORGANIZATIONS_ONLY);
  });

  test("a sign-in that asked for fewer scopes ends a token GitHub gave more", async () => {
    expect(await failure(exchange(BROUGHT, ORGANIZATIONS_ONLY))).toContain("were asked for");
    expect(github.ended).toEqual(["issued-token-1"]);
  });

  test("a renewed token keeps the narrower scopes the credential recorded", async () => {
    github.grantedScope = "read:org";
    const { credential } = await ask(exchange(BROUGHT, ORGANIZATIONS_ONLY));
    expect(storedIn((await ask(system.refresh({ blob: credential.blob }))).blob).scopes).toEqual(["read:org"]);
  });

  test.each([
    { name: "broader scopes", scope: "repo,read:org" },
    { name: "missing scopes", scope: "" },
  ])("ends a renewed token with $name", async ({ scope }) => {
    github.grantedScope = "read:org";
    const { credential } = await ask(exchange(BROUGHT, ORGANIZATIONS_ONLY));
    github.grantedScope = scope;
    expect(await failure(system.refresh({ blob: credential.blob }))).toContain("were asked for");
    expect(github.ended).toEqual(["issued-token-2"]);
  });

  test("a credential sealed before credentials recorded scopes is read as the old connectors' repo and read:org", async () => {
    const { credential } = await ask(exchange(BROUGHT));
    const { accessToken, refreshToken } = storedIn(credential.blob);
    const older = JSON.stringify({ accessToken, refreshToken });
    expect(resourceTypesCoveredBy(scopesOf(older))).toEqual(EVERY_RESOURCE_TYPE);
    expect(storedIn((await ask(system.refresh({ blob: older }))).blob).scopes).toEqual(["repo", "read:org"]);
  });

  test("a device sign-in asks GitHub for the scopes it is given", async () => {
    await ask(system.startDevice({ scopes: ["read:org"] }));
    expect(github.seen.map(({ body }) => Object.fromEntries(new URLSearchParams(body)))).toEqual([
      expect.objectContaining({ scope: "read:org offline_access" }),
    ]);
  });

  test("ends this one token, never the app's whole grant, and one already ended is fine", async () => {
    await ask(system.end({ token }));
    await ask(system.end({ token }));
    expect(github.ended).toEqual(["good-token"]);
    expect(github.requests("DELETE").every((path) => path === "/applications/178c6fc778ccc68e1d6a/token")).toBe(true);
  });

  test("a job gets no credential, a site's publish included, and GitHub isn't asked", async () => {
    github.add({ owner: "acme", name: "site" });
    expect(
      await ask(
        system.issue({
          token,
          reach,
          grant: { resourceType: "site", instance: "acme/site", permission: "publish" },
        }),
      ),
    ).toEqual({ status: "refused", reason: NO_NARROWER_CREDENTIAL });
    expect(github.seen).toEqual([]);
  });

  test("no failure's message carries a code, verifier, token or secret", async () => {
    const messages = [
      await failure(exchange(JSON.stringify({ code: "bad-code", codeVerifier: VERIFIER, redirectUri: REDIRECT }))),
      await failure(system.refresh({ blob: JSON.stringify({ accessToken: "a-token", refreshToken: "a-refresh" }) })),
      await failure(system.resources.repository.get({ token: { accessToken: "a-token", maybeRefreshToken: Option.none() }, reach, id: "acme/site" })),
    ];
    github.stop();
    messages.push(await failure(system.resources.repository.get({ token, reach, id: "acme/site" })));
    for (const message of messages)
      for (const secret of ["bad-code", VERIFIER, "a-token", "a-refresh", "good-token", "34ddeff2"]) expect(message).not.toContain(secret);
  });

  test("a token is sent over HTTPS only, or to this machine", async () => {
    expect(["https://api.github.com", "http://127.0.0.1:3000"].map(mayReceiveToken)).toEqual([true, true]);
    expect(["http://api.github.com", "http://127.0.0.1.example.com", "ftp://x", "nonsense"].map(mayReceiveToken)).toEqual([false, false, false, false]);
    const plain = gitHubSystem(() => ({ api: github.address.replace("127.0.0.1", "localhost"), web: github.address }));
    expect(await failure(plain.resources.repository.get({ token, reach, id: "acme/site" }))).toContain("isn't HTTPS");
    expect(github.seen).toEqual([]);
  });
});

describe("repositories.create", () => {
  test("creates one with force pushes to its default branch and its deletion refused to everyone", async () => {
    const answer = await ask(system.resources.repository.create({ token, reach, spec }));
    expect(answer).toEqual({
      status: "ready",
      resource: {
        id: "acme/site",
        immutableId: "1000",
        ownerImmutableId: "84",
        organization: "acme",
        name: "site",
        visibility: "public",
        defaultBranch: "main",
        protected: true,
        requireSignedCommits: true,
        url: "https://github.com/acme/site",
      },
    });
    expect(github.bodies("POST")).toContainEqual({
      name: "protect default branch",
      target: "branch",
      enforcement: "active",
      bypass_actors: [],
      conditions: { ref_name: { include: ["~DEFAULT_BRANCH"], exclude: [] } },
      rules: [{ type: "deletion" }, { type: "non_fast_forward" }],
    });
    expect(github.bodies("POST")).toContainEqual({
      name: "require signed commits",
      target: "branch",
      enforcement: "active",
      bypass_actors: [],
      conditions: { ref_name: { include: ["~ALL"], exclude: [] } },
      rules: [{ type: "required_signatures" }],
    });
    expect(github.requests("GET")).not.toContain("/repos/acme/site/commits");
  });

  test("opting out of signing still protects the default branch", async () => {
    const answer = await ask(system.resources.repository.create({ token, reach, spec: { ...spec, requireSignedCommits: false } }));
    expect(answer).toMatchObject({ status: "ready", resource: { protected: true, requireSignedCommits: false } });
    expect(github.requests("POST")).toEqual(["/orgs/acme/repos", "/repos/acme/site/rulesets"]);
  });

  test("opting out leaves existing signing rules in force", async () => {
    github.add({ owner: "acme", name: "site" }).rulesets = [PROTECTING, SIGNING];
    const answer = await ask(system.resources.repository.create({ token, reach, spec: { ...spec, requireSignedCommits: false } }));
    expect(answer).toMatchObject({ status: "ready", resource: { protected: true, requireSignedCommits: true } });
    expect(github.requests("POST")).toEqual([]);
  });

  test("names the default branch as the spec does", async () => {
    github.organizationDefaultBranch = "trunk";
    const answer = await ask(system.resources.repository.create({ token, reach, spec }));
    expect(answer.status === "ready" ? answer.resource.defaultBranch : answer).toBe("main");
    expect(github.repositories.map(({ default_branch }) => default_branch)).toEqual(["main"]);
  });

  test("a private repository on a plan that protects one is protected", async () => {
    const answer = await ask(system.resources.repository.create({ token, reach, spec: { ...spec, visibility: "private" } }));
    expect(answer.status === "ready" ? answer.resource.protected : answer).toBe(true);
  });

  test.each([
    { name: "the free plan", organization: "freebies" },
    { name: "a plan GitHub doesn't show", organization: "quiet" },
  ])("a private repository on $name is refused before anything is created", async ({ organization }) => {
    const answer = await ask(system.resources.repository.create({ token, reach, spec: { ...spec, organization, visibility: "private" } }));
    expect(answer.status).toBe("refused");
    expect(github.requests("POST")).toEqual([]);
    expect(github.repositories).toEqual([]);
  });

  test("answers one that exists, adding nothing to one already protected", async () => {
    github.add({ owner: "acme", name: "site" }).rulesets = [PROTECTING, SIGNING];
    expect((await ask(system.resources.repository.create({ token, reach, spec }))).status).toBe("ready");
    expect(github.requests("POST")).toEqual([]);
  });

  test("finishes the protection a call that stopped halfway left undone", async () => {
    github.add({ owner: "acme", name: "site" });
    const answer = await ask(system.resources.repository.create({ token, reach, spec }));
    expect(answer).toMatchObject({ status: "ready", resource: { protected: true, requireSignedCommits: true } });
  });

  test("reports a signing refusal after default branch protection succeeded and retries only signing", async () => {
    github.add({ owner: "acme", name: "site" }).rulesets = [PROTECTING];
    github.maybeRulesetRefusal = Option.some({ status: 403, message: "Requires admin access" });
    const create = () => ask(system.resources.repository.create({ token, reach, spec }));
    expect(await create()).toMatchObject({ status: "refused", reason: expect.stringContaining("Requires admin access") });
    github.maybeRulesetRefusal = Option.none();
    expect(await create()).toMatchObject({ status: "ready", resource: { protected: true, requireSignedCommits: true } });
    const signing = expect.objectContaining({ name: "require signed commits" });
    expect(github.bodies("POST")).toEqual([signing, signing]);
  });

  test.each([
    { name: "another visibility", existing: { visibility: "private" } },
    { name: "another default branch", existing: { default_branch: "trunk" } },
  ])("refuses one that exists with $name, changing nothing", async ({ existing }) => {
    Object.assign(github.add({ owner: "acme", name: "site" }), existing);
    expect((await ask(system.resources.repository.create({ token, reach, spec }))).status).toBe("refused");
    expect([...github.requests("POST"), ...github.requests("PATCH")]).toEqual([]);
  });

  test("answers refused with GitHub's reason when GitHub won't protect it", async () => {
    github.maybeRulesetRefusal = Option.some({ status: 403, message: "Upgrade to GitHub Pro or make this repository public to enable this feature." });
    const answer = await ask(system.resources.repository.create({ token, reach, spec }));
    expect(answer.status === "refused" ? answer.reason : answer).toContain("Upgrade to GitHub Pro");
  });

  test("never says ready for a branch GitHub accepted rules for but doesn't protect", async () => {
    github.rulesetIgnored = true;
    expect((await ask(system.resources.repository.create({ token, reach, spec }))).status).toBe("refused");
  });

  test("one another call created meanwhile is in progress", async () => {
    github.createRace = true;
    expect((await ask(system.resources.repository.create({ token, reach, spec }))).status).toBe("inProgress");
  });

  test("refuses an organization the account can't see, and names GitHub doesn't give", async () => {
    for (const bad of [{ organization: "nobody" }, { organization: "../orgs" }, { name: ".." }, { name: "a/b" }, { defaultBranch: "../x" }]) {
      expect((await ask(system.resources.repository.create({ token, reach, spec: { ...spec, ...bad } }))).status).toBe("refused");
    }
    expect(github.requests("POST")).toEqual([]);
  });
});

describe("whether a repository is protected", () => {
  const isProtected = async () => {
    const answer = await ask(system.resources.repository.get({ token, reach, id: "acme/site" }));
    return answer.status === "found" ? answer.resource.protected : answer;
  };
  const on = { enabled: true };
  const off = { enabled: false };

  test.each([
    { name: "a ruleset nobody may bypass", existing: { rulesets: [PROTECTING] }, expected: true },
    {
      name: "a ruleset somebody may bypass",
      existing: { rulesets: [{ ...PROTECTING, maybeBypassActors: Option.some([{ actor_type: "OrganizationAdmin" }]) }] },
      expected: false,
    },
    { name: "a ruleset whose bypass list GitHub hides", existing: { rulesets: [{ ...PROTECTING, maybeBypassActors: Option.none() }] }, expected: false },
    { name: "a disabled ruleset", existing: { rulesets: [{ ...PROTECTING, enforcement: "disabled" }] }, expected: false },
    { name: "a ruleset against deletion only", existing: { rulesets: [{ ...PROTECTING, rules: [{ type: "deletion" }] }] }, expected: false },
    { name: "a ruleset against force pushes only", existing: { rulesets: [{ ...PROTECTING, rules: [{ type: "non_fast_forward" }] }] }, expected: false },
    {
      name: "branch protection, administrators included",
      existing: { maybeClassic: Option.some({ enforce_admins: on, allow_force_pushes: off, allow_deletions: off }) },
      expected: true,
    },
    {
      name: "branch protection without administrators",
      existing: { maybeClassic: Option.some({ enforce_admins: off, allow_force_pushes: off, allow_deletions: off }) },
      expected: false,
    },
    {
      name: "branch protection allowing force pushes",
      existing: { maybeClassic: Option.some({ enforce_admins: on, allow_force_pushes: on, allow_deletions: off }) },
      expected: false,
    },
    {
      name: "branch protection allowing deletion",
      existing: { maybeClassic: Option.some({ enforce_admins: on, allow_force_pushes: off, allow_deletions: on }) },
      expected: false,
    },
    { name: "nothing", existing: {}, expected: false },
  ])("$name: $expected", async ({ existing, expected }) => {
    Object.assign(github.add({ owner: "acme", name: "site" }), existing);
    expect(await isProtected()).toBe(expected);
  });

  test("a ruleset that isn't enforced protects nothing, even if GitHub lists its rules", async () => {
    github.listsInactiveRules = true;
    github.add({ owner: "acme", name: "site" }).rulesets = [{ ...PROTECTING, enforcement: "evaluate" }];
    expect(await isProtected()).toBe(false);
  });

  test("a private repository on the free plan isn't, whatever it has", async () => {
    Object.assign(github.add({ owner: "freebies", name: "site" }), { visibility: "private", rulesets: [PROTECTING, SIGNING] });
    const answer = await ask(system.resources.repository.get({ token, reach, id: "freebies/site" }));
    expect(answer).toMatchObject({ status: "found", resource: { protected: false, requireSignedCommits: false } });
  });
});

describe("signed commits on every branch", () => {
  const named = { token, reach, id: "acme/site" };
  const update = () => ask(system.resources.repository.update({ ...named, changes: { requireSignedCommits: true } }));
  const defaultBranchSigning = { ...SIGNING, conditions: PROTECTING.conditions };
  const allBranchProtection = { ...PROTECTING, conditions: SIGNING.conditions };

  test.each([
    { name: "an active rule on all branches", rulesets: [SIGNING], expected: true },
    { name: "no rules", rulesets: [], expected: false },
    { name: "only the default branch", rulesets: [defaultBranchSigning], expected: false },
    { name: "a tag ruleset", rulesets: [{ ...SIGNING, target: "tag" }], expected: false },
    { name: "an exclusion", rulesets: [{ ...SIGNING, conditions: { ref_name: { include: ["~ALL"], exclude: ["refs/heads/dev"] } } }], expected: false },
    { name: "an evaluation", rulesets: [{ ...SIGNING, enforcement: "evaluate" }], expected: false },
    { name: "a hidden bypass list", rulesets: [{ ...SIGNING, maybeBypassActors: Option.none() }], expected: false },
    { name: "an admin bypass", rulesets: [{ ...SIGNING, maybeBypassActors: Option.some([{ actor_type: "OrganizationAdmin" }]) }], expected: false },
    { name: "a different rule on all branches", rulesets: [allBranchProtection, defaultBranchSigning], expected: false },
  ])("get and list report $expected for $name", async ({ rulesets, expected }) => {
    github.listsInactiveRules = true;
    github.add({ owner: "acme", name: "site" }).rulesets = rulesets;
    const found = await ask(system.resources.repository.get(named));
    expect(found).toMatchObject({ status: "found", resource: { requireSignedCommits: expected } });
    const listed = await ask(system.resources.repository.list({ token, reach, parent: { organization: "acme" } }));
    expect(listed).toEqual([expect.objectContaining({ requireSignedCommits: expected })]);
  });

  test("a missing branch rules endpoint reports no signing requirement", async () => {
    github.add({ owner: "acme", name: "site" });
    github.maybeRepositoryRefusal = Option.some({ status: 404, message: "Not Found" });
    expect(await ask(system.resources.repository.get(named))).toMatchObject({ status: "found", resource: { requireSignedCommits: false } });
  });

  test("reads one shared ruleset once for both protections", async () => {
    github.add({ owner: "acme", name: "site" }).rulesets = [{ ...SIGNING, rules: [...PROTECTING.rules, ...SIGNING.rules] }];
    const found = await ask(system.resources.repository.get(named));
    expect(found).toMatchObject({ status: "found", resource: { protected: true, requireSignedCommits: true } });
    expect(github.requests("GET")).toEqual(["/repos/acme/site", "/repos/acme/site/rules/branches/main", "/repos/acme/site/rulesets/2"]);
  });

  const verified = { commit: { verification: { verified: true, reason: "valid" } } };
  const unsigned = { commit: { verification: { verified: false, reason: "unsigned" } } };
  const unknownKey = { commit: { verification: { verified: false, reason: "unknown_key" } } };

  test.each([
    { name: "an unknown signing key at HEAD", commits: [unknownKey], reason: "unknown_key" },
    { name: "an unsigned HEAD", commits: [unsigned], reason: "unsigned" },
    { name: "no verification at HEAD", commits: [{ commit: {} }], reason: "unverified" },
    { name: "no reason for an unverified HEAD", commits: [{ commit: { verification: { verified: false } } }], reason: "unverified" },
    { name: "an unknown key behind a verified merge", commits: [verified, verified, verified, verified, unknownKey], reason: "unknown_key" },
  ])("update refuses signing with $name before creating a ruleset", async ({ commits, reason }) => {
    const repository = github.add({ owner: "acme", name: "site" });
    repository.default_branch = "trunk";
    repository.recentCommits = commits;
    const advice = "Register the signing key on GitHub before enabling signed-commit enforcement.";
    expect(await update()).toEqual({
      status: "refused",
      reason: `Recent commits on acme/site (trunk) aren't verified by GitHub (${reason}). ${advice}`,
    });
    const reads = github.seen.filter(({ method, path }) => method === "GET" && path === "/repos/acme/site/commits");
    expect(reads.map(({ query }) => query)).toEqual(["?sha=trunk&per_page=5"]);
    expect(github.requests("POST")).toEqual([]);
    expect(repository.rulesets).toHaveLength(0);
  });

  test.each([
    { name: "verified commits", commits: [verified, verified] },
    { name: "an unsigned commit before a verified HEAD", commits: [verified, unsigned] },
    { name: "an unknown key outside the last five commits", commits: [verified, verified, verified, verified, verified, unknownKey] },
    { name: "an empty commit list", commits: [] },
  ])("update enables signing with $name", async ({ commits }) => {
    github.add({ owner: "acme", name: "site" }).recentCommits = commits;
    expect(await update()).toMatchObject({ status: "ready", resource: { requireSignedCommits: true } });
    expect(github.requests("POST")).toEqual(["/repos/acme/site/rulesets"]);
  });

  test("update enables signing when GitHub reports an empty repository", async () => {
    github.add({ owner: "acme", name: "site" }).maybeCommitsRefusal = Option.some({ status: 409, message: "Git Repository is empty." });
    expect(await update()).toMatchObject({ status: "ready", resource: { requireSignedCommits: true } });
    expect(github.requests("POST")).toEqual(["/repos/acme/site/rulesets"]);
  });

  test.each([403, 404, 422])("update refuses signing when listing commits returns HTTP %i", async (status) => {
    github.add({ owner: "acme", name: "site" }).maybeCommitsRefusal = Option.some({ status, message: "Cannot read commits" });
    expect(await update()).toEqual({ status: "refused", reason: "GitHub refused to list recent commits on acme/site (main): Cannot read commits" });
    expect(github.requests("POST")).toEqual([]);
  });

  test("update fails without writing when GitHub returns malformed verification data", async () => {
    github.add({ owner: "acme", name: "site" }).recentCommits = [{ commit: { verification: { verified: "true" } } }];
    const result = await failure(system.resources.repository.update({ ...named, changes: { requireSignedCommits: true } }));
    expect(result).toContain("GitHub's answer isn't in the shape its API documents");
    expect(github.requests("POST")).toEqual([]);
  });

  test("update adds one all-branch ruleset even when a default-branch signing rule already exists", async () => {
    github.add({ owner: "acme", name: "site" }).rulesets = [defaultBranchSigning];
    const ready = { status: "ready", resource: { protected: false, requireSignedCommits: true } };
    expect(await update()).toMatchObject(ready);
    expect(await update()).toMatchObject(ready);
    expect(github.requests("POST")).toEqual(["/repos/acme/site/rulesets"]);
  });

  test("update finds a signing rule on a later page instead of duplicating it", async () => {
    const rules = Array.from({ length: 100 }, () => ({ type: "pull_request" }));
    github.add({ owner: "acme", name: "site" }).rulesets = [{ ...PROTECTING, rules }, SIGNING];
    expect(await update()).toMatchObject({ status: "ready", resource: { requireSignedCommits: true } });
    expect(github.requests("GET")).not.toContain("/repos/acme/site/commits");
    expect(github.requests("POST")).toEqual([]);
  });

  test.each([403, 404, 422])("update reports GitHub's HTTP %i refusal before renaming", async (status) => {
    github.add({ owner: "acme", name: "site" });
    github.maybeRulesetRefusal = Option.some({ status, message: "Cannot add ruleset" });
    const answer = await ask(system.resources.repository.update({ ...named, changes: { requireSignedCommits: true, name: "new" } }));
    expect(answer).toEqual({ status: "refused", reason: "GitHub refused to require signed commits on acme/site: Cannot add ruleset" });
    expect(github.requests("PATCH")).toEqual([]);
  });

  test("update reports a plan refusal", async () => {
    github.add({ owner: "acme", name: "site" }).visibility = "private";
    github.plans.set("acme", Option.some("free"));
    expect(await update()).toMatchObject({ status: "refused", reason: expect.stringContaining("Upgrade to GitHub Pro") });
  });

  test("update refuses when GitHub accepts the ruleset without enforcing it", async () => {
    github.add({ owner: "acme", name: "site" });
    github.rulesetIgnored = true;
    expect(await update()).toMatchObject({ status: "refused", reason: expect.stringContaining("signed commits aren't required") });
  });
});

describe("repositories.get, list, update and remove", () => {
  test("a renamed repository's old name is missing, and no redirect is followed with the token", async () => {
    github.add({ owner: "acme", name: "new" });
    github.renamed.set("acme/site", "acme/new");
    expect(await ask(system.resources.repository.get({ token, reach, id: "acme/site" }))).toEqual({ status: "missing" });
    expect(github.requests("GET")).toEqual(["/repos/acme/site"]);
  });

  test("a name GitHub answers with another repository is missing, and that one isn't changed", async () => {
    github.answeredAs.set("acme/site", github.add({ owner: "acme", name: "other" }));
    expect(await ask(system.resources.repository.get({ token, reach, id: "acme/site" }))).toEqual({ status: "missing" });
    expect(await ask(system.resources.repository.update({ token, reach, id: "acme/site", changes: { name: "x" } }))).toEqual({ status: "missing" });
    expect(github.requests("PATCH")).toEqual([]);
  });

  test("an id that isn't owner/name is missing, and GitHub isn't asked", async () => {
    for (const id of ["acme", "acme/site/x", "acme/..", "../site", "acme/%2e%2e", "", "/", "acme/"]) {
      expect(await ask(system.resources.repository.get({ token, reach, id }))).toEqual({ status: "missing" });
    }
    expect(github.seen).toEqual([]);
  });

  test("lists every page", async () => {
    for (let index = 0; index < 101; index += 1) github.add({ owner: "acme", name: `r${index}` });
    expect((await ask(system.resources.repository.list({ token, reach, parent: { organization: "acme" } }))).length).toBe(101);
    expect(github.requests("GET")).not.toContain("/user");
  });

  test("lists the authenticated personal account's public and private repositories when /orgs returns 404", async () => {
    github.userLogin = "Ozyman42";
    github.userId = 4242;
    github.add({ owner: "acme", name: "org-repo" });
    Object.assign(github.add({ owner: "Ozyman42", name: "public-repo" }), { ownerId: 4242, visibility: "public" });
    Object.assign(github.add({ owner: "Ozyman42", name: "private-infra" }), { ownerId: 4242, visibility: "private" });

    const listed = await ask(system.resources.repository.list({ token, reach, parent: { organization: "ozyman42" } }));
    expect(listed).toEqual([
      expect.objectContaining({
        id: "ozyman42/public-repo",
        ownerImmutableId: "4242",
        organization: "Ozyman42",
        name: "public-repo",
        visibility: "public",
        protected: false,
      }),
      expect.objectContaining({
        id: "ozyman42/private-infra",
        ownerImmutableId: "4242",
        organization: "Ozyman42",
        name: "private-infra",
        visibility: "private",
        protected: false,
      }),
    ]);
    const listings = github.seen.filter(({ path }) => !path.startsWith("/repos/")).map(({ method, path, query }) => `${method} ${path}${query}`);
    expect(listings).toEqual(["GET /orgs/ozyman42/repos?per_page=100&page=1", "GET /user", "GET /user/repos?affiliation=owner&per_page=100&page=1"]);
  });

  test("paginates the authenticated personal account's repositories across pages", async () => {
    github.userLogin = "ozyman42";
    for (let index = 0; index < 101; index += 1) {
      Object.assign(github.add({ owner: "ozyman42", name: `p${index}` }), { ownerId: 42, visibility: index % 2 === 0 ? "private" : "public" });
    }
    const listed = await ask(system.resources.repository.list({ token, reach, parent: { organization: "ozyman42" } }));
    expect(listed).toHaveLength(101);
  });

  test("lists another personal account's public repositories via /users/{owner}/repos", async () => {
    github.users.add("other-person");
    Object.assign(github.add({ owner: "other-person", name: "public-site" }), { ownerId: 99, visibility: "public" });
    Object.assign(github.add({ owner: "other-person", name: "secret-repo" }), { ownerId: 99, visibility: "private" });

    const listed = await ask(system.resources.repository.list({ token, reach, parent: { organization: "other-person" } }));
    expect(listed.map(({ id }) => id)).toEqual(["other-person/public-site"]);
    const listings = github.seen.filter(({ path }) => !path.startsWith("/repos/")).map(({ method, path, query }) => `${method} ${path}${query}`);
    expect(listings).toEqual(["GET /orgs/other-person/repos?per_page=100&page=1", "GET /user", "GET /users/other-person/repos?type=owner&per_page=100&page=1"]);
  });

  test("fails with HTTP 404 when neither an organization nor a user account exists", async () => {
    expect(await failure(system.resources.repository.list({ token, reach, parent: { organization: "nobody" } }))).toContain(
      "listing nobody's repositories: Not Found (HTTP 404)",
    );
  });

  test("does not fall back to /user when /orgs/{owner}/repos fails with a non-404 error", async () => {
    github.maybeOrgReposRefusal = Option.some({ status: 403, message: "API rate limit exceeded" });
    expect(await failure(system.resources.repository.list({ token, reach, parent: { organization: "acme" } }))).toContain("rate limit");
    expect(github.requests("GET")).toEqual(["/orgs/acme/repos"]);
  });

  test("fails rather than dropping private repositories if /user fails after a 404 on /orgs", async () => {
    github.userLogin = "ozyman42";
    github.userBroken = true;
    expect(await failure(system.resources.repository.list({ token, reach, parent: { organization: "ozyman42" } }))).toContain("Server Error");
    expect(github.requests("GET")).toEqual(["/orgs/ozyman42/repos", "/user"]);
  });

  test("a refusal that isn't the plan's is a failure, never read as unprotected", async () => {
    github.add({ owner: "acme", name: "site" });
    github.maybeRepositoryRefusal = Option.some({ status: 403, message: "API rate limit exceeded" });
    expect(await failure(system.resources.repository.get({ token, reach, id: "acme/site" }))).toContain("rate limit");
  });

  test("renames, and answers the new id", async () => {
    github.add({ owner: "acme", name: "site" });
    const answer = await ask(system.resources.repository.update({ token, reach, id: "acme/site", changes: { name: "Pages" } }));
    expect(answer.status === "ready" ? answer.resource.id : answer).toBe("acme/pages");
  });

  test("protects when asked", async () => {
    github.add({ owner: "acme", name: "site" });
    const answer = await ask(system.resources.repository.update({ token, reach, id: "acme/site", changes: { protected: true } }));
    expect(answer).toMatchObject({ status: "ready", resource: { protected: true, requireSignedCommits: false } });
  });

  test("refuses to make private what the free plan would stop protecting, changing nothing", async () => {
    github.add({ owner: "freebies", name: "site" }).rulesets = [PROTECTING];
    expect((await ask(system.resources.repository.update({ token, reach, id: "freebies/site", changes: { visibility: "private" } }))).status).toBe(
      "refused",
    );
    expect(github.requests("PATCH")).toEqual([]);
  });

  test("deleting is a person's, and nothing is sent that deletes", async () => {
    github.add({ owner: "acme", name: "site" });
    expect(await ask(system.resources.repository.remove({ token, reach, id: "acme/site" }))).toMatchObject({
      status: "personNeeded",
      url: "https://github.com/acme/site/settings",
    });
    expect(github.requests("DELETE")).toEqual([]);
    expect(await ask(system.resources.repository.remove({ token, reach, id: "acme/gone" }))).toEqual({ status: "missing" });
  });
});

describe("repositories.archiveLink", () => {
  const link = (ref: string, id = "acme/site") => ask(system.resources.repository.archiveLink({ token, reach, id, ref }));

  test("answers the address GitHub redirects to, without requesting it, good for five minutes", async () => {
    github.add({ owner: "acme", name: "site" });
    const before = Date.now();
    const answer = await link("refs/heads/main");
    if (answer.status !== "issued") throw new Error(JSON.stringify(answer));
    expect(answer.url).toBe("https://codeload.github.com/acme/site/legacy.tar.gz/refs/heads/main?token=ARCHIVE");
    const expiresAt = Option.getOrThrow(Option.fromNullOr(answer.expiresAt));
    expect(expiresAt).toBeGreaterThanOrEqual(before + 300_000);
    expect(expiresAt).toBeLessThanOrEqual(Date.now() + 300_000);
    expect(github.seen.length).toBe(1);
    expect(answer.url).not.toContain("good-token");
  });

  test("a public repository's link has no end", async () => {
    github.add({ owner: "acme", name: "site" });
    github.archiveLocation = (owner, name, ref) => `https://codeload.github.com/${owner}/${name}/legacy.tar.gz/${ref}`;
    expect(JSON.stringify(await link("main"))).toBe('{"status":"issued","url":"https://codeload.github.com/acme/site/legacy.tar.gz/main","expiresAt":null}');
  });

  test.each([
    { name: "another repository's path", ref: "../../other/tarball/main" },
    { name: "an escaped path", ref: "..%2F..%2Fother%2Ftarball%2Fmain" },
    { name: "a double dot", ref: "main..other" },
    { name: "an empty part", ref: "refs//main" },
    { name: "a hidden part", ref: "refs/.x" },
    { name: "a query", ref: "main?x=1" },
    { name: "nothing", ref: "" },
    { name: "a pull request", ref: "refs/pull/1/head" },
    { name: "a pull request, short", ref: "pull/1/head" },
    { name: "a short commit hash", ref: "deadbee" },
  ])("refuses a ref that is $name, and GitHub isn't asked", async ({ ref }) => {
    github.add({ owner: "acme", name: "site" });
    expect(await failure(system.resources.repository.archiveLink({ token, reach, id: "acme/site", ref }))).toContain(
      "branch, tag or whole commit hash",
    );
    expect(github.seen).toEqual([]);
  });

  test("takes a branch, a tag and a whole commit hash", async () => {
    github.add({ owner: "acme", name: "site" });
    for (const ref of ["main", "feature/x", "v1.2.3", "refs/tags/v1", "a".repeat(40)]) expect((await link(ref)).status).toBe("issued");
  });

  test.each([
    { name: "another repository (GitHub answers a path in a ref so)", location: "https://codeload.github.com/acme/other/legacy.tar.gz/main?token=x" },
    { name: "the address GitHub gave for ..%2F..%2F on 2026-11-30", location: "https://codeload.github.com/acme/other/tarball/main" },
    { name: "a repository whose name starts the same", location: "https://codeload.github.com/acme/site-two/legacy.tar.gz/main" },
    { name: "a path leaving the repository", location: "https://codeload.github.com/acme/site/legacy.tar.gz/../../other/legacy.tar.gz/main" },
    { name: "another host", location: "https://example.com/acme/site/legacy.tar.gz/main" },
    { name: "no TLS", location: "http://codeload.github.com/acme/site/legacy.tar.gz/main" },
  ])("answers missing when GitHub's redirect is to $name", async ({ location }) => {
    github.add({ owner: "acme", name: "site" });
    github.archiveLocation = () => location;
    expect(await link("main")).toEqual({ status: "missing" });
  });

  test("a repository that isn't there, or a renamed one's old name, is missing", async () => {
    expect(await link("main")).toEqual({ status: "missing" });
    github.renamed.set("acme/site", "acme/new");
    expect(await link("main")).toEqual({ status: "missing" });
  });
});

describe("repositories.checkRuns", () => {
  const commit = "c".repeat(40);
  const pin = { repositoryImmutableId: "1000", ownerImmutableId: "84" };
  /** The check runs of a ref by the repository's name. */
  const runsOf = (ref = commit) => system.resources.repository.checkRuns({ token, id: "acme/site", ref, reach });
  /** The check runs of the commit in the repository `by` numbers. */
  const pinnedRuns = (by: typeof pin) => system.resources.repository.checkRuns({ token, id: "acme/site", ref: commit, reach, pin: by });
  const runs = (count: number): Array<FakeCheckRun> => Array.from({ length: count }, (_, index) => ({ ...CHECK_RUN, id: 5000 - index, name: `job ${index}` }));
  const queued = (name: string): FakeCheckRun => ({ ...CHECK_RUN, id: 9001, name, status: "queued", maybeConclusion: Option.none() });
  const listings = () => github.seen.map(({ method, path, query }) => `${method} ${path}${query}`);

  test("answers every run of a ref, read a page of 100 at a time at the repository's owner and name", async () => {
    github.add({ owner: "acme", name: "site" });
    github.checkRuns.set(`acme/site@${commit}`, [
      {
        ...CHECK_RUN,
        id: 9000,
        name: "Deploy to latest",
        maybeConclusion: Option.some("failure"),
        maybeTitle: Option.some("2 tests failed"),
        maybeSummary: Option.some("build.ts:12"),
      },
      ...runs(204),
    ]);
    const answer = await ask(runsOf());
    if (answer.status !== "found") throw new Error(JSON.stringify(answer));
    expect(answer.runs).toHaveLength(205);
    expect(answer.runs.slice(0, 1)).toEqual([
      { name: "Deploy to latest", status: "completed", conclusion: "failure", title: "2 tests failed", summary: "build.ts:12" },
    ]);
    expect(JSON.stringify(answer.runs.slice(-1))).toBe('[{"name":"job 203","status":"completed","conclusion":"success","title":null,"summary":null}]');
    expect(listings()).toEqual([1, 2, 3].map((page) => `GET /repos/acme/site/commits/${commit}/check-runs?per_page=100&page=${page}`));
  });

  test("a commit with no runs yet is found with none", async () => {
    github.add({ owner: "acme", name: "site" });
    github.checkRuns.set(`acme/site@${commit}`, []);
    expect(await ask(runsOf())).toEqual({ status: "found", runs: [] });
  });

  test("a ref GitHub has no commit for, a repository that isn't there and a renamed one's old name are missing", async () => {
    github.add({ owner: "acme", name: "site" });
    expect(await ask(runsOf())).toEqual({ status: "missing" });
    github.repositories = [];
    expect(await ask(runsOf())).toEqual({ status: "missing" });
    github.add({ owner: "acme", name: "new" });
    github.checkRuns.set(`acme/new@${commit}`, runs(1));
    github.renamed.set("acme/site", "acme/new");
    expect(await ask(runsOf())).toEqual({ status: "missing" });
    expect(github.requests("GET").every((path) => path === `/repos/acme/site/commits/${commit}/check-runs`)).toBe(true);
  });

  test.each([
    { name: "another repository's path", ref: "../../other/commits/main" },
    { name: "a pull request", ref: "refs/pull/1/head" },
    { name: "a short commit hash", ref: "deadbee" },
    { name: "nothing", ref: "" },
  ])("refuses a ref that is $name, and GitHub isn't asked", async ({ ref }) => {
    github.add({ owner: "acme", name: "site" });
    expect(await failure(runsOf(ref))).toContain("branch, tag or whole commit hash");
    expect(github.seen).toEqual([]);
  });

  test.each([
    {
      name: "a run started",
      change: (listed: Array<FakeCheckRun>) => {
        listed.unshift(queued("started"));
      },
    },
    {
      name: "a run replaced by a newer one, the count unchanged,",
      change: (listed: Array<FakeCheckRun>) => {
        listed.pop();
        listed.unshift(queued("job 149"));
      },
    },
    {
      name: "a run removed",
      change: (listed: Array<FakeCheckRun>) => {
        listed.pop();
      },
    },
  ])("$name while the pages were read refuses the read rather than answer part of the runs", async ({ change }) => {
    github.add({ owner: "acme", name: "site" });
    github.checkRuns.set(`acme/site@${commit}`, runs(150));
    github.afterFirstCheckRunPage = change;
    expect(await failure(runsOf())).toContain("changed while they were read");
    expect(github.seen).toHaveLength(2);
  });

  test("runs of two commits, as when a branch moves between pages, refuse the read", async () => {
    github.add({ owner: "acme", name: "site" });
    github.checkRuns.set("acme/site@main", [...runs(100), { ...queued("after the move"), id: 1, maybeHeadSha: Option.some("d".repeat(40)) }]);
    expect(await failure(runsOf("main"))).toContain("changed while they were read");
  });

  test("a ref with more runs than 50 pages fails after the first, rather than answer part of them", async () => {
    github.add({ owner: "acme", name: "site" });
    github.checkRuns.set(`acme/site@${commit}`, runs(5001));
    expect(await failure(runsOf())).toContain("more than 5000");
    expect(github.seen).toHaveLength(1);
  });

  test("a pinned read checks GitHub's numbers, owner and name, then reads at that owner and name, never at the number", async () => {
    github.add({ owner: "acme", name: "site" });
    github.checkRuns.set(`acme/site@${commit}`, runs(1));
    expect(await ask(pinnedRuns(pin))).toMatchObject({ status: "found", runs: [{ name: "job 0" }] });
    expect(listings()).toEqual(["GET /repositories/1000", `GET /repos/acme/site/commits/${commit}/check-runs?per_page=100&page=1`]);
  });

  // Each case has check runs at the id's owner and name, so a read that skipped a check would answer them.
  test.each([
    {
      name: "another owner, its old name another repository's",
      pinned: pin,
      setUp: () => {
        github.add({ owner: "other", name: "site" });
        github.add({ owner: "acme", name: "site" });
      },
    },
    {
      name: "another name, its old name another repository's",
      pinned: pin,
      setUp: () => {
        github.add({ owner: "acme", name: "renamed" });
        github.add({ owner: "acme", name: "site" });
      },
    },
    {
      name: "another owner ID",
      pinned: { ...pin, ownerImmutableId: "85" },
      setUp: () => {
        github.add({ owner: "acme", name: "site" });
      },
    },
    {
      name: "another repository ID",
      pinned: pin,
      setUp: () => {
        github.numberedAs.set("1000", Object.assign(github.add({ owner: "acme", name: "site" }), { id: 1001 }));
      },
    },
  ])("a pinned repository now with $name is missing, and no check runs are read", async ({ setUp, pinned }) => {
    setUp();
    github.checkRuns.set(`acme/site@${commit}`, runs(1));
    expect(await ask(pinnedRuns(pinned))).toEqual({ status: "missing" });
    expect(listings()).toEqual(["GET /repositories/1000"]);
  });

  test("a pin that isn't GitHub's numbers is refused before GitHub is asked, and numeric IDs enforce reach", async () => {
    github.add({ owner: "acme", name: "site" });
    github.checkRuns.set(`acme/site@${commit}`, runs(1));
    for (const asked of [
      pinnedRuns({ ...pin, ownerImmutableId: "eighty-four" }),
      pinnedRuns({ ...pin, repositoryImmutableId: "not-a-number" }),
    ]) {
      expect(await failure(asked)).toContain("Invalid check runs repository pin");
    }
    expect(github.seen).toEqual([]);

    expect(await ask(system.resources.repository.checkRuns({ token, id: "1000", ref: commit, reach: ["acme"] }))).toMatchObject({
      status: "found",
      runs: [{ name: "job 0" }],
    });
    expect(await failure(system.resources.repository.checkRuns({ token, id: "1000", ref: commit, reach: ["other"] }))).toContain(
      'the connection doesn\'t reach "acme"',
    );
  });

  test.each([{ status: 301 as const }, { status: 307 as const }])(
    "a pinned repository moved after it was checked answers $status, which isn't followed, and is missing",
    async ({ status }) => {
      github.add({ owner: "acme", name: "site" });
      github.checkRuns.set(`acme/site@${commit}`, runs(1));
      github.renamed.set("acme/site", "acme/new");
      github.renamedStatus = status;
      expect(await ask(pinnedRuns(pin))).toEqual({ status: "missing" });
      expect(github.requests("GET")).toEqual(["/repositories/1000", `/repos/acme/site/commits/${commit}/check-runs`]);
    },
  );

  test("a pinned repository GitHub no longer has is missing", async () => {
    expect(await ask(pinnedRuns(pin))).toEqual({ status: "missing" });
    expect(github.requests("GET")).toEqual(["/repositories/1000"]);
  });
});

describe("resolve and opaque numeric IDs", () => {
  test("organizations.resolve resolves org and user logins to numeric IDs and enforces reach on numeric lookups", async () => {
    const { organization } = system.resources;
    expect(await ask(organization.resolve({ token, name: "Acme", reach: ["acme"] }))).toEqual({ status: "resolved", immutableId: "84" });
    expect(await ask(organization.resolve({ token, name: "Person", reach: ["person"] }))).toEqual({ status: "resolved", immutableId: "42" });
    expect(await ask(organization.resolve({ token, name: "nobody", reach }))).toEqual({ status: "not_found" });
    expect(await failure(organization.resolve({ token, name: "freebies", reach: ["acme"] }))).toContain('the connection doesn\'t reach "freebies"');

    expect(await ask(organization.get({ token, id: "84", reach: ["acme"] }))).toEqual({
      status: "found",
      resource: { id: "acme", name: "acme", url: "https://github.com/acme" },
    });
    expect(await ask(organization.update({ token, id: "84", reach: ["acme"] }))).toMatchObject({ status: "ready", resource: { id: "acme" } });
    expect(await ask(organization.remove({ token, id: "84", reach: ["acme"] }))).toMatchObject({ status: "personNeeded" });
    expect(await ask(organization.get({ token, id: "42", reach: ["person"] }))).toEqual({
      status: "found",
      resource: { id: "person", name: "Person", url: "https://github.com/Person" },
    });
    expect(await ask(organization.get({ token, id: "9999", reach }))).toEqual({ status: "missing" });
    expect(await failure(organization.get({ token, id: "85", reach: ["acme"] }))).toContain('the connection doesn\'t reach "freebies"');
    expect(await failure(organization.update({ token, id: "85", reach: ["acme"] }))).toContain('the connection doesn\'t reach "freebies"');
    expect(await failure(organization.remove({ token, id: "85", reach: ["acme"] }))).toContain('the connection doesn\'t reach "freebies"');
  });

  test("repositories.resolve resolves owner/repo to numeric ID and numeric IDs work on get/update/remove/archiveLink with reach enforcement", async () => {
    const { repository } = system.resources;
    github.add({ owner: "acme", name: "site" });
    github.add({ owner: "freebies", name: "secret" });
    github.renamed.set("acme/old", "acme/site");

    expect(await ask(repository.resolve({ token, name: "Acme/Site", reach: ["acme"] }))).toEqual({ status: "resolved", immutableId: "1000" });
    expect(await ask(repository.resolve({ token, name: "acme/missing", reach: ["acme"] }))).toEqual({ status: "not_found" });
    expect(await ask(repository.resolve({ token, name: "acme/old", reach: ["acme"] }))).toEqual({ status: "not_found" });
    expect(await failure(repository.resolve({ token, name: "freebies/secret", reach: ["acme"] }))).toContain('the connection doesn\'t reach "freebies"');

    expect(await ask(repository.get({ token, id: "1000", reach: ["acme"] }))).toMatchObject({ status: "found", resource: { id: "acme/site" } });
    expect(await ask(repository.archiveLink({ token, id: "1000", reach: ["acme"], ref: "main" }))).toMatchObject({ status: "issued" });
    expect(await ask(repository.update({ token, id: "1000", reach: ["acme"], changes: { protected: true } }))).toMatchObject({
      status: "ready",
      resource: { id: "acme/site", protected: true },
    });
    expect(await ask(repository.remove({ token, id: "1000", reach: ["acme"] }))).toMatchObject({ status: "personNeeded" });
    expect(await ask(repository.get({ token, id: "9999", reach: ["acme"] }))).toEqual({ status: "missing" });

    github.seen = [];
    expect(await failure(repository.get({ token, id: "1001", reach: ["acme"] }))).toContain('the connection doesn\'t reach "freebies"');
    expect(await failure(repository.update({ token, id: "1001", reach: ["acme"], changes: { name: "pwned" } }))).toContain(
      'the connection doesn\'t reach "freebies"',
    );
    expect(await failure(repository.remove({ token, id: "1001", reach: ["acme"] }))).toContain('the connection doesn\'t reach "freebies"');
    expect(await failure(repository.archiveLink({ token, id: "1001", reach: ["acme"], ref: "main" }))).toContain('the connection doesn\'t reach "freebies"');
    expect(github.requests("PATCH")).toEqual([]);
  });
});

test("the secrets are the access token and the refresh token, and never an empty text", () => {
  expect(system.secretsOf(system.tokenOf(JSON.stringify({ accessToken: "a", refreshToken: "r" })))).toEqual(["a", "r"]);
  expect(system.secretsOf(system.tokenOf('{"accessToken":"a","refreshToken":null}'))).toEqual(["a"]);
  expect(system.secretsOf(system.tokenOf('{"accessToken":"a","refreshToken":""}'))).toEqual(["a"]);
  expect(system.secretsOf(system.tokenOf("not a credential"))).toEqual([]);
});

describe("organizations", () => {
  test("creating one is a person's, and one that exists is answered", async () => {
    expect(await ask(system.resources.organization.create({ token, reach, spec: { name: "new-one" } }))).toMatchObject({
      status: "personNeeded",
      url: "https://github.com/account/organizations/new",
    });
    expect(await ask(system.resources.organization.create({ token, reach, spec: { name: "Acme" } }))).toMatchObject({
      status: "ready",
      resource: { id: "acme" },
    });
    expect(github.requests("POST")).toEqual([]);
  });

  test("get, update and list read them", async () => {
    expect(await ask(system.resources.organization.get({ token, reach, id: "acme" }))).toMatchObject({ status: "found" });
    expect(await ask(system.resources.organization.get({ token, reach, id: "nobody" }))).toEqual({ status: "missing" });
    expect(await ask(system.resources.organization.update({ token, reach, id: "acme" }))).toMatchObject({ status: "ready" });
    expect((await ask(system.resources.organization.list({ token, reach }))).map(({ id }) => id)).toEqual(["acme", "freebies", "quiet"]);
  });

  test("deleting one is a person's", async () => {
    expect(await ask(system.resources.organization.remove({ token, reach, id: "acme" }))).toMatchObject({
      status: "personNeeded",
      url: "https://github.com/organizations/acme/settings/profile",
    });
    expect(github.requests("DELETE")).toEqual([]);
  });
});

describe("pullRequests", () => {
  const pullRequests = () => system.resources.pullRequest;
  const opening = { organization: "acme", repository: "site", head: "fix-links", base: "main", title: "Fix links", body: "They were broken.", draft: true };
  /** Opens one that differs from `PULL_REQUEST` in what `differs` answers. */
  const open = (differs: (plain: FakePullRequest) => FakePullRequest = (plain) => plain) => {
    github.pullRequests.push(differs({ ...PULL_REQUEST, number: github.pullRequests.length + 1 }));
  };
  beforeEach(() => {
    github.add({ owner: "acme", name: "site" });
  });

  test("create opens one from head into base, as asked, and answers its id, state and head commit", async () => {
    expect(await ask(pullRequests().create({ token, reach, spec: opening }))).toEqual({
      status: "ready",
      resource: {
        id: "acme/site/1",
        organization: "acme",
        repository: "site",
        number: 1,
        title: "Fix links",
        body: "They were broken.",
        state: "open",
        draft: true,
        head: "fix-links",
        headCommit: "e".repeat(40),
        base: "main",
        author: "Person",
        labels: [],
        url: "https://github.com/acme/site/pull/1",
      },
    });
    expect(github.requests("POST")).toEqual(["/repos/acme/site/pulls"]);
    expect(github.bodies("POST")).toEqual([{ title: "Fix links", body: "They were broken.", head: "fix-links", base: "main", draft: true }]);
  });

  test("create answers one already open from head into base as it is, and opens nothing", async () => {
    open((plain) => ({ ...plain, title: "Earlier title" }));
    expect(await ask(pullRequests().create({ token, reach, spec: opening }))).toMatchObject({
      status: "ready",
      resource: { id: "acme/site/1", title: "Earlier title" },
    });
    expect(github.requests("POST")).toEqual([]);
    expect(github.seen.map((one) => Object.fromEntries(new URLSearchParams(one.query)))).toEqual([
      { state: "open", head: "acme:fix-links", base: "main", per_page: "100", page: "1" },
    ]);
  });

  test("create answers the one another call opened meanwhile", async () => {
    github.pullRequestRace = true;
    expect(await ask(pullRequests().create({ token, reach, spec: opening }))).toMatchObject({ status: "ready", resource: { id: "acme/site/1" } });
    expect(github.pullRequests).toHaveLength(1);
  });

  test("create ignores a matching branch from the same owner's different repository", async () => {
    open((plain) => ({ ...plain, maybeHeadRepository: Option.some("site-fork"), title: "From the fork" }));
    expect(await ask(pullRequests().list({ token, reach, parent: { organization: "acme", repository: "site", head: opening.head } }))).toEqual([]);
    expect(await ask(pullRequests().create({ token, reach, spec: opening }))).toMatchObject({ status: "ready", resource: { id: "acme/site/2" } });
    expect(github.requests("POST")).toHaveLength(1);
  });

  test("create refuses success when GitHub returns another branch", async () => {
    github.pullRequestWriteReply = (created) => ({ ...created, base: "other" });
    expect(await ask(pullRequests().create({ token, reach, spec: opening }))).toMatchObject({ status: "refused" });
  });

  test("update refuses success when GitHub returns another pull request number", async () => {
    open();
    github.pullRequestWriteReply = (updated) => ({ ...updated, number: 2 });
    expect(await ask(pullRequests().update({ token, reach, id: "acme/site/1", changes: { title: "Correct title" } }))).toMatchObject({
      status: "refused",
    });
  });

  test("create refuses with GitHub's reason when GitHub won't open it", async () => {
    expect(await ask(pullRequests().create({ token, reach, spec: { ...opening, head: "no-such-branch" } }))).toEqual({
      status: "refused",
      reason: "GitHub refused to open the pull request: Validation Failed",
    });
  });

  test.each([
    { name: "a fork's branch", spec: { head: "someone:fix-links" } },
    { name: "a pull request's ref", spec: { head: "pull/1/head" } },
    { name: "a path out of the branches", spec: { base: "../main" } },
    { name: "an empty title", spec: { title: " " } },
    { name: "a repository name GitHub doesn't give", spec: { repository: "a/b" } },
  ])("create refuses $name before GitHub is asked", async ({ spec }) => {
    expect(await ask(pullRequests().create({ token, reach, spec: { ...opening, ...spec } }))).toMatchObject({ status: "refused" });
    expect(github.seen).toEqual([]);
  });

  test("get reads one, open or not, and names a merged one merged and a fork's head with its owner", async () => {
    open((plain) => ({ ...plain, state: "closed", merged: true }));
    open((plain) => ({ ...plain, maybeHeadOwner: Option.some("someone"), maybeBody: Option.some("From a fork") }));
    expect(await ask(pullRequests().get({ token, reach, id: "Acme/Site/1" }))).toMatchObject({
      status: "found",
      resource: { id: "acme/site/1", state: "merged" },
    });
    expect(await ask(pullRequests().get({ token, reach, id: "acme/site/2" }))).toMatchObject({
      status: "found",
      resource: { state: "open", head: "someone:fix-links", body: "From a fork" },
    });
  });

  test("get answers missing for one that isn't there, a renamed repository's old name, and an id that isn't owner/name/number", async () => {
    open();
    github.renamed.set("acme/old-site", "acme/site");
    expect(await ask(pullRequests().get({ token, reach, id: "acme/site/9" }))).toEqual({ status: "missing" });
    expect(await ask(pullRequests().get({ token, reach, id: "acme/old-site/1" }))).toEqual({ status: "missing" });
    expect(github.requests("GET")).toEqual(["/repos/acme/site/pulls/9", "/repos/acme/old-site/pulls/1"]);
    github.seen = [];
    for (const id of ["acme/site", "acme/site/0", "acme/site/1/2", "acme/site/x"])
      expect(await ask(pullRequests().get({ token, reach, id }))).toEqual({ status: "missing" });
    expect(github.seen).toEqual([]);
  });

  test("list reads every page of the open ones, only those from head when it is given", async () => {
    for (let number = 1; number <= 101; number += 1) open((plain) => ({ ...plain, head: number === 101 ? "fix-links" : "main" }));
    open((plain) => ({ ...plain, state: "closed" }));
    expect(await ask(pullRequests().list({ token, reach, parent: { organization: "acme", repository: "site" } }))).toHaveLength(101);
    expect(
      (await ask(pullRequests().list({ token, reach, parent: { organization: "acme", repository: "site", head: "fix-links" } }))).map(
        ({ id }) => id,
      ),
    ).toEqual(["acme/site/101"]);
  });

  test("update changes the title and description, and closes and reopens", async () => {
    open();
    expect(
      await ask(pullRequests().update({ token, reach, id: "acme/site/1", changes: { title: "Fix every link", body: "All of them." } })),
    ).toMatchObject({ status: "ready", resource: { title: "Fix every link", body: "All of them.", state: "open" } });
    expect(await ask(pullRequests().update({ token, reach, id: "acme/site/1", changes: { state: "closed" } }))).toMatchObject({
      status: "ready",
      resource: { state: "closed" },
    });
    expect(await ask(pullRequests().update({ token, reach, id: "acme/site/1", changes: { state: "open" } }))).toMatchObject({
      status: "ready",
      resource: { state: "open" },
    });
    expect(github.bodies("PATCH")).toEqual([{ title: "Fix every link", body: "All of them." }, { state: "closed" }, { state: "open" }]);
  });

  test("update refuses to reopen a merged one with GitHub's reason, sends nothing for no change, and a missing one is missing", async () => {
    open((plain) => ({ ...plain, state: "closed", merged: true }));
    expect(await ask(pullRequests().update({ token, reach, id: "acme/site/1", changes: { state: "open" } }))).toEqual({
      status: "refused",
      reason: "GitHub refused to change the pull request: Validation Failed",
    });
    expect(await ask(pullRequests().update({ token, reach, id: "acme/site/1", changes: {} }))).toMatchObject({
      status: "ready",
      resource: { state: "merged" },
    });
    expect(await ask(pullRequests().update({ token, reach, id: "acme/site/2", changes: { state: "closed" } }))).toEqual({ status: "missing" });
    expect(github.requests("PATCH")).toEqual(["/repos/acme/site/pulls/1"]);
  });

  test("remove refuses, since GitHub deletes no pull request, and sends nothing that changes one", async () => {
    open();
    expect(await ask(pullRequests().remove({ token, reach, id: "acme/site/1" }))).toMatchObject({
      status: "refused",
      reason: expect.stringContaining("never deletes a pull request"),
    });
    expect(await ask(pullRequests().remove({ token, reach, id: "acme/site/2" }))).toEqual({ status: "missing" });
    expect(github.seen.every((one) => one.method === "GET")).toBe(true);
  });

  test("resolve maps owner/repo/number to repoNumericId/number and opaque IDs work on get/update/remove/files/comment/merge with reach checks", async () => {
    open((plain) => ({
      ...plain,
      files: [
        {
          filename: "README.md",
          status: "modified",
          additions: 1,
          deletions: 0,
          changes: 1,
          maybePatch: Option.some("@@ -1 +1 @@"),
          maybePreviousFilename: Option.none(),
        },
      ],
    }));
    github.add({ owner: "freebies", name: "secret" });
    github.pullRequests.push({ ...PULL_REQUEST, owner: "freebies", name: "secret", number: 2 });

    expect(await ask(pullRequests().resolve({ token, name: "Acme/Site/1", reach: ["acme"] }))).toEqual({ status: "resolved", immutableId: "1000/1" });
    expect(await ask(pullRequests().resolve({ token, name: "acme/site/99", reach: ["acme"] }))).toEqual({ status: "not_found" });
    expect(await failure(pullRequests().resolve({ token, name: "freebies/secret/2", reach: ["acme"] }))).toContain('the connection doesn\'t reach "freebies"');

    const head = "e".repeat(40);
    expect(await ask(pullRequests().get({ token, id: "1000/1", reach: ["acme"] }))).toMatchObject({ status: "found", resource: { id: "acme/site/1" } });
    expect(await ask(pullRequests().files({ token, id: "1000/1", reach: ["acme"] }))).toMatchObject({ status: "found", headCommit: head });
    expect(await ask(pullRequests().comment({ token, id: "1000/1", reach: ["acme"], body: "Looks good" }))).toMatchObject({ status: "commented" });
    expect(await ask(pullRequests().update({ token, id: "1000/1", reach: ["acme"], changes: { title: "Updated" } }))).toMatchObject({
      status: "ready",
      resource: { title: "Updated" },
    });
    expect(await ask(pullRequests().remove({ token, id: "1000/1", reach: ["acme"] }))).toMatchObject({ status: "refused" });
    expect(await ask(pullRequests().merge({ token, id: "1000/1", reach: ["acme"], expectedHeadCommit: head }))).toEqual({
      status: "merged",
      commit: MERGE_COMMIT,
    });
    expect(await ask(pullRequests().get({ token, id: "9999/1", reach: ["acme"] }))).toEqual({ status: "missing" });

    github.seen = [];
    for (const op of [
      pullRequests().get({ token, id: "1001/2", reach: ["acme"] }),
      pullRequests().update({ token, id: "1001/2", reach: ["acme"], changes: { title: "x" } }),
      pullRequests().remove({ token, id: "1001/2", reach: ["acme"] }),
      pullRequests().files({ token, id: "1001/2", reach: ["acme"] }),
      pullRequests().comment({ token, id: "1001/2", reach: ["acme"], body: "hi" }),
      pullRequests().merge({ token, id: "1001/2", reach: ["acme"], expectedHeadCommit: head }),
    ]) {
      expect(await failure(op)).toContain('the connection doesn\'t reach "freebies"');
    }
    expect(github.requests("PATCH")).toEqual([]);
    expect(github.requests("POST")).toEqual([]);
    expect(github.requests("PUT")).toEqual([]);
  });

  test("get and list expose author and labels (e.g. Renovate PRs), with null when author is absent", async () => {
    open((plain) => ({ ...plain, maybeAuthor: Option.some("renovate[bot]"), labels: ["dependencies", "automerge"] }));
    open((plain) => ({ ...plain, maybeAuthor: Option.none(), labels: [] }));
    expect(await ask(pullRequests().get({ token, reach, id: "acme/site/1" }))).toMatchObject({
      status: "found",
      resource: { author: "renovate[bot]", labels: ["dependencies", "automerge"] },
    });
    const listed = await ask(pullRequests().list({ token, reach, parent: { organization: "acme", repository: "site" } }));
    expect(listed.map((one) => ({ id: one.id, maybeAuthor: Option.fromNullOr(one.author), labels: one.labels }))).toEqual([
      { id: "acme/site/1", maybeAuthor: Option.some("renovate[bot]"), labels: ["dependencies", "automerge"] },
      { id: "acme/site/2", maybeAuthor: Option.none(), labels: [] },
    ]);
  });

  test("files reads every page of changed files with headCommit, patch and previousPath", async () => {
    const extraFiles = Array.from({ length: 101 }, (_, index) => ({
      filename: `src/file-${index}.ts`,
      status: "modified" as const,
      additions: 1,
      deletions: 0,
      changes: 1,
      maybePatch: Option.some(`@@ -1 +1 @@\n+// ${index}`),
      maybePreviousFilename: Option.none<string>(),
    }));
    open((plain) => ({
      ...plain,
      files: [
        {
          filename: "package.json",
          status: "modified",
          additions: 1,
          deletions: 1,
          changes: 2,
          maybePatch: Option.some('@@ -1 +1 @@\n-"effect": "4.1.0"\n+"effect": "4.2.0"'),
          maybePreviousFilename: Option.none(),
        },
        {
          filename: "docs/new.md",
          status: "renamed",
          additions: 0,
          deletions: 0,
          changes: 0,
          maybePatch: Option.none(),
          maybePreviousFilename: Option.some("docs/old.md"),
        },
        ...extraFiles,
      ],
    }));
    const answer = await ask(pullRequests().files({ token, reach, id: "acme/site/1" }));
    if (answer.status !== "found") throw new Error(JSON.stringify(answer));
    expect(answer.headCommit).toBe("e".repeat(40));
    expect(answer.files).toHaveLength(103);
    expect(answer.files.slice(0, 2)).toEqual([
      {
        path: "package.json",
        status: "modified",
        additions: 1,
        deletions: 1,
        changes: 2,
        patch: '@@ -1 +1 @@\n-"effect": "4.1.0"\n+"effect": "4.2.0"',
        previousPath: JSON.parse("null"),
      },
      {
        path: "docs/new.md",
        status: "renamed",
        additions: 0,
        deletions: 0,
        changes: 0,
        patch: JSON.parse("null"),
        previousPath: "docs/old.md",
      },
    ]);
  });

  test("files refuses >3000 files, mid-read head drift, and count mismatch; answers missing for renamed/absent PR", async () => {
    open((plain) => ({ ...plain, maybeChangedFiles: Option.some(3001) }));
    expect(await failure(pullRequests().files({ token, reach, id: "acme/site/1" }))).toContain("more than 3000");

    open((plain) => ({
      ...plain,
      files: Array.from({ length: 105 }, (_, index) => ({
        filename: `f${index}.ts`,
        status: "added",
        additions: 1,
        deletions: 0,
        changes: 1,
        maybePatch: Option.none(),
        maybePreviousFilename: Option.none(),
      })),
    }));
    github.afterFirstPullRequestFilesPage = (pr) => {
      pr.headSha = "d".repeat(40);
    };
    expect(await failure(pullRequests().files({ token, reach, id: "acme/site/2" }))).toContain("changed while they were read");

    github.renamed.set("acme/old", "acme/site");
    expect(await ask(pullRequests().files({ token, reach, id: "acme/old/1" }))).toEqual({ status: "missing" });
    expect(await ask(pullRequests().files({ token, reach, id: "acme/site/99" }))).toEqual({ status: "missing" });
  });

  test("comment posts on an existing pull request, refuses blank/oversized bodies, and never comments on a plain issue", async () => {
    open();
    github.issues.push({ owner: "acme", name: "site", number: 5 });
    expect(await ask(pullRequests().comment({ token, reach, id: "acme/site/1", body: "Escalating to Alex: peer dep conflict" }))).toEqual({
      status: "commented",
      commentId: "7001",
      url: "https://github.com/acme/site/pull/1#issuecomment-7001",
    });
    expect(github.pullRequestComments).toEqual([{ id: 7001, owner: "acme", name: "site", number: 1, body: "Escalating to Alex: peer dep conflict" }]);

    // Plain GitHub issue #5 is not a PR -> missing, and zero POSTs sent.
    github.seen = [];
    expect(await ask(pullRequests().comment({ token, reach, id: "acme/site/5", body: "Should not post" }))).toEqual({ status: "missing" });
    expect(github.requests("POST")).toEqual([]);

    // Blank or oversized comment is refused before calling GitHub.
    github.seen = [];
    expect(await failure(pullRequests().comment({ token, reach, id: "acme/site/1", body: "   " }))).toContain("needs a body");
    expect(await failure(pullRequests().comment({ token, reach, id: "acme/site/1", body: "x".repeat(65_537) }))).toContain("at most 65536");
    expect(github.seen).toEqual([]);

    // GitHub 403/410/422 refusal (e.g. locked conversation).
    github.maybeCommentRefusal = Option.some({ status: 403, message: "Conversation is locked" });
    expect(await failure(pullRequests().comment({ token, reach, id: "acme/site/1", body: "Note" }))).toContain("Conversation is locked");
  });

  test("merge merges with expectedHeadCommit and optional method/title/message", async () => {
    open();
    const head = "e".repeat(40);
    expect(
      await ask(
        pullRequests().merge({
          token,
          reach,
          id: "acme/site/1",
          expectedHeadCommit: head,
          method: "squash",
          commitTitle: "Bump effect to 4.2.0 (#1)",
          commitMessage: "Verified by CI.",
        }),
      ),
    ).toEqual({ status: "merged", commit: MERGE_COMMIT });
    expect(github.requests("PUT")).toEqual(["/repos/acme/site/pulls/1/merge"]);
    expect(github.bodies("PUT")).toEqual([{ sha: head, merge_method: "squash", commit_title: "Bump effect to 4.2.0 (#1)", commit_message: "Verified by CI." }]);
  });

  test("merge rejects invalid expectedHeadCommit or commitTitle before calling GitHub", async () => {
    open();
    for (const bad of [
      { expectedHeadCommit: "short" },
      { expectedHeadCommit: "E".repeat(40) },
      { expectedHeadCommit: "e".repeat(40), commitTitle: "   " },
      { expectedHeadCommit: "e".repeat(40), commitTitle: "line1\nline2" },
    ]) {
      expect(await failure(pullRequests().merge({ token, reach, id: "acme/site/1", ...bad }))).toBeTruthy();
    }
    expect(github.seen).toEqual([]);
  });

  test("merge maps head SHA mismatch, concurrent 409, and 405/422/state refusals into explicit typed answers", async () => {
    const head = "e".repeat(40);
    const otherHead = "a".repeat(40);
    open();
    // Pre-check head mismatch -> conflict without sending PUT.
    expect(await ask(pullRequests().merge({ token, reach, id: "acme/site/1", expectedHeadCommit: otherHead }))).toMatchObject({
      status: "conflict",
      reason: expect.stringContaining(head),
    });
    expect(github.requests("PUT")).toEqual([]);

    // Concurrent push between GET and PUT -> HTTP 409 -> conflict.
    github.changePullRequestHeadBeforeMerge = true;
    expect(await ask(pullRequests().merge({ token, reach, id: "acme/site/1", expectedHeadCommit: head }))).toEqual({
      status: "conflict",
      reason: "Head branch was modified. Review and try the merge again.",
    });
    github.changePullRequestHeadBeforeMerge = false;
    for (const pr of github.pullRequests) pr.headSha = head;

    // HTTP 405 (branch protection / required checks / merge conflict / disallowed method) & HTTP 422 -> notMergeable.
    for (const refusal of [
      { status: 405, message: 'Required status check "ci" is expected.' },
      { status: 405, message: "Merge commits are not allowed on this repository." },
      { status: 422, message: "Repository rule violations found" },
    ]) {
      github.maybeMergeRefusal = Option.some(refusal);
      expect(await ask(pullRequests().merge({ token, reach, id: "acme/site/1", expectedHeadCommit: head }))).toEqual({
        status: "notMergeable",
        reason: refusal.message,
      });
    }

    // HTTP 403 -> refused (SystemFailure).
    github.maybeMergeRefusal = Option.some({ status: 403, message: "Resource not accessible by integration" });
    expect(await failure(pullRequests().merge({ token, reach, id: "acme/site/1", expectedHeadCommit: head }))).toContain(
      "Resource not accessible by integration",
    );
    github.maybeMergeRefusal = Option.none();

    // Pre-check draft, closed, merged -> notMergeable without sending PUT.
    open((plain) => ({ ...plain, draft: true }));
    open((plain) => ({ ...plain, state: "closed", merged: false }));
    open((plain) => ({ ...plain, state: "closed", merged: true }));
    github.seen = [];
    expect(await ask(pullRequests().merge({ token, reach, id: "acme/site/2", expectedHeadCommit: head }))).toMatchObject({
      status: "notMergeable",
      reason: expect.stringContaining("draft"),
    });
    expect(await ask(pullRequests().merge({ token, reach, id: "acme/site/3", expectedHeadCommit: head }))).toMatchObject({
      status: "notMergeable",
      reason: expect.stringContaining("closed"),
    });
    expect(await ask(pullRequests().merge({ token, reach, id: "acme/site/4", expectedHeadCommit: head }))).toMatchObject({
      status: "notMergeable",
      reason: expect.stringContaining("already merged"),
    });
    expect(github.requests("PUT")).toEqual([]);

    // Malformed 200 (merged: false or bad SHA) -> fail closed.
    github.maybeMergeReply = Option.some({ sha: MERGE_COMMIT, merged: false });
    expect(await failure(pullRequests().merge({ token, reach, id: "acme/site/1", expectedHeadCommit: head }))).toContain("valid merge commit SHA");
    github.maybeMergeReply = Option.some({ sha: "not-a-sha", merged: true });
    expect(await failure(pullRequests().merge({ token, reach, id: "acme/site/1", expectedHeadCommit: head }))).toContain("valid merge commit SHA");

    // Missing PR or renamed repo -> missing.
    github.maybeMergeReply = Option.none();
    github.renamed.set("acme/old", "acme/site");
    expect(await ask(pullRequests().merge({ token, reach, id: "acme/old/1", expectedHeadCommit: head }))).toEqual({ status: "missing" });
    expect(await ask(pullRequests().merge({ token, reach, id: "acme/site/99", expectedHeadCommit: head }))).toEqual({ status: "missing" });
  });
});
