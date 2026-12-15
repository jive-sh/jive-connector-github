import type { FunctionHandle } from "convex/server";
import { v } from "convex/values";
import { refused } from "jive-abstract-connector";
import type { Evidence } from "../git-host/organization-ssh-key";
import { gitHost, type GitHostConnectionHooks, type GitHostKeyAuthority } from "jive-abstract-resource-provider-git-host";
import { gitHubConnectionHooks } from "../git-host/connection";
import { api } from "./_generated/api";
import { action } from "./_generated/server";
import { connector, github } from "./connector";

export const { status, forOrganization, types, forget, allow, issue, sealedOf, beginRefresh, releaseRefresh, reseal, offers, exportSealed } = connector.connection;
export const store: typeof connector.connection.store = connector.connection.store;
export const ofOrganization: typeof connector.connection.ofOrganization = connector.connection.ofOrganization;
export const activateAdditionalAccounts: typeof connector.connection.activateAdditionalAccounts = connector.connection.activateAdditionalAccounts;
export const additionalAccountsActive: typeof connector.connection.additionalAccountsActive = connector.connection.additionalAccountsActive;
export const connect: typeof connector.connection.connect = connector.connection.connect;
export const reconnect: typeof connector.connection.reconnect = connector.connection.reconnect;
export const connectShared: typeof connector.connection.connectShared = connector.connection.connectShared;
export const disconnect: typeof connector.connection.disconnect = connector.connection.disconnect;
export const authorized: typeof connector.connection.authorized = connector.connection.authorized;
export const request: typeof connector.connection.request = connector.connection.request;
export const importSealed: typeof connector.connection.importSealed = connector.connection.importSealed;

const hooks = gitHost.connectionHooks;
export const checkoutTree = action({
  args: hooks.checkoutTree.args.fields,
  returns: hooks.checkoutTree.returns,
  handler: (ctx, args): ReturnType<GitHostConnectionHooks["checkoutTree"]> => gitHubConnectionHooks({ ctx }).checkoutTree(args),
});

export const commitIdentity = action({
  args: hooks.commitIdentity.args.fields,
  returns: hooks.commitIdentity.returns,
  handler: (ctx, args): ReturnType<GitHostConnectionHooks["commitIdentity"]> => gitHubConnectionHooks({ ctx }).commitIdentity(args),
});

type Lookup = FunctionHandle<"query", {}, { publicKey: string; organizationId: string } | null>;
const registrationResult = v.union(
  v.object({ status: v.literal("registered"), accountId: v.string(), organizationId: v.string(), publicKey: v.string() }),
  v.object({ status: v.literal("authorizationRequired") }), refused,
);
export const organizationSshRegistration = action({
  args: { ...hooks.commitIdentity.args.fields, lookup: v.string() },
  returns: registrationResult,
  handler: async (ctx, { caller, connection, id, pin, lookup }): Promise<Evidence | { status: "refused"; reason: string }> => {
    const denied = { status: "authorizationRequired" } as const;
    const key = await ctx.runQuery(lookup as Lookup, {}).catch(() => null);
    if (!key) return denied;
    const { resourceType, requires } = hooks.commitIdentity;
    const result = await connector.useProviderConnection({
      ctx, caller, connection, resourceType, returns: registrationResult,
      access: { kind: "resource", id, immutableId: pin.repositoryImmutableId, permission: requires },
      run: (account) => github.organizationSshRegistration({ ...account, id, pin, publicKey: key.publicKey, organizationId: key.organizationId }),
    });
    if (result.status !== "registered") return result;
    const latest = await ctx.runQuery(lookup as Lookup, {}).catch(() => null);
    return latest?.organizationId === result.organizationId && latest.publicKey === result.publicKey ? result : denied;
  },
});

type Approval = Awaited<ReturnType<GitHostKeyAuthority["organizationSshKey"]>>;
type Authority = FunctionHandle<"action", {
  proof: { sealed: string; keyVersion: number }; connection: string; caller: { holder: string; organization: string };
  requestId: string; attempt: string;
}, Approval>;

/** Component-only entry point. The organization installs a callback for this poll. No key arrives in the arguments. */
export const ensureOrganizationSshKey = action({
  args: {
    ...hooks.ensureOrganizationSshKey.args.fields, requestId: v.string(), attempt: v.string(),
    authority: v.string(), proof: v.object({ sealed: v.string(), keyVersion: v.number() }),
  },
  returns: hooks.ensureOrganizationSshKey.returns,
  handler: async (ctx, { connection, caller, requestId, attempt, authority, proof }): ReturnType<GitHostConnectionHooks["ensureOrganizationSshKey"]> => {
    const denied = { status: "authorizationRequired" } as const;
    if (!caller.holder.startsWith("account:") || !authority || !proof.sealed) return denied;
    const owner = caller.holder.slice("account:".length);
    const target = { connection, organization: caller.organization };
    const initial = await ctx.runQuery(api.connection.exportSealed, target);
    if (!initial) return denied;
    const guarded = gitHubConnectionHooks({
      ctx, registrationAttempt: attempt,
      authority: {
        async organizationSshKey(): Promise<Approval> {
          const result = await ctx.runAction(authority as Authority, { proof, caller, connection, requestId, attempt });
          if (result.status !== "authorized" || result.accountId !== initial.account.id) return denied;
          const consent = await ctx.runQuery(api.deviceSignIn.registration, {
            owner, organization: caller.organization, requestId, connection,
          });
          if (consent.status !== "requested" || consent.attempt !== attempt || consent.expiresAt <= Date.now()) return denied;
          if (consent.replacing !== undefined && (consent.replacing.connection !== connection ||
              consent.replacing.accountId !== result.accountId)) return denied;
          const live = await ctx.runQuery(api.connection.exportSealed, target);
          return live?.sealed === initial.sealed && live.keyVersion === initial.keyVersion &&
            live.account.id === result.accountId && live.resources.some((one) => one.provider === gitHost.kind &&
              one.resourceType === hooks.ensureOrganizationSshKey.resourceType) &&
            (live.expiresAt === null || live.expiresAt > Date.now()) ? result : denied;
        },
      },
    });
    return await guarded.ensureOrganizationSshKey({ connection, caller });
  },
});
