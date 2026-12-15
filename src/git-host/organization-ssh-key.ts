import { Option, Schema, type Effect } from "effect";
import type { GitHostConnectionHooks } from "jive-abstract-resource-provider-git-host";
import { decoded } from "../component/github/answers";
import type { GitHubFailure } from "../component/github/failure";
import { GitHubHttp } from "../component/github/http/interface";
import { MOST_PAGES, PER_PAGE } from "../component/github/pages";
import { connectedAccount, type ConnectedAccount } from "./account";
import { pinnedRepository, type CommitIdentityRequest } from "./commit-identity";

type Outcome = Awaited<ReturnType<GitHostConnectionHooks["ensureOrganizationSshKey"]>>;
export type KeyRequest = ConnectedAccount & { readonly publicKey: string; readonly organization: string };
const registrations = [
  { purpose: "authentication", endpoint: "keys", scope: "public_key" },
  { purpose: "signing", endpoint: "ssh_signing_keys", scope: "ssh_signing_key" },
] as const;
type Registration = typeof registrations[number];
const Keys = Schema.fromJsonString(Schema.Array(Schema.Struct({ key: Schema.NonEmptyString })));
const ValidationFailure = Schema.fromJsonString(Schema.Struct({
  message: Schema.optionalKey(Schema.String),
  errors: Schema.optionalKey(Schema.Array(Schema.Struct({
    field: Schema.String, code: Schema.String, message: Schema.optionalKey(Schema.String),
  }))),
}));

/** The organization's OpenSSH Ed25519 blob is two SSH strings (RFC 8709). Comments never reach GitHub. */
function organizationKey(line: string): Option.Option<string> {
  const blob = /^ssh-ed25519[ \t]+([A-Za-z0-9+/]{68})(?:[ \t]+[^\r\n\0]*)?$/.exec(line)?.[1];
  if (blob === undefined) return Option.none();
  const bytes = Schema.decodeUnknownOption(Schema.Uint8ArrayFromBase64)(blob);
  const header = "\x00\x00\x00\x0bssh-ed25519\x00\x00\x00\x20";
  if (Option.isNone(bytes) || bytes.value.length !== header.length + 32 ||
      String.fromCharCode(...bytes.value.subarray(0, header.length)) !== header) return Option.none();
  return Option.some(blob);
}

function keyInUse(text: string): boolean {
  const failure = Schema.decodeUnknownOption(ValidationFailure)(text);
  if (Option.isNone(failure)) return false;
  const inUse = /^key (?:is )?already in use\.?$/i;
  return inUse.test(failure.value.message ?? "") || failure.value.errors?.some((error) =>
    error.field === "key" && (error.code === "already_exists" || inUse.test(error.message ?? ""))) === true;
}

type Check = ConnectedAccount & { readonly blob: string; readonly registration: Registration };
type Presence = { status: "present" } | { status: "absent" } | Exclude<Outcome, { status: "ready" }>;

function* presence({ token, current, blob, registration }: Check): Effect.fn.Return<Presence, GitHubFailure, GitHubHttp> {
  const { endpoint, purpose } = registration;
  const http = yield* GitHubHttp;
  for (let page = 1; page <= MOST_PAGES; page += 1) {
    if (!(yield* current)) return { status: "authorizationRequired", purpose };
    const answer = yield* http.api({
      token, method: "GET", path: ["user", endpoint], query: { per_page: String(PER_PAGE), page: String(page) },
    });
    if (answer.status === 401 || answer.status === 403) return { status: "authorizationRequired", purpose };
    if (answer.status !== 200) return { status: "unconfirmed", purpose };
    const keys = yield* decoded({ schema: Keys, answer, doing: "checking the organization's SSH key" });
    if (keys.some(({ key }) => key === blob || Option.contains(organizationKey(key), blob))) return { status: "present" };
    if (keys.length < PER_PAGE) return { status: "absent" };
  }
  return { status: "unconfirmed", purpose };
}

export type RegistrationRead = CommitIdentityRequest & { readonly organizationId: string; readonly publicKey: string };
export type Evidence =
  | { status: "registered"; accountId: string; organizationId: string; publicKey: string }
  | { status: "authorizationRequired" };

/** A repository read never enters the key creation path, even when the token has write scopes. */
export function* organizationSshRegistration(input: RegistrationRead): Effect.fn.Return<Evidence, GitHubFailure, GitHubHttp> {
  const denied = { status: "authorizationRequired" } as const;
  const key = organizationKey(input.publicKey);
  if (Option.isNone(key) || !input.organizationId.trim()) return denied;
  const account = yield* pinnedRepository(input);
  if (account.status !== "connected") return denied;
  for (const registration of registrations) {
    if (!account.scopes.includes("write:" + registration.scope) && !account.scopes.includes("read:" + registration.scope)) return denied;
    const found = yield* presence({ ...input, blob: key.value, registration });
    if (found.status !== "present") return denied;
  }
  return { status: "registered", accountId: input.accountId, organizationId: input.organizationId, publicKey: input.publicKey };
}

export function* ensureOrganizationSshKey(input: KeyRequest): Effect.fn.Return<Outcome, GitHubFailure, GitHubHttp> {
  const key = organizationKey(input.publicKey);
  if (Option.isNone(key)) return { status: "invalidPublicKey" };
  const account = yield* connectedAccount(input);
  if (account.status !== "connected") return account;
  const missing: Registration[] = [];
  // Check both purposes before creating either, so a known refusal cannot leave a partial registration.
  for (const registration of registrations) {
    const { scope, purpose } = registration;
    const writable = account.scopes.includes("write:" + scope);
    if (!writable && !account.scopes.includes("read:" + scope)) return { status: "authorizationRequired", purpose };
    const found = yield* presence({ ...input, blob: key.value, registration });
    if (found.status === "present") continue;
    if (found.status !== "absent") return found;
    if (!writable) return { status: "authorizationRequired", purpose };
    missing.push(registration);
  }
  const http = yield* GitHubHttp;
  for (const registration of missing) {
    const { purpose, endpoint, scope } = registration;
    const live = yield* connectedAccount(input);
    if (live.status !== "connected") return live;
    if (!live.scopes.includes("write:" + scope) || !(yield* input.current)) return { status: "authorizationRequired", purpose };
    const answer = yield* http.api({
      token: input.token, method: "POST", path: ["user", endpoint],
      body: { key: "ssh-ed25519 " + key.value, title: `Jive - ${input.organization}` },
    });
    if (answer.status === 401 || answer.status === 403) return { status: "authorizationRequired", purpose };
    if (answer.status !== 201 && answer.status !== 422) return { status: "unconfirmed", purpose };
    // A concurrent registration can give the same 422 as a conflict. Only this account's own listing proves success.
    const confirmed = yield* presence({ ...input, blob: key.value, registration });
    if (confirmed.status === "present") continue;
    if (confirmed.status !== "absent") return confirmed;
    if (answer.status === 422 && keyInUse(answer.text)) return { status: "conflict", purpose };
    return { status: "unconfirmed", purpose };
  }
  return { status: "ready" };
}
