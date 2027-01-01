import type { ConnectorIdentity } from "jive-abstract-connector";
import type { GitHostPipelineIdentity } from "jive-resource-provider-git-host";

export const INDIVIDUAL_ACCOUNT_OPTION_ID = "individual-account";
/** Backward-compatible alias for `INDIVIDUAL_ACCOUNT_OPTION_ID` (`"individual-account"`). */
export const PERSONAL_ACCOUNT_OPTION_ID = INDIVIDUAL_ACCOUNT_OPTION_ID;
export const GITHUB_INDIVIDUAL_ACCOUNT_OPTION_ID = INDIVIDUAL_ACCOUNT_OPTION_ID;
/** Backward-compatible alias for `GITHUB_INDIVIDUAL_ACCOUNT_OPTION_ID` (`"individual-account"`). */
export const GITHUB_PERSONAL_ACCOUNT_OPTION_ID = INDIVIDUAL_ACCOUNT_OPTION_ID;
export const GITHUB_CUSTOM_APP_OPTION_ID = "custom-app";
export const GITHUB_APP_OPTION_ID = "jive-app";

/**
 * GitHub offers three built-in connection options:
 * - `individual-account`: GitHub CLI OAuth device authorization (extension uses browser OAuth redirect).
 * - `custom-app`: the organization's own GitHub App (private key and webhook secret stay sealed in its Convex server).
 * - `jive-app`: shared Jive GitHub App (`https://github.com/apps/clanker-jive`, App ID 4617825, bot `clanker-jive[bot]`).
 */
export const githubIdentity = {
  system: "github",
  name: "GitHub",
  connectHosts: ["extension", "app"],
  signIn: {
    _tag: "Options",
    options: [
      {
        id: INDIVIDUAL_ACCOUNT_OPTION_ID,
        label: "Individual account",
        description: "Sign in with your GitHub account via device authorization (OAuth)",
        canonicalType: "personal",
        declaration: { signInHost: "github.com", inputs: [], steps: [{ kind: "device-code" }, { kind: "done" }] },
      },
      {
        id: GITHUB_CUSTOM_APP_OPTION_ID,
        label: "Custom GitHub App",
        description: "Connect your organization's own GitHub App (private key and webhook secret stay sealed in your organization's Convex server).",
        canonicalType: "custom-app",
        declaration: {
          instructions: [
            "Guided setup for your organization's own GitHub App (no manual Convex environment variables required):",
            "",
            "1. Create or open your GitHub App at https://github.com/settings/apps/new (or under your GitHub organization's Settings -> Developer settings -> GitHub Apps):",
            "   - Repository permissions:",
            "     • Contents: Read and write",
            "     • Pull requests: Read and write",
            "     • Issues: Read and write",
            "     • Commit statuses: Read and write",
            "     • Checks: Read-only",
            "     • Actions: Read and write (for workflow dispatch; Read-only if not dispatching)",
            "     • Workflows: Read and write",
            "     • Administration: Read and write (for repo creation/rulesets; Read-only for read-only orgs)",
            "     • Metadata: Read-only",
            "     • Pages: Read and write (if publishing GitHub Pages)",
            "   - Organization permissions: Members: Read-only (if enabling organization resource)",
            "   - Subscribe to events: Pull request, Push, Issue comment",
            "   - Webhook: Active",
            "   - Webhook URL: {{webhookUrl}}",
            "   - Webhook secret: generate a strong random secret and enter it below (sealed inside this connection)",
            '2. Click "Generate a private key" on the GitHub App settings page to download the .pem file.',
            "3. Install the GitHub App on your GitHub organization/repositories and copy the Installation ID from the URL (https://github.com/organizations/<org>/settings/installations/<installationId>).",
          ].join("\n"),
          inputs: [
            {
              name: "appId",
              input: { _tag: "FreeText" },
              label: "GitHub App ID",
              description: "Numeric App ID from your GitHub App's General settings page.",
            },
            {
              name: "installationId",
              input: { _tag: "FreeText" },
              label: "Installation ID",
              description: "Numeric Installation ID from the GitHub App installation URL.",
            },
            {
              name: "privateKey",
              input: { _tag: "FreeText" },
              label: "Private key (.pem)",
              description: "Path to the downloaded .pem file (e.g. @/path/to/app.pem), or paste PEM / \\n-escaped PEM / base64-encoded PEM.",
              secret: true,
              file: true,
              multiline: true,
            },
            {
              name: "webhookSecret",
              input: { _tag: "FreeText" },
              label: "Webhook secret",
              description: "Webhook signing secret configured on your GitHub App (sealed inside this connection; leave blank to skip).",
              optional: true,
              secret: true,
            },
          ],
          steps: [{ kind: "done" }],
        },
      },
      {
        id: GITHUB_APP_OPTION_ID,
        label: "Jive GitHub App",
        description: "Install the shared Jive GitHub App (clanker-jive) for short-lived scoped tokens.",
        canonicalType: "app",
        declaration: {
          signInHost: "github.com",
          deviceCodeHasUserCode: false,
          inputs: [{ name: "organization", input: { _tag: "FreeText" } }],
          steps: [{ kind: "device-code" }, { kind: "done" }],
        },
      },
    ],
  },
  // GitHub's names are owners' logins, so an organization's sign-in acts only on its own repositories' owner.
  reach: "repositoryOwner",
  passkeySites: [],
  webhookIngress: {
    connector: "github",
    edgeVerify: [
      {
        kind: "ip-allowlist-feed",
        url: "https://api.github.com/meta",
        jsonPath: ["hooks"],
        refreshIntervalSeconds: 3600,
      },
    ],
    handshake: { kind: "header-equals-ok", header: "x-github-event", value: "ping" },
    routingKey: { from: "jsonPath", path: ["installation", "id"] },
    deliveryId: { from: "header", name: "x-github-delivery" },
    maxBodyBytes: 1_048_576,
  },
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
