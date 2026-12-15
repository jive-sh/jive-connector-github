import { Effect, Layer, pipe } from "effect";
import { checkoutTree, type CheckoutTreeRequest } from "../../git-host/checkout-tree";
import { commitIdentity, type CommitIdentityRequest } from "../../git-host/commit-identity";
import { ensureOrganizationSshKey, organizationSshRegistration, type KeyRequest, type RegistrationRead } from "../../git-host/organization-ssh-key";
import { githubIdentity } from "../../identity";
import { checkRuns } from "./checkRuns";
import { credentialFor, EVERY_RESOURCE_TYPE, resourceTypesCoveredBy, type RequestedResource } from "./credential";
import { GitHubFailure } from "./failure";
import { gitHubHttpLayer, type GitHubAddresses } from "./http/impl";
import type { GitHubHttp, GitHubToken } from "./http/interface";
import * as organizations from "./organizations";
import { githubPagesSites } from "./pages/sites";
import * as repositories from "./repositories";
import * as signIn from "./signIn";
import { commitSource, dispatchLockPreparation, sourceWriteAccess, type SourceCommit } from "./sourceCommit";

const NO_NARROWER_CREDENTIAL = "GitHub makes no narrower credential from this sign-in; a job fetches source by repositories.archiveLink";
const PIN_UNSUPPORTED = "This GitHub connector cannot perform resource operations using an immutable ID grant";

/**
 * GitHub as a connector's system: what `defineConnector` runs, each function after the grant it needs was checked. The
 * token is only ever in memory, and no function answers with it.
 */
export const gitHubSystem = (addresses: () => GitHubAddresses) => {
  const run = <A>(step: () => Effect.fn.Return<A, GitHubFailure, GitHubHttp>): Effect.Effect<A, GitHubFailure> => pipe(Effect.gen(step), Effect.provide(Layer.suspend(() => gitHubHttpLayer(addresses()))));
  const byName = <Input, A>(step: (input: Input) => Effect.fn.Return<A, GitHubFailure, GitHubHttp>) =>
    (input: Input & { readonly immutableIds: ReadonlyArray<string> | null }): Effect.Effect<A, GitHubFailure> =>
      input.immutableIds === null
        ? run(() => step(input))
        : Effect.fail(new GitHubFailure({ message: PIN_UNSUPPORTED }));
  return {
    system: githubIdentity.system,
    commitIdentity: (input: CommitIdentityRequest) => run(() => commitIdentity(input)),
    checkoutTree: (input: CheckoutTreeRequest) => run(() => checkoutTree(input)),
    ensureOrganizationSshKey: (input: KeyRequest) => run(() => ensureOrganizationSshKey(input)),
    organizationSshRegistration: (input: RegistrationRead) => run(() => organizationSshRegistration(input)),
    refusals: signIn.deviceRefusals,
    startDevice: (input: { readonly scopes: ReadonlyArray<string> }) => run(() => signIn.startDevice(input)),
    exchange: ({ blob, requested }: {
      readonly blob: string;
      readonly requested: ReadonlyArray<RequestedResource>;
    }) => run(function* () {
      const exchanged = yield* signIn.exchange({ blob, requested });
      return { ...exchanged, covers: [...resourceTypesCoveredBy(signIn.scopesOf(exchanged.credential.blob))] };
    }),
    refresh: (input: { readonly blob: string }) => run(() => signIn.refresh(input)),
    end: (input: { readonly token: GitHubToken }) => run(() => signIn.endToken(input.token)),
    secretsOf: (token: GitHubToken): ReadonlyArray<string> => signIn.secretsOf(token),
    tokenOf: (blob: string): GitHubToken => signIn.tokenOf(blob),
    credentialFor: (input: { readonly requested: ReadonlyArray<RequestedResource> }) => {
      const asked = credentialFor(input);
      if (asked.status === "refused") throw new Error(asked.reason);
      return { request: { scopes: [...asked.scopes], parameters: {} }, warning: asked.warning };
    },
    legacyResources: EVERY_RESOURCE_TYPE,
    issue: () => Effect.succeed({ status: "refused" as const, reason: NO_NARROWER_CREDENTIAL }),
    resources: {
      organization: {
        create: byName(organizations.create),
        get: byName(organizations.get),
        list: byName(organizations.list),
        update: byName(organizations.update),
        remove: byName(organizations.remove),
      },
      repository: {
        create: byName(repositories.create),
        get: (input: Parameters<typeof repositories.get>[0]) => run(() => repositories.get(input)),
        list: byName(repositories.list),
        update: byName(repositories.update),
        remove: byName(repositories.remove),
        archiveLink: (input: Parameters<typeof repositories.archiveLink>[0]) => run(() => repositories.archiveLink(input)),
        checkRuns: (input: Parameters<typeof checkRuns>[0]) => run(() => checkRuns(input)),
        sourceWriteAccess: (input: Parameters<typeof sourceWriteAccess>[0]) => run(() => sourceWriteAccess(input)),
        dispatchLockPreparation: (input: Parameters<typeof dispatchLockPreparation>[0]) => run(() => dispatchLockPreparation(input)),
        commitSource: (input: SourceCommit) => run(() => commitSource(input)),
      },
      site: githubPagesSites(addresses),
    },
  };
};
