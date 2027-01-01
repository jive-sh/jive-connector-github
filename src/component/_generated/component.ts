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
      clearGrants: FunctionReference<
        "mutation",
        "internal",
        { limit?: number },
        { deleted: number; done: boolean },
        Name
      >;
      completeSetupStep: FunctionReference<
        "action",
        "internal",
        {
          connection: string;
          organization: string;
          sshPublicKey?: string;
          step: string;
        },
        | { status: "completed" }
        | { status: "missing" }
        | { reason: string; status: "refused" },
        Name
      >;
      configurePasskeySigner: FunctionReference<
        "mutation",
        "internal",
        { key: string; organization: string; signer: string },
        null,
        Name
      >;
      connect: FunctionReference<
        "action",
        "internal",
        {
          blob: string;
          method?: string;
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
          method?: string;
          owner: string;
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
          method?: string;
          resources: Array<{ provider: string; resourceType: string }>;
          setup: Array<
            | {
                _tag: "OrganizationPasskey";
                completedAt?: number;
                instructions: string;
                rpId: string;
                signerConfigured: boolean;
                step: string;
                url?: string;
              }
            | {
                _tag: "OrganizationSshKey";
                canAutomate?: boolean;
                completedAt?: number;
                instructions: string;
                keyTitle: string;
                sshPublicKey?: string;
                step: string;
                url?: string;
              }
          >;
          status:
            | { _tag: "Connected" }
            | { _tag: "SetupIncomplete"; missing: Array<string> }
            | { _tag: "SignInExpired" };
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
          method?: string;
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
          connection: string;
          grant: { instance: string; permission: string; resourceType: string };
          job: {
            environment: string | null;
            idToken: string | null;
            repository: { id: string; name: string; owner: string };
            step: "context" | "build" | "deploy";
          };
          organization: string;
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
      ofOrganization: FunctionReference<
        "query",
        "internal",
        { organization: string },
        | { connection: string; status: "connected" }
        | { status: "missing" }
        | { reason: string; status: "refused" },
        Name
      >;
      options: FunctionReference<
        "query",
        "internal",
        {},
        Array<{
          canonicalType?: string;
          description: string;
          deviceCodeHasUserCode?: boolean;
          id: string;
          inputs: Array<{
            description?: string;
            file?: boolean;
            input:
              { _tag: "FreeText" } | { _tag: "Choice"; options: Array<string> };
            label?: string;
            multiline?: boolean;
            name: string;
            optional?: boolean;
            secret?: boolean;
          }>;
          instructions?: string;
          label: string;
          setupSteps?: Array<
            | {
                _tag: "OrganizationPasskey";
                methods?: Array<string>;
                rpId: string;
                step: string;
              }
            | {
                _tag: "OrganizationSshKey";
                canAutomate?: boolean;
                host?: string;
                methods?: Array<string>;
                step: string;
              }
          >;
          signInHost?: string;
          steps: Array<{ kind: "device-code" | "oauth-pkce" | "done" }>;
        }>,
        Name
      >;
      pollSetupStep: FunctionReference<
        "action",
        "internal",
        {
          connection: string;
          organization: string;
          requestId: string;
          sshPublicKey?: string;
          step: string;
        },
        | {
            requestId: string;
            status: "waiting";
            step:
              | {
                  expiresAt: number;
                  kind: "device-code";
                  pollAfterMs: number;
                  userCode: string;
                  verificationUrl: string;
                  verificationUrlComplete?: string;
                }
              | {
                  authorizationUrl: string;
                  expiresAt: number;
                  kind: "oauth-pkce";
                  pollAfterMs: number;
                };
          }
        | { status: "completed" }
        | { status: "missing" }
        | { reason: string; status: "refused" },
        Name
      >;
      request: FunctionReference<
        "query",
        "internal",
        {
          method?: string;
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
      schema: FunctionReference<
        "query",
        "internal",
        {},
        Array<{
          provider: string;
          resourceTypes: Array<{
            changes: any;
            description: string;
            events?: Array<{ description: string; name: string; payload: any }>;
            idParts?: Array<string>;
            label: string;
            module: string;
            name: string;
            operations: Array<{
              args: Record<string, { fieldType: any; optional: boolean }>;
              authorizeAt?: "createdIn";
              execution?: "action" | "mutation" | "query";
              idArguments: Array<{
                argument: string;
                permission: string;
                resourceType: string;
              }>;
              name: string;
              requires: string;
              returns: any;
              watchable?: boolean;
            }>;
            parent: any;
            permissionCapabilities?: Record<string, Array<string>>;
            permissions: Array<string>;
            requires: {
              create: string;
              get: string;
              list: string;
              remove: string;
              update: string;
            };
            resource: any;
            setup?: {
              args: Record<string, { fieldType: any; optional: boolean }>;
              authorizeAt?: "createdIn";
              requires: string;
              resourceArguments: Array<{
                argument: string;
                optional: boolean;
                provider: string;
                resourceType: string;
              }>;
              returns: any;
            };
            spec: any;
          }>;
        }>,
        Name
      >;
      setupSteps: FunctionReference<
        "query",
        "internal",
        {},
        Array<
          | {
              _tag: "OrganizationPasskey";
              methods?: Array<string>;
              rpId: string;
              step: string;
            }
          | {
              _tag: "OrganizationSshKey";
              canAutomate?: boolean;
              host?: string;
              methods?: Array<string>;
              step: string;
            }
        >,
        Name
      >;
      startSetupStep: FunctionReference<
        "action",
        "internal",
        {
          connection: string;
          organization: string;
          sshPublicKey?: string;
          step: string;
        },
        | {
            requestId: string;
            status: "waiting";
            step:
              | {
                  expiresAt: number;
                  kind: "device-code";
                  pollAfterMs: number;
                  userCode: string;
                  verificationUrl: string;
                  verificationUrlComplete?: string;
                }
              | {
                  authorizationUrl: string;
                  expiresAt: number;
                  kind: "oauth-pkce";
                  pollAfterMs: number;
                };
          }
        | { status: "completed" }
        | { status: "missing" }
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
      start: FunctionReference<
        "action",
        "internal",
        {
          inputs?: Record<string, string>;
          method?: string;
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
    };
    events: {
      poll: FunctionReference<
        "action",
        "internal",
        { connection: string; cursor?: string; organization: string },
        | {
            events: Array<{
              eventId: string;
              eventType: string;
              instance: string;
              occurredAt: number;
              payload: Record<string, any>;
              provider: string;
              resourceType: string;
            }>;
            hasMore: boolean;
            nextCursor: string | null;
            status: "polled";
          }
        | { reason: string; status: "refused" },
        Name
      >;
      receive: FunctionReference<
        "action",
        "internal",
        {
          body: string;
          connectionId?: string;
          headers: Record<string, string>;
          organization: string;
          secret?: string;
        },
        | {
            events: Array<{
              eventId: string;
              eventType: string;
              instance: string;
              occurredAt: number;
              payload: Record<string, any>;
              provider: string;
              resourceType: string;
            }>;
            status: "received";
          }
        | { reason: string; status: "ignored" }
        | { reason: string; status: "refused" },
        Name
      >;
    };
    organizations: {
      create: FunctionReference<
        "action",
        "internal",
        { connection: string; organization: string; spec: { name: string } },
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
        { connection: string; id: string; organization: string },
        | {
            resource: { id: string; name: string; url: string };
            status: "found";
          }
        | { status: "missing" }
        | { reason: string; status: "refused" },
        Name
      >;
      list: FunctionReference<
        "action",
        "internal",
        { connection: string; organization: string; parent: {} },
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
        { connection: string; id: string; organization: string },
        | { status: "removed" }
        | { status: "missing" }
        | { reason: string; status: "personNeeded"; url: string }
        | { reason: string; status: "refused" },
        Name
      >;
      resolve: FunctionReference<
        "action",
        "internal",
        { connection: string; name: string; organization: string },
        | { immutableId: string; status: "resolved" }
        | { status: "not_found" }
        | { reason: string; status: "refused" },
        Name
      >;
      update: FunctionReference<
        "action",
        "internal",
        { changes: {}; connection: string; id: string; organization: string },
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
    pullRequests: {
      comment: FunctionReference<
        "action",
        "internal",
        { body: string; connection: string; id: string; organization: string },
        | { commentId: string; status: "commented"; url: string }
        | { status: "missing" }
        | { reason: string; status: "refused" },
        Name
      >;
      create: FunctionReference<
        "action",
        "internal",
        {
          connection: string;
          organization: string;
          spec: {
            base: string;
            body: string;
            draft: boolean;
            head: string;
            organization: string;
            repository: string;
            title: string;
          };
        },
        | {
            resource: {
              author: string | null;
              base: string;
              body: string | null;
              draft: boolean;
              head: string;
              headCommit: string;
              id: string;
              labels: Array<string>;
              number: number;
              organization: string;
              repository: string;
              state: "open" | "closed" | "merged";
              title: string;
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
      files: FunctionReference<
        "action",
        "internal",
        { connection: string; id: string; organization: string },
        | {
            files: Array<{
              additions: number;
              changes: number;
              deletions: number;
              patch: string | null;
              path: string;
              previousPath: string | null;
              status:
                | "added"
                | "removed"
                | "modified"
                | "renamed"
                | "copied"
                | "changed"
                | "unchanged";
            }>;
            headCommit: string;
            status: "found";
          }
        | { status: "missing" }
        | { reason: string; status: "refused" },
        Name
      >;
      get: FunctionReference<
        "action",
        "internal",
        { connection: string; id: string; organization: string },
        | {
            resource: {
              author: string | null;
              base: string;
              body: string | null;
              draft: boolean;
              head: string;
              headCommit: string;
              id: string;
              labels: Array<string>;
              number: number;
              organization: string;
              repository: string;
              state: "open" | "closed" | "merged";
              title: string;
              url: string;
            };
            status: "found";
          }
        | { status: "missing" }
        | { reason: string; status: "refused" },
        Name
      >;
      list: FunctionReference<
        "action",
        "internal",
        {
          connection: string;
          organization: string;
          parent: { head?: string; organization: string; repository: string };
        },
        | {
            resources: Array<{
              author: string | null;
              base: string;
              body: string | null;
              draft: boolean;
              head: string;
              headCommit: string;
              id: string;
              labels: Array<string>;
              number: number;
              organization: string;
              repository: string;
              state: "open" | "closed" | "merged";
              title: string;
              url: string;
            }>;
            status: "listed";
          }
        | { reason: string; status: "refused" },
        Name
      >;
      merge: FunctionReference<
        "action",
        "internal",
        {
          commitMessage?: string;
          commitTitle?: string;
          connection: string;
          expectedHeadCommit: string;
          id: string;
          method?: "merge" | "squash" | "rebase";
          organization: string;
        },
        | { commit: string; status: "merged" }
        | { reason: string; status: "conflict" }
        | { reason: string; status: "notMergeable" }
        | { status: "missing" }
        | { reason: string; status: "refused" },
        Name
      >;
      remove: FunctionReference<
        "action",
        "internal",
        { connection: string; id: string; organization: string },
        | { status: "removed" }
        | { status: "missing" }
        | { reason: string; status: "personNeeded"; url: string }
        | { reason: string; status: "refused" },
        Name
      >;
      resolve: FunctionReference<
        "action",
        "internal",
        { connection: string; name: string; organization: string },
        | { immutableId: string; status: "resolved" }
        | { status: "not_found" }
        | { reason: string; status: "refused" },
        Name
      >;
      update: FunctionReference<
        "action",
        "internal",
        {
          changes: { body?: string; state?: "open" | "closed"; title?: string };
          connection: string;
          id: string;
          organization: string;
        },
        | {
            resource: {
              author: string | null;
              base: string;
              body: string | null;
              draft: boolean;
              head: string;
              headCommit: string;
              id: string;
              labels: Array<string>;
              number: number;
              organization: string;
              repository: string;
              state: "open" | "closed" | "merged";
              title: string;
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
    repositories: {
      accountPermission: FunctionReference<
        "action",
        "internal",
        { connection: string; id: string; login: string; organization: string },
        | { role: "administer" | "write" | "read" | "none"; status: "found" }
        | { status: "missing" }
        | { reason: string; status: "refused" },
        Name
      >;
      archiveLink: FunctionReference<
        "action",
        "internal",
        {
          connection: string;
          id: string;
          organization: string;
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
          connection: string;
          id: string;
          organization: string;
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
          connection: string;
          deletions?: Array<{ path: string }>;
          expectedHead: string;
          files: Array<{ contents: string; path: string }>;
          id: string;
          organization: string;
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
          connection: string;
          organization: string;
          spec: {
            defaultBranch: string;
            name: string;
            organization: string;
            requireSignedCommits?: boolean;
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
              requireSignedCommits?: boolean;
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
      defaultBranchHead: FunctionReference<
        "action",
        "internal",
        {
          connection: string;
          id: string;
          organization: string;
          pin?: { ownerImmutableId: string; repositoryImmutableId: string };
        },
        | { branch: string; headCommit: string; status: "found" }
        | { status: "missing" }
        | { reason: string; status: "refused" },
        Name
      >;
      dispatchLockPreparation: FunctionReference<
        "action",
        "internal",
        {
          branch: string;
          connection: string;
          expectedHead: string;
          id: string;
          organization: string;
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
      editPullRequestComment: FunctionReference<
        "action",
        "internal",
        {
          body: string;
          comment: string;
          connection: string;
          id: string;
          organization: string;
        },
        | { status: "edited" }
        | { status: "notOwn" }
        | { status: "missing" }
        | { reason: string; status: "refused" },
        Name
      >;
      get: FunctionReference<
        "action",
        "internal",
        { connection: string; id: string; organization: string },
        | {
            resource: {
              defaultBranch: string;
              id: string;
              immutableId: string;
              name: string;
              organization: string;
              ownerImmutableId: string;
              protected: boolean;
              requireSignedCommits?: boolean;
              url: string;
              visibility: "public" | "private";
            };
            status: "found";
          }
        | { status: "missing" }
        | { reason: string; status: "refused" },
        Name
      >;
      list: FunctionReference<
        "action",
        "internal",
        {
          connection: string;
          organization: string;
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
              requireSignedCommits?: boolean;
              url: string;
              visibility: "public" | "private";
            }>;
            status: "listed";
          }
        | { reason: string; status: "refused" },
        Name
      >;
      pullRequestConversation: FunctionReference<
        "action",
        "internal",
        {
          connection: string;
          id: string;
          number: number;
          organization: string;
        },
        | {
            account: { login: string };
            comments: Array<{
              author: string | null;
              body: string;
              byConnection: boolean;
              createdAt: number;
              id: string;
              key: string | null;
              reactions: Array<{
                by: string | null;
                reaction:
                  | "+1"
                  | "-1"
                  | "laugh"
                  | "confused"
                  | "heart"
                  | "hooray"
                  | "rocket"
                  | "eyes";
              }>;
              updatedAt: number;
              url: string;
            }>;
            pullRequest: {
              body: string | null;
              number: number;
              state: "open" | "closed" | "merged";
              title: string;
              url: string;
            };
            status: "found";
          }
        | { status: "missing" }
        | { reason: string; status: "refused" },
        Name
      >;
      reactToPullRequestComment: FunctionReference<
        "action",
        "internal",
        {
          comment: string;
          connection: string;
          id: string;
          on: boolean;
          organization: string;
          reaction:
            | "+1"
            | "-1"
            | "laugh"
            | "confused"
            | "heart"
            | "hooray"
            | "rocket"
            | "eyes";
        },
        | { status: "reacted" }
        | { status: "missing" }
        | { reason: string; status: "refused" },
        Name
      >;
      remove: FunctionReference<
        "action",
        "internal",
        { connection: string; id: string; organization: string },
        | { status: "removed" }
        | { status: "missing" }
        | { reason: string; status: "personNeeded"; url: string }
        | { reason: string; status: "refused" },
        Name
      >;
      replyToPullRequest: FunctionReference<
        "action",
        "internal",
        {
          body: string;
          connection: string;
          id: string;
          key: string;
          number: number;
          organization: string;
        },
        | { comment: string; status: "posted"; url: string }
        | { comment: string; status: "alreadyPosted"; url: string }
        | { status: "missing" }
        | { reason: string; status: "refused" },
        Name
      >;
      resolve: FunctionReference<
        "action",
        "internal",
        { connection: string; name: string; organization: string },
        | { immutableId: string; status: "resolved" }
        | { status: "not_found" }
        | { reason: string; status: "refused" },
        Name
      >;
      sourceWriteAccess: FunctionReference<
        "action",
        "internal",
        {
          connection: string;
          id: string;
          organization: string;
          ownerImmutableId: string;
          repositoryImmutableId: string;
        },
        { writable: boolean } | { reason: string; status: "refused" },
        Name
      >;
      update: FunctionReference<
        "action",
        "internal",
        {
          changes: {
            name?: string;
            protected?: true;
            requireSignedCommits?: true;
            visibility?: "public" | "private";
          };
          connection: string;
          id: string;
          organization: string;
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
              requireSignedCommits?: boolean;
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
          connection: string;
          organization: string;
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
        { connection: string; id: string; organization: string },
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
        | { reason: string; status: "refused" },
        Name
      >;
      list: FunctionReference<
        "action",
        "internal",
        { connection: string; organization: string; parent: { owner: string } },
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
      publication: FunctionReference<
        "action",
        "internal",
        {
          connection: string;
          id: string;
          organization: string;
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
          connection: string;
          expectedHeadSha?: string | null;
          files: Array<{ path: string; sha: string }>;
          id: string;
          message: string;
          organization: string;
        },
        | { revision: string; status: "published" }
        | { status: "missing" }
        | { reason: string; status: "refused" },
        Name
      >;
      publishedFiles: FunctionReference<
        "action",
        "internal",
        { connection: string; id: string; organization: string },
        | {
            files: Array<{ path: string; sha: string }>;
            headSha: string | null;
            status: "found";
          }
        | { status: "missing" }
        | { reason: string; status: "refused" },
        Name
      >;
      remove: FunctionReference<
        "action",
        "internal",
        { connection: string; id: string; organization: string },
        | { status: "removed" }
        | { status: "missing" }
        | { reason: string; status: "personNeeded"; url: string }
        | { reason: string; status: "refused" },
        Name
      >;
      resolve: FunctionReference<
        "action",
        "internal",
        { connection: string; name: string; organization: string },
        | { immutableId: string; status: "resolved" }
        | { status: "not_found" }
        | { reason: string; status: "refused" },
        Name
      >;
      setup: FunctionReference<
        "action",
        "internal",
        {
          connection: string;
          domain?: string | null;
          id: string;
          organization: string;
          repository: {
            id: string;
            immutableId?: string;
            parts?: Record<string, string>;
            provider: "git-host";
            resourceType: "repository";
            system?: string;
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
        | { reason: string; status: "refused" }
        | { reason: string; status: "refused" },
        Name
      >;
      stageFiles: FunctionReference<
        "action",
        "internal",
        {
          connection: string;
          files: Array<{ contentBase64: string; path: string }>;
          id: string;
          organization: string;
        },
        | { files: Array<{ path: string; sha: string }>; status: "staged" }
        | { status: "missing" }
        | { reason: string; status: "refused" },
        Name
      >;
      update: FunctionReference<
        "action",
        "internal",
        {
          changes: { domain?: string | null };
          connection: string;
          id: string;
          organization: string;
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
