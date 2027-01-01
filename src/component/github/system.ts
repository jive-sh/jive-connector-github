import { Effect, Layer, Option, pipe } from "effect";
import type { OperationArgs, SystemError, SystemWebhookInput } from "jive-abstract-connector";
import type { gitHost } from "jive-resource-provider-git-host";
import { GITHUB_APP_OPTION_ID, GITHUB_CUSTOM_APP_OPTION_ID, githubIdentity } from "../../identity";
import { readGitHubAppConfigFromEnv, type GitHubAppConfig } from "./appAuth";
import { checkRuns } from "./checkRuns";
import * as conversations from "./conversations";
import {
  credentialFor,
  customGitHubAppCredentialFor,
  githubAppCredentialFor,
  LEGACY_RESOURCE_TYPES,
  scopeParameter,
  type RequestedResource,
} from "./credential";
import { gitHubFailure, ofConnection, type GitHubFailure } from "./failure";
import { gitHubHttpLayer, type GitHubAddresses } from "./http/impl";
import type { GitHubHttp, GitHubToken } from "./http/interface";
import { issueCredential, NO_NARROWER_CREDENTIAL, type IssueCall } from "./issue";
import * as organizations from "./organizations";
import { organizationSshKeySetupStep } from "./orgSshKey";
import { githubPagesSites } from "./pages/sites";
import * as pullRequests from "./pullRequests";
import * as repositories from "./repositories";
import * as signIn from "./signIn";
import { commitSource, defaultBranchHead, dispatchLockPreparation, sourceWriteAccess, type SourceCommit } from "./sourceCommit";
import { pollEvents, receiveWebhook } from "./webhooks";

export { NO_NARROWER_CREDENTIAL };

/** A read of a repository as the component hands it over: with the pin its caller may give, in Convex's form. */
type Pinnable<Input> = Omit<Input, "maybePin"> & Pick<OperationArgs<typeof gitHost.resourceTypes.repository.operations.archiveLink>, "pin">;

/** A commit as the component hands it over: its deletions may be left out. */
type Committed = Omit<SourceCommit, "deletions"> & Pick<OperationArgs<typeof gitHost.resourceTypes.repository.operations.commitSource>, "deletions">;

/** A pull request merge as the component hands it over: optional fields in Convex's form. */
type Merged = Omit<pullRequests.PullRequestMerge, "maybeMethod" | "maybeCommitTitle" | "maybeCommitMessage"> &
  Pick<OperationArgs<typeof gitHost.resourceTypes.pullRequest.operations.merge>, "method" | "commitTitle" | "commitMessage">;

/**
 * GitHub as a connector's system: what `defineConnector` runs, each function after organization ownership, connection
 * reach, and enabled resource type checks. The token is only ever in memory, and no function answers with it.
 */
export const gitHubSystem = (addresses: () => GitHubAddresses, maybeAppConfig: () => Option.Option<GitHubAppConfig> = readGitHubAppConfigFromEnv) => {
  const run = <A>(step: () => Effect.fn.Return<A, GitHubFailure, GitHubHttp>): Effect.Effect<A, GitHubFailure> =>
    pipe(Effect.gen(step), Effect.provide(Layer.suspend(() => gitHubHttpLayer(addresses()))));
  const execute =
    <Input, A>(step: (input: Input) => Effect.fn.Return<A, GitHubFailure, GitHubHttp>) =>
    (input: Input): Effect.Effect<A, SystemError> =>
      ofConnection(run(() => step(input)));
  return {
    system: githubIdentity.system,
    refusals: signIn.deviceRefusals,
    setupSteps: [organizationSshKeySetupStep((step) => ofConnection(run(step)))],
    startDevice: ({ scopes }: { readonly scopes: ReadonlyArray<string> }) => run(() => signIn.startDevice(scopeParameter(scopes))),
    exchange: ({
      blob,
      requested,
      maybeMethod,
    }: {
      readonly blob: string;
      readonly requested: ReadonlyArray<RequestedResource>;
      readonly maybeMethod: Option.Option<string>;
    }) =>
      run(function* () {
        const asked = credentialFor({ requested });
        if (asked.status === "refused") return yield* gitHubFailure(asked.reason);
        return yield* signIn.exchange({ blob, scopes: asked.scopes, requested, maybeAppConfig: maybeAppConfig(), maybeMethod });
      }),
    refresh: (input: { readonly blob: string }) => ofConnection(run(() => signIn.refresh({ blob: input.blob, maybeAppConfig: maybeAppConfig() }))),
    end: (input: { readonly token: GitHubToken }) => run(() => signIn.endToken(input.token)),
    secretsOf: (token: GitHubToken): ReadonlyArray<string> => signIn.secretsOf(token),
    tokenOf: (blob: string): GitHubToken => signIn.tokenOf(blob),
    credentialFor: (input: { readonly requested: ReadonlyArray<RequestedResource>; readonly maybeMethod: Option.Option<string> }) => {
      if (Option.contains(input.maybeMethod, GITHUB_APP_OPTION_ID)) {
        const asked = githubAppCredentialFor({ requested: input.requested });
        if (asked.status === "refused") throw new Error(asked.reason);
        return { request: { scopes: [...asked.scopes], parameters: { ...asked.parameters } }, warning: asked.warning };
      }
      if (Option.contains(input.maybeMethod, GITHUB_CUSTOM_APP_OPTION_ID)) {
        const asked = customGitHubAppCredentialFor({ requested: input.requested });
        if (asked.status === "refused") throw new Error(asked.reason);
        return { request: { scopes: [...asked.scopes], parameters: { ...asked.parameters } }, warning: asked.warning };
      }
      const asked = credentialFor({ requested: input.requested });
      if (asked.status === "refused") throw new Error(asked.reason);
      return { request: { scopes: [...asked.scopes], parameters: {} }, warning: asked.warning };
    },
    legacyResources: LEGACY_RESOURCE_TYPES,
    issue: (input: IssueCall) => ofConnection(run(() => issueCredential({ ...input, maybeAppConfig: maybeAppConfig() }))),
    receiveWebhook: (input: SystemWebhookInput) => ofConnection(receiveWebhook(input)),
    pollEvents: (input: {
      readonly token: GitHubToken;
      readonly organization: string;
      readonly reach: ReadonlyArray<string>;
      readonly maybeCursor: Option.Option<string>;
    }) => ofConnection(run(() => pollEvents(input))),
    resources: {
      organization: {
        create: execute(organizations.create),
        get: execute(organizations.get),
        list: execute(organizations.list),
        update: execute(organizations.update),
        remove: execute(organizations.remove),
        resolve: execute(organizations.resolve),
      },
      repository: {
        create: execute(repositories.create),
        get: execute(repositories.get),
        list: execute(repositories.list),
        update: execute(repositories.update),
        remove: execute(repositories.remove),
        resolve: execute(repositories.resolve),
        archiveLink: (input: Pinnable<Parameters<typeof repositories.archiveLink>[0]>) =>
          ofConnection(run(() => repositories.archiveLink({ ...input, maybePin: Option.fromUndefinedOr(input.pin) }))),
        checkRuns: (input: Pinnable<Parameters<typeof checkRuns>[0]>) =>
          ofConnection(run(() => checkRuns({ ...input, maybePin: Option.fromUndefinedOr(input.pin) }))),
        defaultBranchHead: (input: Pinnable<Parameters<typeof defaultBranchHead>[0]>) =>
          ofConnection(run(() => defaultBranchHead({ ...input, maybePin: Option.fromUndefinedOr(input.pin) }))),
        sourceWriteAccess: execute(sourceWriteAccess),
        dispatchLockPreparation: execute(dispatchLockPreparation),
        commitSource: (input: Committed) =>
          ofConnection(run(() => commitSource({ ...input, deletions: Option.getOrElse(Option.fromUndefinedOr(input.deletions), () => []) }))),
        pullRequestConversation: execute(conversations.pullRequestConversation),
        replyToPullRequest: execute(conversations.replyToPullRequest),
        editPullRequestComment: execute(conversations.editPullRequestComment),
        reactToPullRequestComment: execute(conversations.reactToPullRequestComment),
        accountPermission: execute(conversations.accountPermission),
      },
      pullRequest: {
        create: execute(pullRequests.create),
        get: execute(pullRequests.get),
        list: execute(pullRequests.list),
        update: execute(pullRequests.update),
        remove: execute(pullRequests.remove),
        resolve: execute(pullRequests.resolve),
        files: execute(pullRequests.files),
        comment: execute(pullRequests.comment),
        merge: execute((input: Merged) =>
          pullRequests.merge({
            ...input,
            maybeMethod: Option.fromUndefinedOr(input.method),
            maybeCommitTitle: Option.fromUndefinedOr(input.commitTitle),
            maybeCommitMessage: Option.fromUndefinedOr(input.commitMessage),
          }),
        ),
      },
      site: githubPagesSites(addresses),
    },
  };
};
