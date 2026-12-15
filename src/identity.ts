import type { ConnectorIdentity } from "jive-abstract-connector";
import type { GitHostPipelineIdentity } from "jive-abstract-resource-provider-git-host";

/** The app uses device authorization. The extension uses the browser authorization redirect. */
export const githubIdentity = {
  system: "github",
  name: "GitHub",
  sourceWriteAccessVersion: 1,
  connectHosts: ["extension", "app"],
  connect: { inputs: [], steps: [{ kind: "device-code" }, { kind: "done" }] },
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
  readonly sourceWriteAccessVersion: 1;
};
