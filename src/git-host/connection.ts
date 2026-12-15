import { Effect } from "effect";
import type { SystemCtx } from "jive-abstract-connector";
import { gitHost, type GitHostConnectionHooks, type GitHostKeyAuthority } from "jive-abstract-resource-provider-git-host";
import { connector, github } from "../component/connector";

/**
 * Proposed component-side integration. The organization supplies its sign-in authority after owner verification.
 * There is no generic resource action for changing an account's SSH keys.
 */
export function gitHubConnectionHooks({ ctx, authority, registrationAttempt }: {
  readonly ctx: SystemCtx;
  readonly authority?: GitHostKeyAuthority;
  readonly registrationAttempt?: string;
}): GitHostConnectionHooks {
  return {
    checkoutTree({ connection, caller, id, pin, commit }) {
      const { resourceType, requires, returns } = gitHost.connectionHooks.checkoutTree;
      return connector.useProviderConnection({
        ctx, connection, caller, resourceType, returns,
        access: { kind: "resource", id, immutableId: pin.repositoryImmutableId, permission: requires },
        run: (account) => github.checkoutTree({ ...account, id, pin, ...(commit === undefined ? {} : { commit }) }),
      });
    },
    commitIdentity({ connection, caller, id, pin }) {
      const { resourceType, requires, returns } = gitHost.connectionHooks.commitIdentity;
      return connector.useProviderConnection({
        ctx, connection, caller, resourceType, returns,
        access: { kind: "resource", id, immutableId: pin.repositoryImmutableId, permission: requires },
        run: (account) => github.commitIdentity({ ...account, id, pin }),
      });
    },
    async ensureOrganizationSshKey({ connection, caller }) {
      const { resourceType, returns } = gitHost.connectionHooks.ensureOrganizationSshKey;
      if (!authority) return { status: "authorizationRequired" };
      const approval = async () => {
        try {
          return await authority.organizationSshKey({ connection, caller });
        } catch {
          return { status: "authorizationRequired" as const };
        }
      };
      const approved = await approval();
      if (approved.status !== "authorized") return { status: "authorizationRequired" };
      const { publicKey, accountId } = approved;
      return connector.useProviderConnection({
        ctx, connection, caller, resourceType, returns,
        access: {
          kind: "onConnect",
          authorized: async (id) => {
            if (id !== accountId) return false;
            const current = await approval();
            return current.status === "authorized" && current.accountId === accountId && current.publicKey === publicKey;
          },
        },
        run: (account) => registrationAttempt !== undefined && account.token.registrationAttempt !== registrationAttempt
          ? Effect.succeed({ status: "authorizationRequired" as const })
          : github.ensureOrganizationSshKey({ ...account, publicKey, organization: caller.organization }),
      });
    },
  };
}
