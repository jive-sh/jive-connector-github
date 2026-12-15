import { afterEach, beforeEach, expect, test } from "bun:test";
import { convexTest, type TestConvex } from "convex-test";
import { actionGeneric, makeFunctionReference } from "convex/server";
import { gitHost, type GitHostKeyAuthority } from "jive-abstract-resource-provider-git-host";
import schema from "../src/component/schema";
import { gitHubConnectionHooks } from "../src/git-host/connection";
import { CODE, FakeGitHub, REDIRECT, VERIFIER } from "./fake-github";

const caller = { holder: "account:owner", organization: "acme" };
const pin = { repositoryImmutableId: "1000", ownerImmutableId: "84" };
const repository = { resourceType: "repository", instance: "acme/site", permission: "read", immutableId: pin.repositoryImmutableId };
const blob = btoa("\x00\x00\x00\x0bssh-ed25519\x00\x00\x00\x20" + "a".repeat(32));
const key = "ssh-ed25519 " + blob;
const keys = "/user/keys";
const signing = "/user/ssh_signing_keys";
const writeScopes = "repo, write:public_key, write:ssh_signing_key";
const profile = { login: "Person", id: 42, name: "Māría 李", email: "person@example.test" };
const hooks = gitHost.connectionHooks;
let connection: string;
let github: FakeGitHub;
let t: TestConvex<typeof schema>;
let authority: GitHostKeyAuthority | undefined;

// Only this isolated fixture mounts the proposed hooks. No production route accepts a public key.
const modules = {
  "/convex/_generated/api.js": async () => ({}),
  "/convex/connection.ts": () => import("../src/component/connection"),
  "/convex/fixture.ts": async () => ({
    commitIdentity: actionGeneric({
      args: hooks.commitIdentity.args.fields, returns: hooks.commitIdentity.returns,
      handler: (ctx, input) => gitHubConnectionHooks({ ctx, authority }).commitIdentity(input),
    }),
    ensureOrganizationSshKey: actionGeneric({
      args: hooks.ensureOrganizationSshKey.args.fields, returns: hooks.ensureOrganizationSshKey.returns,
      handler: (ctx, input) => gitHubConnectionHooks({ ctx, authority }).ensureOrganizationSshKey(input),
    }),
  }),
};
const original = new Map(["CONNECTION_KEY", "GITHUB_API_URL", "GITHUB_WEB_URL"].map((name) => [name, process.env[name]]));
const run = (name: string, args: Record<string, unknown>) => t.action(makeFunctionReference<"action">(name), args);
const read = () => run("fixture:commitIdentity", { caller, connection, id: "Acme/Site", pin });
const ensure = () => run("fixture:ensureOrganizationSshKey", { caller, connection });
const grant = (grants: Array<typeof repository>) => t.mutation(makeFunctionReference<"mutation">("connection:allow"), {
  ...caller, connection, grants,
});
const approved = { status: "authorized", accountId: "42", publicKey: key + " jive.sh" } as const;
const account = (scopes: string) => Response.json({ id: 42, login: "Person" }, { headers: { "X-OAuth-Scopes": scopes } });
const notFound = () => new Response(null, { status: 404 });

beforeEach(async () => {
  github = new FakeGitHub();
  if (new URL(github.address).hostname !== "127.0.0.1") throw new Error("Expected an isolated GitHub fixture");
  process.env["CONNECTION_KEY"] = "1:" + btoa("k".repeat(32));
  process.env["GITHUB_API_URL"] = github.address;
  process.env["GITHUB_WEB_URL"] = github.address;
  t = convexTest(schema, modules);
  github.grantedScope = "repo";
  const answer = await run("connection:connectShared", {
    owner: "owner", uses: [{ organization: caller.organization, reach: ["acme"] }, { organization: "other", reach: ["elsewhere"] }],
    requested: [{ provider: "git-host", resourceType: "repository" }],
    blob: JSON.stringify({ code: CODE, codeVerifier: VERIFIER, redirectUri: REDIRECT }),
  });
  expect(answer.status).toBe("connected");
  connection = answer.connection;
  github.add({ owner: "acme", name: "site" });
  github.seen = [];
  authority = {
    async organizationSshKey(input) {
      return input.connection === connection && input.caller.holder === caller.holder && input.caller.organization === caller.organization
        ? approved : { status: "authorizationRequired" };
    },
  };
  github.accountRequest = ({ url }) => {
    if (url.pathname === "/user") return account("repo");
    return url.pathname === "/user/42" ? Response.json(profile) : notFound();
  };
});
afterEach(() => {
  github.stop();
  for (const [name, value] of original) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

test("checks the current holder, organization, reach, read permission and repository pin before returning the public author", async () => {
  expect(await read()).toEqual({ status: "authorizationRequired" });
  await grant([{ ...repository, permission: "administer" }]);
  expect(await read()).toEqual({ status: "authorizationRequired" });
  await grant([{ ...repository, immutableId: "1001" }]);
  expect(await read()).toEqual({ status: "authorizationRequired" });
  await grant([{ ...repository, instance: "elsewhere/site" }]);
  expect(await run("fixture:commitIdentity", { connection, caller, id: "elsewhere/site", pin })).toEqual({ status: "authorizationRequired" });
  await grant([repository]);
  for (const wrong of [{ ...caller, organization: "other" }, { ...caller, holder: "account:other" }]) {
    expect(await run("fixture:commitIdentity", { connection, caller: wrong, id: repository.instance, pin })).toEqual({ status: "authorizationRequired" });
  }
  expect(github.seen).toEqual([]);
  expect(await read()).toEqual({ status: "found", gitIdentity: { name: profile.name, email: profile.email } });
  await grant([]);
  expect(await read()).toEqual({ status: "authorizationRequired" });
  expect(github.requests("GET")).toEqual(["/user", "/repos/Acme/Site", "/user/42"]);
  expect(github.requests("POST")).toEqual([]);
});

test("withholds a completed profile lookup if the read grant was revoked during the request", async () => {
  await grant([repository]);
  github.accountRequest = async ({ url }) => {
    if (url.pathname === "/user") return account("repo");
    await grant([]);
    return Response.json(profile);
  };
  expect(await read()).toEqual({ status: "authorizationRequired" });
  expect(github.requests("GET")).toContain("/user/42");
});

test.each([
  { name: "expired credential", patch: { expiresAt: 0 } },
  { name: "disabled repository", patch: { resources: [{ provider: "static-site-host", resourceType: "site" }] } },
])("refuses both hooks before opening a connection with this condition — $name", async ({ patch }) => {
  await grant([repository]);
  await t.run(async ({ db }) => {
    const stored = await db.query("connections").unique();
    if (!stored) throw new Error("Expected a connected account");
    await db.patch(stored._id, patch);
  });
  expect(await read()).toEqual({ status: "authorizationRequired" });
  expect(await ensure()).toEqual({ status: "authorizationRequired" });
  expect(github.seen).toEqual([]);
});

test("disconnecting one organization removes access through both hooks even while the account is still shared", async () => {
  await grant([repository]);
  expect(await run("connection:disconnect", { connection, organization: caller.organization })).toMatchObject({ status: "disconnected" });
  expect(await read()).toEqual({ status: "authorizationRequired" });
  expect(await ensure()).toEqual({ status: "authorizationRequired" });
  expect(github.seen).toEqual([]);
});

test.each([
  { name: "replacement", change: { id: 1001 } },
  { name: "transfer", change: { owner: { id: 85, login: "acme" } } },
  { name: "rename", change: { full_name: "acme/other" } },
  { name: "different owner login", change: { owner: { id: 84, login: "other" } } },
])("withholds the identity after a repository $name", async ({ change }) => {
  await grant([repository]);
  github.repositoryLookup = () => Response.json({
    id: 1000, name: "site", full_name: "acme/site", owner: { id: 84, login: "acme" }, ...change,
  });
  expect(await read()).toEqual({ status: "missing" });
  expect(github.requests("GET")).not.toContain("/user/42");
});

test.each([
  { name: "permanent move to a repository ID", code: 301, path: "/repositories/1000", status: "missing" },
  { name: "temporary redirect", code: 307, path: "/repositories/1000", status: "refused" },
  { name: "unrecognized redirect", code: 301, path: "/repos/other/site", status: "refused" },
])("does not follow a $name or request the author at the destination", async ({ code, path, status }) => {
  await grant([repository]);
  github.repositoryLookup = () => new Response(null, { status: code, headers: { Location: github.address + path } });
  expect(await read()).toMatchObject({ status });
  expect(github.requests("GET")).toEqual(["/user", "/repos/Acme/Site"]);
});

test.each([
  { name: "hidden email", change: { email: null } },
  { name: "missing name", change: { name: null } },
  { name: "ambiguous address", change: { email: "a@b@c" } },
  { name: "control character", change: { name: "Person\nOther" } },
])("does not infer a Git identity for a $name", async ({ change }) => {
  await grant([repository]);
  github.accountRequest = ({ url }) => url.pathname === "/user" ? account("repo") : Response.json({ ...profile, ...change });
  expect(await read()).toEqual({ status: "identityUnavailable" });
});

test("refuses another account and keeps credentials out of profile and error responses", async () => {
  await grant([repository]);
  github.accountRequest = () => Response.json({ ...profile, id: 43 });
  expect(await read()).toEqual({ status: "accountMismatch" });
  expect(await ensure()).toEqual({ status: "accountMismatch" });
  github.accountRequest = ({ url }) => url.pathname === "/user" ? account("repo") : Response.json({ ...profile, id: 43 });
  expect(await read()).toEqual({ status: "accountMismatch" });
  github.accountRequest = ({ url }) => url.pathname === "/user" ? account("repo") : Response.json({ ...profile, name: "issued-token-1" });
  expect(await read()).toMatchObject({ status: "refused" });
  github.accountRequest = () => Response.json({ message: "refresh-token-1" }, { status: 500 });
  const failed = await read();
  expect(failed.status).toBe("refused");
  expect(JSON.stringify(failed)).not.toContain("token-1");
});

test("an absent or failing key authority cannot authorize writes or prevent a permitted author lookup", async () => {
  await grant([repository]);
  authority = undefined;
  expect(await ensure()).toEqual({ status: "authorizationRequired" });
  authority = { organizationSshKey() { throw new Error("private approval details"); } };
  expect(await ensure()).toEqual({ status: "authorizationRequired" });
  authority = { async organizationSshKey() { return { ...approved, accountId: "43" }; } };
  expect(await ensure()).toEqual({ status: "authorizationRequired" });
  expect(github.seen).toEqual([]);
  expect(await read()).toMatchObject({ status: "found" });
});

test("a repository grant never supplies key consent or extra OAuth scopes", async () => {
  await grant([repository]);
  expect(await run("fixture:ensureOrganizationSshKey", { connection, caller: { ...caller, holder: "other" } })).toEqual({ status: "authorizationRequired" });
  expect(github.seen).toEqual([]);
  expect(await ensure()).toEqual({ status: "authorizationRequired", purpose: "authentication" });
  expect(github.requests("GET")).toEqual(["/user"]);
  expect(github.requests("POST")).toEqual([]);
});

test("read scopes suffice only for keys already registered for both purposes", async () => {
  let registered = true;
  github.accountRequest = ({ url }) => {
    if (url.pathname === "/user") return account("read:public_key, read:ssh_signing_key");
    return Response.json(registered || url.pathname === keys ? [{ key: blob }] : []);
  };
  expect(await ensure()).toEqual({ status: "ready" });
  registered = false;
  expect(await ensure()).toEqual({ status: "authorizationRequired", purpose: "signing" });
  expect(github.requests("POST")).toEqual([]);
});

test("missing signing authorization prevents a partial registration even with authentication write access", async () => {
  github.accountRequest = ({ url }) => url.pathname === "/user" ? account("write:public_key") : Response.json([]);
  expect(await ensure()).toEqual({ status: "authorizationRequired", purpose: "signing" });
  expect(github.requests("POST")).toEqual([]);
});

test("losing write access during lookup prevents creation", async () => {
  let writable = true;
  github.accountRequest = ({ url }) => {
    if (url.pathname === "/user") return account(writable ? writeScopes : "repo");
    if (url.pathname === signing) writable = false;
    return Response.json([]);
  };
  expect(await ensure()).toEqual({ status: "authorizationRequired", purpose: "authentication" });
  expect(github.requests("POST")).toEqual([]);
});

test("titles both registrations with each Jive organization and leaves existing keys and titles alone on replay", async () => {
  const other = "ssh-ed25519 " + btoa("\x00\x00\x00\x0bssh-ed25519\x00\x00\x00\x20" + "b".repeat(32));
  authority = {
    async organizationSshKey(input) {
      if (input.connection !== connection || input.caller.holder !== caller.holder) return { status: "authorizationRequired" };
      if (input.caller.organization === "acme") return approved;
      if (input.caller.organization === "other") return { ...approved, publicKey: other + " jive.sh" };
      return { status: "authorizationRequired" };
    },
  };
  const registered: Array<{ path: string; body: { key: string; title: string } }> = [];
  github.accountRequest = ({ method, url, body }) => {
    if (url.pathname === "/user") return account(writeScopes);
    if (url.pathname !== keys && url.pathname !== signing) return notFound();
    if (method === "POST") {
      const entry = JSON.parse(body);
      registered.push({ path: url.pathname, body: entry });
      return Response.json(entry, { status: 201 });
    }
    if (url.searchParams.get("page") === "1") return Response.json(Array.from({ length: 100 }, () => ({ key: "another" })));
    return Response.json(registered.filter(({ path }) => path === url.pathname)
      .map(({ body }) => ({ key: body.key + " different-comment", title: "Existing custom title" })));
  };
  const ensureOther = () => run("fixture:ensureOrganizationSshKey", { connection, caller: { ...caller, organization: "other" } });
  for (const register of [ensure, ensureOther, ensure, ensureOther]) expect(await register()).toEqual({ status: "ready" });
  expect(registered).toEqual([
    { path: keys, body: { key, title: "Jive - acme" } },
    { path: signing, body: { key, title: "Jive - acme" } },
    { path: keys, body: { key: other, title: "Jive - other" } },
    { path: signing, body: { key: other, title: "Jive - other" } },
  ]);
  expect(github.requests("POST")).toEqual([keys, signing, keys, signing]);
  expect(github.requests("PATCH")).toEqual([]);
  expect(github.requests("DELETE")).toEqual([]);
});

test("a retry after GitHub refused the signing key only creates the missing registration", async () => {
  const registered = new Set<string>();
  let refuseSigning = true;
  github.accountRequest = ({ method, url }) => {
    if (url.pathname === "/user") return account(writeScopes);
    if (method === "GET") return Response.json(registered.has(url.pathname) ? [{ key }] : []);
    if (url.pathname === signing && refuseSigning) return new Response(null, { status: 403 });
    registered.add(url.pathname);
    return Response.json({ key }, { status: 201 });
  };
  expect(await ensure()).toEqual({ status: "authorizationRequired", purpose: "signing" });
  expect(github.requests("POST")).toEqual([keys, signing]);
  refuseSigning = false;
  expect(await ensure()).toEqual({ status: "ready" });
  expect(github.requests("POST")).toEqual([keys, signing, signing]);
  expect(github.requests("DELETE")).toEqual([]);
});

test("does not report success or write the second registration without confirming the first", async () => {
  github.accountRequest = ({ method, url }) => {
    if (url.pathname === "/user") return account(writeScopes);
    return method === "GET" ? Response.json([]) : Response.json({ key }, { status: 201 });
  };
  expect(await ensure()).toEqual({ status: "unconfirmed", purpose: "authentication" });
  expect(github.requests("POST")).toEqual([keys]);
});

test.each([
  { name: "a competing registration for this account", present: true, body: { message: "Validation Failed" }, expected: { status: "ready" } },
  { name: "another account's key", present: false, body: { errors: [{ code: "already_exists", field: "key" }] }, expected: { status: "conflict", purpose: "authentication" } },
  { name: "an explicit key-in-use error", present: false, body: { errors: [{ code: "custom", field: "key", message: "Key is already in use" }] }, expected: { status: "conflict", purpose: "authentication" } },
  { name: "an ambiguous validation failure", present: false, body: { message: "Validation Failed" }, expected: { status: "unconfirmed", purpose: "authentication" } },
])("rechecks a 422 for $name without deleting or replacing any key", async ({ present, body, expected }) => {
  let attempted = false;
  github.accountRequest = ({ method, url }) => {
    if (url.pathname === "/user") return account(writeScopes);
    if (method === "POST") {
      attempted = true;
      return Response.json(body, { status: 422 });
    }
    return Response.json(url.pathname === signing || (attempted && present) ? [{ key }] : []);
  };
  expect(await ensure()).toEqual(expected);
  expect(github.requests("POST")).toEqual([keys]);
  expect(github.requests("DELETE")).toEqual([]);
});

test("rechecks the organization's current key and consent immediately before writing", async () => {
  let changed = false;
  authority = { async organizationSshKey() { return changed ? { ...approved, publicKey: "different" } : approved; } };
  github.accountRequest = ({ url }) => {
    if (url.pathname === "/user") return account(writeScopes);
    if (url.pathname === signing) changed = true;
    return Response.json([]);
  };
  expect(await ensure()).toEqual({ status: "authorizationRequired" });
  expect(github.requests("POST")).toEqual([]);
});

test("refuses a multiline key from the trusted source without contacting GitHub", async () => {
  authority = { async organizationSshKey() { return { ...approved, publicKey: key + "\n" + key }; } };
  expect(await ensure()).toEqual({ status: "invalidPublicKey" });
  expect(github.seen).toEqual([]);
});
