/* eslint-disable */
/**
 * Generated `ComponentApi` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type { FunctionReference } from "convex/server";

/**
 * A utility for referencing a Convex component's exposed API.
 *
 * Useful when expecting a parameter like `components.myComponent`.
 * Usage:
 * ```ts
 * async function myFunction(ctx: QueryCtx, component: ComponentApi) {
 *   return ctx.runQuery(component.someFile.someQuery, { ...args });
 * }
 * ```
 */
export type ComponentApi<Name extends string | undefined = string | undefined> =
  {
    connection: {
      activateAdditionalAccounts: FunctionReference<
        "mutation",
        "internal",
        { organization: string },
        null,
        Name
      >;
      additionalAccountsActive: FunctionReference<
        "query",
        "internal",
        { organization: string },
        boolean,
        Name
      >;
      allow: FunctionReference<
        "mutation",
        "internal",
        {
          connection: string;
          grants: Array<{
            immutableId?: string;
            instance: string;
            permission: string;
            resourceType: string;
          }>;
          holder: string;
          organization: string;
        },
        null,
        Name
      >;
      checkoutTree: FunctionReference<
        "action",
        "internal",
        {
          caller: { holder: string; organization: string };
          commit?: string;
          connection: string;
          id: string;
          pin: { ownerImmutableId: string; repositoryImmutableId: string };
        },
        | {
            commit: string;
            gitlinks: Array<{ commit: string; id: string }>;
            status: "complete";
          }
        | { status: "missing" }
        | { status: "accountMismatch" }
        | { status: "authorizationRequired" }
        | { reason: string; status: "refused" },
        Name
      >;
      commitIdentity: FunctionReference<
        "action",
        "internal",
        {
          caller: { holder: string; organization: string };
          connection: string;
          id: string;
          pin: { ownerImmutableId: string; repositoryImmutableId: string };
        },
        | { gitIdentity: { email: string; name: string }; status: "found" }
        | { status: "identityUnavailable" }
        | { status: "missing" }
        | { status: "accountMismatch" }
        | { status: "authorizationRequired" }
        | { reason: string; status: "refused" },
        Name
      >;
      connect: FunctionReference<
        "action",
        "internal",
        {
          blob: string;
          organization: string;
          reach: Array<string>;
          requested: Array<{ provider: string; resourceType: string }>;
        },
        | {
            account: { id: string; name: string };
            connection: string;
            previousNotEnded?: string;
            status: "connected";
          }
        | { reason: string; status: "refused" },
        Name
      >;
      connectShared: FunctionReference<
        "action",
        "internal",
        {
          blob: string;
          owner: string;
          replacing?: {
            accountId: string;
            connection: string;
            organization: string;
          };
          requested: Array<{ provider: string; resourceType: string }>;
          uses: Array<{ organization: string; reach: Array<string> }>;
        },
        | {
            account: { id: string; name: string };
            connection: string;
            previousNotEnded?: string;
            status: "connected";
          }
        | { reason: string; status: "refused" },
        Name
      >;
      disconnect: FunctionReference<
        "action",
        "internal",
        {
          connection: string;
          forgetUnreadable?: boolean;
          organization: string;
        },
        | { notEnded?: string; status: "disconnected" }
        | { status: "missing" }
        | { reason: string; status: "refused" },
        Name
      >;
      ensureOrganizationSshKey: FunctionReference<
        "action",
        "internal",
        {
          attempt: string;
          authority: string;
          caller: { holder: string; organization: string };
          connection: string;
          proof: { keyVersion: number; sealed: string };
          requestId: string;
        },
        | { status: "ready" }
        | { purpose: "authentication" | "signing"; status: "conflict" }
        | {
            purpose?: "authentication" | "signing";
            status: "authorizationRequired";
          }
        | { status: "invalidPublicKey" }
        | { purpose: "authentication" | "signing"; status: "unconfirmed" }
        | { status: "accountMismatch" }
        | { reason: string; status: "refused" },
        Name
      >;
      exportSealed: FunctionReference<
        "query",
        "internal",
        { connection: string; organization: string },
        {
          account: { id: string; name: string };
          expiresAt: number | null;
          keyVersion: number;
          organization: string;
          reach: Array<string>;
          refreshable: boolean;
          resources: Array<{ provider: string; resourceType: string }>;
          sealed: string;
          system: string;
          uses?: Array<{ organization: string; reach: Array<string> }>;
        } | null,
        Name
      >;
      forOrganization: FunctionReference<
        "query",
        "internal",
        { organization: string },
        Array<{
          account: { id: string; name: string };
          connection: string;
          expiresAt: number | null;
          resources: Array<{ provider: string; resourceType: string }>;
        }>,
        Name
      >;
      importSealed: FunctionReference<
        "action",
        "internal",
        {
          account: { id: string; name: string };
          expiresAt: number | null;
          fromSystem: string;
          keyVersion: number;
          organization: string;
          reach: Array<string>;
          refreshable: boolean;
          resources: Array<{ provider: string; resourceType: string }>;
          sealed: string;
          uses?: Array<{ organization: string; reach: Array<string> }>;
        },
        | {
            account: { id: string; name: string };
            connection: string;
            previousNotEnded?: string;
            status: "connected";
          }
        | { reason: string; status: "refused" },
        Name
      >;
      issue: FunctionReference<
        "action",
        "internal",
        {
          caller: { holder: string; organization: string };
          connection: string;
          grant: {
            immutableId?: string;
            instance: string;
            permission: string;
            resourceType: string;
          };
          job: {
            environment: string | null;
            idToken: string | null;
            repository: { id: string; name: string; owner: string };
            step: "context" | "build" | "deploy";
          };
        },
        | {
            expiresAt: number | null;
            status: "issued";
            variables: Record<string, string>;
          }
        | { reason: string; status: "unavailable" }
        | { reason: string; status: "refused" },
        Name
      >;
      offers: FunctionReference<
        "query",
        "internal",
        {},
        Array<{
          description: string;
          label: string;
          permissions: Array<string>;
          provider: string;
          resourceType: string;
        }>,
        Name
      >;
      ofOrganization: FunctionReference<
        "query",
        "internal",
        { organization: string },
        | { connection: string; status: "connected" }
        | { status: "missing" }
        | { reason: string; status: "refused" },
        Name
      >;
      organizationSshRegistration: FunctionReference<
        "action",
        "internal",
        {
          caller: { holder: string; organization: string };
          connection: string;
          id: string;
          lookup: string;
          pin: { ownerImmutableId: string; repositoryImmutableId: string };
        },
        | {
            accountId: string;
            organizationId: string;
            publicKey: string;
            status: "registered";
          }
        | { status: "authorizationRequired" }
        | { reason: string; status: "refused" },
        Name
      >;
      reconnect: FunctionReference<
        "action",
        "internal",
        {
          blob: string;
          organization: string;
          reach: Array<string>;
          replacing: {
            accountId: string;
            connection: string;
            organization: string;
          };
          requested: Array<{ provider: string; resourceType: string }>;
        },
        | {
            account: { id: string; name: string };
            connection: string;
            previousNotEnded?: string;
            status: "connected";
          }
        | { reason: string; status: "refused" },
        Name
      >;
      request: FunctionReference<
        "query",
        "internal",
        {
          replacing?: { connection: string; organization: string };
          requested: Array<{ provider: string; resourceType: string }>;
        },
        | {
            request: {
              parameters: Record<string, string>;
              scopes: Array<string>;
            };
            status: "ready";
            warning: string;
          }
        | { reason: string; status: "refused" },
        Name
      >;
      status: FunctionReference<
        "query",
        "internal",
        { connection: string; organization: string },
        | {
            account: { id: string; name: string };
            expiresAt: number | null;
            status: "connected";
          }
        | { status: "missing" },
        Name
      >;
      types: FunctionReference<
        "query",
        "internal",
        {},
        Array<{ permissions: Array<string>; provider: string; type: string }>,
        Name
      >;
    };
    deviceSignIn: {
      begin: FunctionReference<
        "action",
        "internal",
        {
          inputs?: Record<string, string>;
          organization: string;
          owner: string;
          requested: Array<{ provider: string; resourceType: string }>;
        },
        | {
            expiresAt: number;
            pollAfterMs: number;
            requestId: string;
            status: "started";
            userCode: string;
            verificationUrl: string;
            verificationUrlComplete?: string;
          }
        | { reason: string; status: "refused" },
        Name
      >;
      diagnostics: FunctionReference<
        "query",
        "internal",
        { organization: string },
        any,
        Name
      >;
      poll: FunctionReference<
        "action",
        "internal",
        {
          organization?: string;
          owner: string;
          requestId: string;
          uses: Array<{ organization: string; reach: Array<string> }>;
        },
        | { pollAfterMs: number; status: "pending" }
        | {
            account: string;
            connectionId?: string;
            previousNotEnded?: string;
            status: "connected";
          }
        | { reason: string; status: "denied" }
        | { status: "expired" }
        | { reason: string; status: "refused" },
        Name
      >;
      present: FunctionReference<
        "query",
        "internal",
        { organization: string; owner: string; requestId: string },
        {
          expiresAt: number;
          pollAfterMs: number;
          requestId: string;
          status: "started";
          userCode: string;
          verificationUrl: string;
          verificationUrlComplete?: string;
        } | null,
        Name
      >;
      registration: FunctionReference<
        "query",
        "internal",
        {
          connection?: string;
          organization: string;
          owner: string;
          requestId: string;
        },
        | { status: "ordinary" }
        | { status: "denied" }
        | {
            attempt: string;
            binding: string;
            expiresAt: number;
            replacing?: { accountId: string; connection: string };
            status: "requested";
          },
        Name
      >;
      start: FunctionReference<
        "action",
        "internal",
        {
          inputs?: Record<string, string>;
          organization: string;
          organizationSshKeyBinding?: string;
          owner: string;
          replacing?: { accountId: string; connection: string };
          requested: Array<{ provider: string; resourceType: string }>;
        },
        | {
            expiresAt: number;
            pollAfterMs: number;
            requestId: string;
            status: "started";
            userCode: string;
            verificationUrl: string;
            verificationUrlComplete?: string;
          }
        | { reason: string; status: "refused" },
        Name
      >;
    };
    organizations: {
      create: FunctionReference<
        "action",
        "internal",
        {
          caller: { holder: string; organization: string };
          connection: string;
          spec: { name: string };
        },
        | {
            resource: { id: string; name: string; url: string };
            status: "ready";
          }
        | { retryAfterSeconds: number; status: "inProgress" }
        | { reason: string; status: "personNeeded"; url: string }
        | {
            passkeyId?: string;
            reason: string;
            rpId: string;
            status: "passkeyApproval";
            url: string;
          }
        | { reason: string; status: "refused" },
        Name
      >;
      get: FunctionReference<
        "action",
        "internal",
        {
          caller: { holder: string; organization: string };
          connection: string;
          id: string;
        },
        | {
            resource: { id: string; name: string; url: string };
            status: "found";
          }
        | { status: "missing" }
        | { code?: "accessDenied"; reason: string; status: "refused" },
        Name
      >;
      list: FunctionReference<
        "action",
        "internal",
        {
          caller: { holder: string; organization: string };
          connection: string;
          parent: {};
        },
        | {
            resources: Array<{ id: string; name: string; url: string }>;
            status: "listed";
          }
        | { reason: string; status: "refused" },
        Name
      >;
      remove: FunctionReference<
        "action",
        "internal",
        {
          caller: { holder: string; organization: string };
          connection: string;
          id: string;
        },
        | { status: "removed" }
        | { status: "missing" }
        | { reason: string; status: "personNeeded"; url: string }
        | { reason: string; status: "refused" },
        Name
      >;
      update: FunctionReference<
        "action",
        "internal",
        {
          caller: { holder: string; organization: string };
          changes: {};
          connection: string;
          id: string;
        },
        | {
            resource: { id: string; name: string; url: string };
            status: "ready";
          }
        | { retryAfterSeconds: number; status: "inProgress" }
        | { reason: string; status: "personNeeded"; url: string }
        | {
            passkeyId?: string;
            reason: string;
            rpId: string;
            status: "passkeyApproval";
            url: string;
          }
        | { reason: string; status: "refused" }
        | { status: "missing" },
        Name
      >;
    };
    repositories: {
      archiveLink: FunctionReference<
        "action",
        "internal",
        {
          caller: { holder: string; organization: string };
          connection: string;
          id: string;
          pin?: { ownerImmutableId: string; repositoryImmutableId: string };
          ref: string;
        },
        | { expiresAt: number | null; status: "issued"; url: string }
        | { status: "missing" }
        | { reason: string; status: "refused" },
        Name
      >;
      checkRuns: FunctionReference<
        "action",
        "internal",
        {
          caller: { holder: string; organization: string };
          connection: string;
          id: string;
          pin?: { ownerImmutableId: string; repositoryImmutableId: string };
          ref: string;
        },
        | {
            runs: Array<{
              conclusion: string | null;
              name: string;
              status: string;
              summary: string | null;
              title: string | null;
            }>;
            status: "found";
          }
        | { status: "missing" }
        | { reason: string; status: "refused" },
        Name
      >;
      commitSource: FunctionReference<
        "action",
        "internal",
        {
          branch: string;
          caller: { holder: string; organization: string };
          connection: string;
          expectedHead: string;
          files: Array<{ contents: string; path: string }>;
          id: string;
          ownerImmutableId: string;
          repositoryImmutableId: string;
          title: string;
        },
        | { commit: string; status: "committed" }
        | { status: "conflict" }
        | { status: "missing" }
        | { reason: string; status: "refused" },
        Name
      >;
      create: FunctionReference<
        "action",
        "internal",
        {
          caller: { holder: string; organization: string };
          connection: string;
          spec: {
            defaultBranch: string;
            name: string;
            organization: string;
            visibility: "public" | "private";
          };
        },
        | {
            resource: {
              defaultBranch: string;
              id: string;
              immutableId: string;
              name: string;
              organization: string;
              ownerImmutableId: string;
              protected: boolean;
              url: string;
              visibility: "public" | "private";
            };
            status: "ready";
          }
        | { retryAfterSeconds: number; status: "inProgress" }
        | { reason: string; status: "personNeeded"; url: string }
        | {
            passkeyId?: string;
            reason: string;
            rpId: string;
            status: "passkeyApproval";
            url: string;
          }
        | { reason: string; status: "refused" },
        Name
      >;
      dispatchLockPreparation: FunctionReference<
        "action",
        "internal",
        {
          branch: string;
          caller: { holder: string; organization: string };
          connection: string;
          expectedHead: string;
          id: string;
          ownerImmutableId: string;
          package: string;
          repositoryImmutableId: string;
          version: string;
        },
        | { runId: string; status: "dispatched" }
        | { status: "conflict" }
        | { status: "missing" }
        | { reason: string; status: "refused" },
        Name
      >;
      get: FunctionReference<
        "action",
        "internal",
        {
          caller: { holder: string; organization: string };
          connection: string;
          id: string;
        },
        | {
            resource: {
              defaultBranch: string;
              id: string;
              immutableId: string;
              name: string;
              organization: string;
              ownerImmutableId: string;
              protected: boolean;
              url: string;
              visibility: "public" | "private";
            };
            status: "found";
          }
        | { status: "missing" }
        | { code?: "accessDenied"; reason: string; status: "refused" },
        Name
      >;
      list: FunctionReference<
        "action",
        "internal",
        {
          caller: { holder: string; organization: string };
          connection: string;
          parent: { organization: string };
        },
        | {
            resources: Array<{
              defaultBranch: string;
              id: string;
              immutableId: string;
              name: string;
              organization: string;
              ownerImmutableId: string;
              protected: boolean;
              url: string;
              visibility: "public" | "private";
            }>;
            status: "listed";
          }
        | { reason: string; status: "refused" },
        Name
      >;
      remove: FunctionReference<
        "action",
        "internal",
        {
          caller: { holder: string; organization: string };
          connection: string;
          id: string;
        },
        | { status: "removed" }
        | { status: "missing" }
        | { reason: string; status: "personNeeded"; url: string }
        | { reason: string; status: "refused" },
        Name
      >;
      sourceWriteAccess: FunctionReference<
        "action",
        "internal",
        {
          caller: { holder: string; organization: string };
          connection: string;
          id: string;
          ownerImmutableId: string;
          repositoryImmutableId: string;
          verify?: { branch: string; providerAccountId: string };
        },
        | { head?: string; writable: boolean }
        | { reason: string; status: "refused" },
        Name
      >;
      update: FunctionReference<
        "action",
        "internal",
        {
          caller: { holder: string; organization: string };
          changes: {
            name?: string;
            protected?: true;
            visibility?: "public" | "private";
          };
          connection: string;
          id: string;
        },
        | {
            resource: {
              defaultBranch: string;
              id: string;
              immutableId: string;
              name: string;
              organization: string;
              ownerImmutableId: string;
              protected: boolean;
              url: string;
              visibility: "public" | "private";
            };
            status: "ready";
          }
        | { retryAfterSeconds: number; status: "inProgress" }
        | { reason: string; status: "personNeeded"; url: string }
        | {
            passkeyId?: string;
            reason: string;
            rpId: string;
            status: "passkeyApproval";
            url: string;
          }
        | { reason: string; status: "refused" }
        | { status: "missing" },
        Name
      >;
    };
    sites: {
      create: FunctionReference<
        "action",
        "internal",
        {
          caller: { holder: string; organization: string };
          connection: string;
          spec: {
            domain?: string;
            repository: { name: string; owner: string };
          };
        },
        | {
            resource: {
              domain: string | null;
              id: string;
              revision: string | null;
              url: string;
            };
            status: "ready";
          }
        | { retryAfterSeconds: number; status: "inProgress" }
        | { reason: string; status: "personNeeded"; url: string }
        | {
            passkeyId?: string;
            reason: string;
            rpId: string;
            status: "passkeyApproval";
            url: string;
          }
        | { reason: string; status: "refused" },
        Name
      >;
      get: FunctionReference<
        "action",
        "internal",
        {
          caller: { holder: string; organization: string };
          connection: string;
          id: string;
        },
        | {
            resource: {
              domain: string | null;
              id: string;
              revision: string | null;
              url: string;
            };
            status: "found";
          }
        | { status: "missing" }
        | { code?: "accessDenied"; reason: string; status: "refused" },
        Name
      >;
      list: FunctionReference<
        "action",
        "internal",
        {
          caller: { holder: string; organization: string };
          connection: string;
          parent: { owner: string };
        },
        | {
            resources: Array<{
              domain: string | null;
              id: string;
              revision: string | null;
              url: string;
            }>;
            status: "listed";
          }
        | { reason: string; status: "refused" },
        Name
      >;
      provision: FunctionReference<
        "action",
        "internal",
        {
          caller: { holder: string; organization: string };
          connection: string;
          id: string;
        },
        | {
            resource: {
              domain: string | null;
              id: string;
              revision: string | null;
              url: string;
            };
            status: "ready";
          }
        | { reason: string; status: "refused" },
        Name
      >;
      publication: FunctionReference<
        "action",
        "internal",
        {
          caller: { holder: string; organization: string };
          connection: string;
          id: string;
          revision: string;
        },
        | { status: "building" }
        | { status: "served" }
        | { reason: string; status: "failed" }
        | { status: "missing" }
        | { reason: string; status: "refused" },
        Name
      >;
      publish: FunctionReference<
        "action",
        "internal",
        {
          archiveUrl: string;
          caller: { holder: string; organization: string };
          connection: string;
          id: string;
          message: string;
        },
        | { revision: string; status: "published" }
        | { status: "missing" }
        | { reason: string; status: "refused" },
        Name
      >;
      remove: FunctionReference<
        "action",
        "internal",
        {
          caller: { holder: string; organization: string };
          connection: string;
          id: string;
        },
        | { status: "removed" }
        | { status: "missing" }
        | { reason: string; status: "personNeeded"; url: string }
        | { reason: string; status: "refused" },
        Name
      >;
      update: FunctionReference<
        "action",
        "internal",
        {
          caller: { holder: string; organization: string };
          changes: { domain?: string | null };
          connection: string;
          id: string;
        },
        | {
            resource: {
              domain: string | null;
              id: string;
              revision: string | null;
              url: string;
            };
            status: "ready";
          }
        | { retryAfterSeconds: number; status: "inProgress" }
        | { reason: string; status: "personNeeded"; url: string }
        | {
            passkeyId?: string;
            reason: string;
            rpId: string;
            status: "passkeyApproval";
            url: string;
          }
        | { reason: string; status: "refused" }
        | { status: "missing" },
        Name
      >;
    };
  };
