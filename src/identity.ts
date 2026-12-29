import type { ConnectorIdentity } from "jive-abstract-connector";
import type { GitHostPipelineIdentity } from "jive-resource-provider-git-host";

export const GITHUB_PERSONAL_ACCOUNT_OPTION_ID = "personal-account";
export const GITHUB_APP_OPTION_ID = "jive-app";

/**
 * GitHub offers two built-in connection options:
 * - `personal-account`: GitHub CLI OAuth device authorization (extension uses browser OAuth redirect).
 * - `jive-app`: dedicated `jive.sh` GitHub App (`https://github.com/apps/jive-sh`, App ID 4617825, bot `jive-sh[bot]`).
 */
export const githubIdentity = {
  system: "github",
  name: "GitHub",
  connectHosts: ["extension", "app"],
  signIn: {
    _tag: "Options",
    options: [
      {
        id: GITHUB_PERSONAL_ACCOUNT_OPTION_ID,
        label: "Personal account",
        description: "Sign in with your GitHub account via device authorization (OAuth)",
        declaration: { inputs: [], steps: [{ kind: "device-code" }, { kind: "done" }] },
      },
      {
        id: GITHUB_APP_OPTION_ID,
        label: "Jive GitHub App",
        description: "Install the jive.sh GitHub App (jive-sh[bot]) for org-level permissions and higher rate limits",
        declaration: {
          inputs: [{ name: "organization", input: { _tag: "FreeText" } }],
          steps: [{ kind: "device-code" }, { kind: "done" }],
        },
      },
    ],
  },
  // GitHub's names are owners' logins, so an organization's sign-in acts only on its own repositories' owner.
  reach: "repositoryOwner",
  passkeySites: [],
  pipelineIdentity: {
    issuer: "https://token.actions.githubusercontent.com",
    jwksUrl: "https://token.actions.githubusercontent.com/.well-known/jwks",
    claims: {
      repository: "repository",
      repositoryId: "repository_id",
      repositoryOwnerId: "repository_owner_id",
      workflowRef: "workflow_ref",
      jobWorkflowRef: "job_workflow_ref",
      ref: "ref",
      refProtected: "ref_protected",
      eventName: "event_name",
      runnerEnvironment: "runner_environment",
      environment: "environment",
    },
  },
} as const satisfies ConnectorIdentity & {
  readonly connectHosts: ReadonlyArray<string>;
  readonly pipelineIdentity: GitHostPipelineIdentity;
};
