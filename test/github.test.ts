import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Effect, Result } from "effect";
import { mayReceiveToken } from "../src/component/github/http/impl";
import { gitHubSystem } from "../src/component/github/system";
import { CODE, FakeGitHub, REDIRECT, VERIFIER } from "./fake-github";

let github: FakeGitHub;
let system: ReturnType<typeof gitHubSystem>;
const token = { accessToken: "good-token", refreshToken: null };
const immutableIds = null;
const BROUGHT = JSON.stringify({ code: CODE, codeVerifier: VERIFIER, redirectUri: REDIRECT });
const PROTECTING = { id: 1, enforcement: "active", bypass_actors: [], rules: [{ type: "deletion" }, { type: "non_fast_forward" }] };

beforeEach(() => {
  github = new FakeGitHub();
  system = gitHubSystem(() => ({ api: github.address, web: github.address }));
});
afterEach(() => github.stop());

const ask = <A>(effect: Effect.Effect<A, { readonly message: string }>): Promise<A> => Effect.runPromise(effect);
const failure = async (effect: Effect.Effect<unknown, { readonly message: string }>): Promise<string> => {
  const result = await Effect.runPromise(Effect.result(effect));
  if (Result.isSuccess(result)) throw new Error("it succeeded");
  return result.failure.message;
};
const spec = { organization: "acme", name: "site", visibility: "public" as const, defaultBranch: "main" };

describe("the sign-in", () => {
  test("exchanges the one-time code, with its verifier, for an expiring credential and its account", async () => {
    const before = Date.now();
    const { credential, account } = await ask(system.exchange({ blob: BROUGHT }));
    expect(account).toEqual({ id: "42", name: "Person" });
    expect(JSON.parse(credential.blob)).toEqual({ accessToken: "issued-token-1", refreshToken: "refresh-token-1", scopes: ["repo", "read:org"] });
    expect(credential.refreshable).toBe(true);
    expect(credential.expiresAt).toBeGreaterThanOrEqual(before + 28_800_000);
    expect(credential.expiresAt).toBeLessThanOrEqual(Date.now() + 28_800_000);
  });

  test("a token GitHub gives no end is kept as one that never expires and can't be renewed", async () => {
    github.expires = false;
    const { credential } = await ask(system.exchange({ blob: BROUGHT }));
    expect(credential.expiresAt).toBeNull();
    expect(credential.refreshable).toBe(false);
  });

  test("a code with another sign-in's verifier is refused", async () => {
    expect(await failure(system.exchange({ blob: JSON.stringify({ code: CODE, codeVerifier: "w".repeat(43), redirectUri: REDIRECT }) }))).toContain("bad_verification_code");
  });

  test.each([
    { name: "more scopes than asked", scope: "repo,read:org,delete_repo" },
    { name: "fewer scopes than asked", scope: "repo" },
    { name: "as many scopes, but others", scope: "repo,gist" },
    { name: "no scope", scope: "" },
  ])("a token with $name is ended and never kept", async ({ scope }) => {
    github.grantedScope = scope;
    expect(await failure(system.exchange({ blob: BROUGHT }))).toContain("were asked for");
    expect(github.ended).toEqual(["issued-token-1"]);
  });

  test("GitHub naming offline_access among the scopes changes nothing", async () => {
    github.grantedScope = "offline_access,read:org,repo";
    expect((await ask(system.exchange({ blob: BROUGHT }))).account.name).toBe("Person");
  });

  test("a token whose account can't be read is ended", async () => {
    github.userBroken = true;
    await failure(system.exchange({ blob: BROUGHT }));
    expect(github.ended).toEqual(["issued-token-1"]);
  });

  test("a blob that isn't a sign-in is refused before anything is sent", async () => {
    for (const blob of ["", "gho_token", JSON.stringify({ accessToken: "x" })]) await failure(system.exchange({ blob }));
    expect(github.seen).toEqual([]);
  });

  test("renews with the refresh token, and the one before it works no more", async () => {
    const { credential } = await ask(system.exchange({ blob: BROUGHT }));
    const renewed = await ask(system.refresh({ blob: credential.blob }));
    expect(JSON.parse(renewed.blob)).toEqual({ accessToken: "issued-token-2", refreshToken: "refresh-token-2", scopes: ["repo", "read:org"] });
    expect(await failure(system.refresh({ blob: credential.blob }))).toContain("bad_refresh_token");
  });

  test("a sign-in that asked for fewer scopes keeps a token with exactly those, and records them", async () => {
    github.grantedScope = "read:org";
    const { credential } = await ask(system.exchange({ blob: JSON.stringify({ code: CODE, codeVerifier: VERIFIER, redirectUri: REDIRECT, scopes: ["read:org"] }) }));
    expect(JSON.parse(credential.blob).scopes).toEqual(["read:org"]);
    expect(system.coveredBy(credential.blob)).toEqual([{ provider: "git-host", resourceType: "organization" }]);
  });

  test("a sign-in that asked for fewer scopes ends a token GitHub gave more", async () => {
    expect(await failure(system.exchange({ blob: JSON.stringify({ code: CODE, codeVerifier: VERIFIER, redirectUri: REDIRECT, scopes: ["read:org"] }) }))).toContain("were asked for");
    expect(github.ended).toEqual(["issued-token-1"]);
  });

  test("a renewed token keeps the narrower scopes the credential recorded", async () => {
    github.grantedScope = "read:org";
    const signIn = JSON.stringify({ code: CODE, codeVerifier: VERIFIER, redirectUri: REDIRECT, scopes: ["read:org"] });
    const { credential } = await ask(system.exchange({ blob: signIn }));
    expect(JSON.parse((await ask(system.refresh({ blob: credential.blob }))).blob).scopes).toEqual(["read:org"]);
  });

  test.each([
    { name: "broader scopes", scope: "repo,read:org" },
    { name: "missing scopes", scope: "" },
  ])("ends a renewed token with $name", async ({ scope }) => {
    github.grantedScope = "read:org";
    const signIn = JSON.stringify({ code: CODE, codeVerifier: VERIFIER, redirectUri: REDIRECT, scopes: ["read:org"] });
    const { credential } = await ask(system.exchange({ blob: signIn }));
    github.grantedScope = scope;
    expect(await failure(system.refresh({ blob: credential.blob }))).toContain("were asked for");
    expect(github.ended).toEqual(["issued-token-2"]);
  });

  test("a credential sealed before credentials recorded scopes is read as the old connectors' repo and read:org", async () => {
    const { credential } = await ask(system.exchange({ blob: BROUGHT }));
    const { scopes: _scopes, ...older } = JSON.parse(credential.blob);
    expect(system.coveredBy(JSON.stringify(older)).map(({ resourceType }) => resourceType)).toEqual(["organization", "repository", "site"]);
    expect(JSON.parse((await ask(system.refresh({ blob: JSON.stringify(older) }))).blob).scopes).toEqual(["repo", "read:org"]);
  });

  test("a device sign-in asks GitHub for the scopes it is given", async () => {
    await ask(system.startDevice({ scopes: ["read:org"] }));
    expect(new URLSearchParams(github.seen.at(-1)?.body).get("scope")).toBe("read:org offline_access");
  });

  test("ends this one token, never the app's whole grant, and one already ended is fine", async () => {
    await ask(system.end({ token }));
    await ask(system.end({ token }));
    expect(github.ended).toEqual(["good-token"]);
    expect(github.requests("DELETE").every((path) => path === "/applications/178c6fc778ccc68e1d6a/token")).toBe(true);
  });

  test("a job gets no credential", async () => {
    expect((await ask(system.issue())).status).toBe("refused");
  });

  test("no failure's message carries a code, verifier, token or secret", async () => {
    const messages = [
      await failure(system.exchange({ blob: JSON.stringify({ code: "bad-code", codeVerifier: VERIFIER, redirectUri: REDIRECT }) })),
      await failure(system.refresh({ blob: JSON.stringify({ accessToken: "a-token", refreshToken: "a-refresh" }) })),
      await failure(system.resources.repository.get({ token: { accessToken: "a-token", refreshToken: null }, immutableIds, id: "acme/site" })),
    ];
    github.stop();
    messages.push(await failure(system.resources.repository.get({ token, immutableIds, id: "acme/site" })));
    for (const message of messages) for (const secret of ["bad-code", VERIFIER, "a-token", "a-refresh", "good-token", "34ddeff2"]) expect(message).not.toContain(secret);
  });

  test("a token is sent over HTTPS only, or to this machine", async () => {
    expect(["https://api.github.com", "http://127.0.0.1:3000"].map(mayReceiveToken)).toEqual([true, true]);
    expect(["http://api.github.com", "http://127.0.0.1.example.com", "ftp://x", "nonsense"].map(mayReceiveToken)).toEqual([false, false, false, false]);
    const plain = gitHubSystem(() => ({ api: github.address.replace("127.0.0.1", "localhost"), web: github.address }));
    expect(await failure(plain.resources.repository.get({ token, immutableIds, id: "acme/site" }))).toContain("isn't HTTPS");
    expect(github.seen).toEqual([]);
  });
});

describe("repositories.create", () => {
  test("creates one with force pushes to its default branch and its deletion refused to everyone", async () => {
    const answer = await ask(system.resources.repository.create({ token, immutableIds, spec }));
    expect(answer).toEqual({ status: "ready", resource: { id: "acme/site", immutableId: "1000", organization: "acme", name: "site", visibility: "public", defaultBranch: "main", protected: true, url: "https://github.com/acme/site" } });
    const [ruleset] = github.repositories[0]!.rulesets as ReadonlyArray<any>;
    expect(ruleset.bypass_actors).toEqual([]);
    expect(ruleset.conditions).toEqual({ ref_name: { include: ["~DEFAULT_BRANCH"], exclude: [] } });
    expect(ruleset.rules).toEqual([{ type: "deletion" }, { type: "non_fast_forward" }]);
  });

  test("names the default branch as the spec does", async () => {
    github.organizationDefaultBranch = "trunk";
    const answer = await ask(system.resources.repository.create({ token, immutableIds, spec }));
    expect(answer.status === "ready" ? answer.resource.defaultBranch : answer).toBe("main");
    expect(github.repositories[0]!.default_branch).toBe("main");
  });

  test("a private repository on a plan that protects one is protected", async () => {
    const answer = await ask(system.resources.repository.create({ token, immutableIds, spec: { ...spec, visibility: "private" } }));
    expect(answer.status === "ready" ? answer.resource.protected : answer).toBe(true);
  });

  test.each([
    { name: "the free plan", organization: "freebies" },
    { name: "a plan GitHub doesn't show", organization: "quiet" },
  ])("a private repository on $name is refused before anything is created", async ({ organization }) => {
    const answer = await ask(system.resources.repository.create({ token, immutableIds, spec: { ...spec, organization, visibility: "private" } }));
    expect(answer.status).toBe("refused");
    expect(github.requests("POST")).toEqual([]);
    expect(github.repositories).toEqual([]);
  });

  test("answers one that exists, adding nothing to one already protected", async () => {
    github.add({ owner: "acme", name: "site", rulesets: [PROTECTING] });
    expect((await ask(system.resources.repository.create({ token, immutableIds, spec }))).status).toBe("ready");
    expect(github.requests("POST")).toEqual([]);
  });

  test("finishes the protection a call that stopped halfway left undone", async () => {
    github.add({ owner: "acme", name: "site" });
    const answer = await ask(system.resources.repository.create({ token, immutableIds, spec }));
    expect(answer.status === "ready" ? answer.resource.protected : answer).toBe(true);
  });

  test.each([
    { name: "another visibility", existing: { visibility: "private" } },
    { name: "another default branch", existing: { default_branch: "trunk" } },
  ])("refuses one that exists with $name, changing nothing", async ({ existing }) => {
    github.add({ owner: "acme", name: "site", ...existing });
    expect((await ask(system.resources.repository.create({ token, immutableIds, spec }))).status).toBe("refused");
    expect([...github.requests("POST"), ...github.requests("PATCH")]).toEqual([]);
  });

  test("answers refused with GitHub's reason when GitHub won't protect it", async () => {
    github.rulesetRefusal = { status: 403, message: "Upgrade to GitHub Pro or make this repository public to enable this feature." };
    const answer = await ask(system.resources.repository.create({ token, immutableIds, spec }));
    expect(answer.status === "refused" ? answer.reason : answer).toContain("Upgrade to GitHub Pro");
  });

  test("never says ready for a branch GitHub accepted rules for but doesn't protect", async () => {
    github.rulesetIgnored = true;
    expect((await ask(system.resources.repository.create({ token, immutableIds, spec }))).status).toBe("refused");
  });

  test("one another call created meanwhile is in progress", async () => {
    github.createRace = true;
    expect((await ask(system.resources.repository.create({ token, immutableIds, spec }))).status).toBe("inProgress");
  });

  test("refuses an organization the account can't see, and names GitHub doesn't give", async () => {
    for (const bad of [{ organization: "nobody" }, { organization: "../orgs" }, { name: ".." }, { name: "a/b" }, { defaultBranch: "../x" }]) {
      expect((await ask(system.resources.repository.create({ token, immutableIds, spec: { ...spec, ...bad } }))).status).toBe("refused");
    }
    expect(github.requests("POST")).toEqual([]);
  });
});

describe("whether a repository is protected", () => {
  const isProtected = async () => {
    const answer = await ask(system.resources.repository.get({ token, immutableIds, id: "acme/site" }));
    return answer.status === "found" ? answer.resource.protected : answer;
  };
  const on = { enabled: true };
  const off = { enabled: false };

  test.each([
    { name: "a ruleset nobody may bypass", existing: { rulesets: [PROTECTING] }, expected: true },
    { name: "a ruleset somebody may bypass", existing: { rulesets: [{ ...PROTECTING, bypass_actors: [{ actor_type: "OrganizationAdmin" }] }] }, expected: false },
    { name: "a ruleset whose bypass list GitHub hides", existing: { rulesets: [{ id: 1, enforcement: "active", rules: PROTECTING.rules }] }, expected: false },
    { name: "a disabled ruleset", existing: { rulesets: [{ ...PROTECTING, enforcement: "disabled" }] }, expected: false },
    { name: "a ruleset against deletion only", existing: { rulesets: [{ ...PROTECTING, rules: [{ type: "deletion" }] }] }, expected: false },
    { name: "a ruleset against force pushes only", existing: { rulesets: [{ ...PROTECTING, rules: [{ type: "non_fast_forward" }] }] }, expected: false },
    { name: "branch protection, administrators included", existing: { classic: { enforce_admins: on, allow_force_pushes: off, allow_deletions: off } }, expected: true },
    { name: "branch protection without administrators", existing: { classic: { enforce_admins: off, allow_force_pushes: off, allow_deletions: off } }, expected: false },
    { name: "branch protection allowing force pushes", existing: { classic: { enforce_admins: on, allow_force_pushes: on, allow_deletions: off } }, expected: false },
    { name: "branch protection allowing deletion", existing: { classic: { enforce_admins: on, allow_force_pushes: off, allow_deletions: on } }, expected: false },
    { name: "nothing", existing: {}, expected: false },
  ])("$name: $expected", async ({ existing, expected }) => {
    github.add({ owner: "acme", name: "site", ...existing });
    expect(await isProtected()).toBe(expected);
  });

  test("a ruleset that isn't enforced protects nothing, even if GitHub lists its rules", async () => {
    github.listsInactiveRules = true;
    github.add({ owner: "acme", name: "site", rulesets: [{ ...PROTECTING, enforcement: "evaluate" }] });
    expect(await isProtected()).toBe(false);
  });

  test("a private repository on the free plan isn't, whatever it has", async () => {
    github.add({ owner: "freebies", name: "site", visibility: "private", rulesets: [PROTECTING] });
    const answer = await ask(system.resources.repository.get({ token, immutableIds, id: "freebies/site" }));
    expect(answer.status === "found" ? answer.resource.protected : answer).toBe(false);
  });
});

describe("repositories.get, list, update and remove", () => {
  test("a renamed repository's old name is missing, and no redirect is followed with the token", async () => {
    github.add({ owner: "acme", name: "new" });
    github.renamed.set("acme/site", "acme/new");
    expect(await ask(system.resources.repository.get({ token, immutableIds, id: "acme/site" }))).toEqual({ status: "missing" });
    expect(github.requests("GET")).toEqual(["/repos/acme/site"]);
  });

  test("a name GitHub answers with another repository is missing, and that one isn't changed", async () => {
    github.answeredAs.set("acme/site", github.add({ owner: "acme", name: "other" }));
    expect(await ask(system.resources.repository.get({ token, immutableIds, id: "acme/site" }))).toEqual({ status: "missing" });
    expect(await ask(system.resources.repository.update({ token, immutableIds, id: "acme/site", changes: { name: "x" } }))).toEqual({ status: "missing" });
    expect(github.requests("PATCH")).toEqual([]);
  });

  test("an id that isn't owner/name is missing, and GitHub isn't asked", async () => {
    for (const id of ["acme", "acme/site/x", "acme/..", "../site", "acme/%2e%2e", "", "/", "acme/"]) {
      expect(await ask(system.resources.repository.get({ token, immutableIds, id }))).toEqual({ status: "missing" });
    }
    expect(github.seen).toEqual([]);
  });

  test("lists every page", async () => {
    for (let index = 0; index < 101; index += 1) github.add({ owner: "acme", name: `r${index}` });
    expect((await ask(system.resources.repository.list({ token, immutableIds, parent: { organization: "acme" } }))).length).toBe(101);
  });

  test("a refusal that isn't the plan's is a failure, never read as unprotected", async () => {
    github.add({ owner: "acme", name: "site" });
    const original = github.rulesetRefusal;
    expect(original).toBeNull();
    const limited = new FakeGitHub();
    limited.add({ owner: "acme", name: "site" });
    (limited as any).repository = (_method: string, _repository: unknown, rest: ReadonlyArray<string>) =>
      rest.length === 0 ? Response.json((limited as any).json(limited.repositories[0])) : Response.json({ message: "API rate limit exceeded" }, { status: 403 });
    const other = gitHubSystem(() => ({ api: limited.address, web: limited.address }));
    expect(await failure(other.resources.repository.get({ token, immutableIds, id: "acme/site" }))).toContain("rate limit");
    limited.stop();
  });

  test("renames, and answers the new id", async () => {
    github.add({ owner: "acme", name: "site" });
    const answer = await ask(system.resources.repository.update({ token, immutableIds, id: "acme/site", changes: { name: "Pages" } }));
    expect(answer.status === "ready" ? answer.resource.id : answer).toBe("acme/pages");
  });

  test("protects when asked", async () => {
    github.add({ owner: "acme", name: "site" });
    const answer = await ask(system.resources.repository.update({ token, immutableIds, id: "acme/site", changes: { protected: true } }));
    expect(answer.status === "ready" ? answer.resource.protected : answer).toBe(true);
  });

  test("refuses to make private what the free plan would stop protecting, changing nothing", async () => {
    github.add({ owner: "freebies", name: "site", rulesets: [PROTECTING] });
    expect((await ask(system.resources.repository.update({ token, immutableIds, id: "freebies/site", changes: { visibility: "private" } }))).status).toBe("refused");
    expect(github.requests("PATCH")).toEqual([]);
  });

  test("deleting is a person's, and nothing is sent that deletes", async () => {
    github.add({ owner: "acme", name: "site" });
    expect(await ask(system.resources.repository.remove({ token, immutableIds, id: "acme/site" }))).toMatchObject({ status: "personNeeded", url: "https://github.com/acme/site/settings" });
    expect(github.requests("DELETE")).toEqual([]);
    expect(await ask(system.resources.repository.remove({ token, immutableIds, id: "acme/gone" }))).toEqual({ status: "missing" });
  });
});

describe("repositories.archiveLink", () => {
  const link = (ref: string, id = "acme/site") => ask(system.resources.repository.archiveLink({ token, immutableIds, id, ref }));

  test("answers the address GitHub redirects to, without requesting it, good for five minutes", async () => {
    github.add({ owner: "acme", name: "site" });
    const before = Date.now();
    const answer = await link("refs/heads/main");
    if (answer.status !== "issued") throw new Error(JSON.stringify(answer));
    expect(answer.url).toBe("https://codeload.github.com/acme/site/legacy.tar.gz/refs/heads/main?token=ARCHIVE");
    expect(answer.expiresAt).toBeGreaterThanOrEqual(before + 300_000);
    expect(answer.expiresAt).toBeLessThanOrEqual(Date.now() + 300_000);
    expect(github.seen.length).toBe(1);
    expect(answer.url).not.toContain("good-token");
  });

  test("a public repository's link has no end", async () => {
    github.add({ owner: "acme", name: "site" });
    github.archiveLocation = (owner, name, ref) => `https://codeload.github.com/${owner}/${name}/legacy.tar.gz/${ref}`;
    expect(await link("main")).toEqual({ status: "issued", url: "https://codeload.github.com/acme/site/legacy.tar.gz/main", expiresAt: null });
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
    expect(await failure(system.resources.repository.archiveLink({ token, immutableIds, id: "acme/site", ref }))).toContain("branch, tag or whole commit hash");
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

test("resource operations refuse a pin even when it matches the repository now", async () => {
  const { id } = github.add({ owner: "acme", name: "site" });
  const pinned = { token, immutableIds: [String(id)] };
  const repo = { ...pinned, id: "acme/site" };
  const org = { ...pinned, id: "acme" };
  const { organization, repository } = system.resources;
  for (const operation of [
    organization.create({ ...pinned, spec: { name: "acme" } }),
    organization.get(org),
    organization.list(pinned),
    organization.update(org),
    organization.remove(org),
    repository.create({ ...pinned, spec }),
    repository.get(repo),
    repository.list({ ...pinned, parent: { organization: "acme" } }),
    repository.update({ ...repo, changes: { protected: true, visibility: "private", name: "new-name" } }),
    repository.remove(repo),
    repository.archiveLink({ ...repo, ref: "main" }),
  ]) {
    expect(await failure(operation)).toContain("immutable ID grant");
  }
  expect(github.seen).toEqual([]);
});

test("an empty pin set grants no resource access", async () => {
  expect(await failure(system.resources.repository.get({ token, id: "acme/site", immutableIds: [] }))).toContain("immutable ID grant");
  expect(github.seen).toEqual([]);
});

test("the secrets are the access token and the refresh token, and never an empty text", () => {
  expect(system.secretsOf(system.tokenOf(JSON.stringify({ accessToken: "a", refreshToken: "r" })))).toEqual(["a", "r"]);
  expect(system.secretsOf(system.tokenOf(JSON.stringify({ accessToken: "a", refreshToken: null })))).toEqual(["a"]);
  expect(system.secretsOf(system.tokenOf("not a credential"))).toEqual([]);
});

describe("organizations", () => {
  test("creating one is a person's, and one that exists is answered", async () => {
    expect(await ask(system.resources.organization.create({ token, immutableIds, spec: { name: "new-one" } }))).toMatchObject({ status: "personNeeded", url: "https://github.com/account/organizations/new" });
    expect(await ask(system.resources.organization.create({ token, immutableIds, spec: { name: "Acme" } }))).toMatchObject({ status: "ready", resource: { id: "acme" } });
    expect(github.requests("POST")).toEqual([]);
  });

  test("get, update and list read them", async () => {
    expect(await ask(system.resources.organization.get({ token, immutableIds, id: "acme" }))).toMatchObject({ status: "found" });
    expect(await ask(system.resources.organization.get({ token, immutableIds, id: "nobody" }))).toEqual({ status: "missing" });
    expect(await ask(system.resources.organization.update({ token, immutableIds, id: "acme" }))).toMatchObject({ status: "ready" });
    expect((await ask(system.resources.organization.list({ token, immutableIds }))).map(({ id }) => id)).toEqual(["acme", "freebies", "quiet"]);
  });

  test("deleting one is a person's", async () => {
    expect(await ask(system.resources.organization.remove({ token, immutableIds, id: "acme" }))).toMatchObject({ status: "personNeeded", url: "https://github.com/organizations/acme/settings/profile" });
    expect(github.requests("DELETE")).toEqual([]);
  });
});
