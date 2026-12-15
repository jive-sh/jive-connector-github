import { Option, Schema } from "effect";
import type { ResourceTypeRef } from "jive-abstract-connector";
import { gitHost } from "jive-abstract-resource-provider-git-host";

/** Proposed installation option. This choice must never be selected by enabling all repository resources. */
const consent = "Allow Jive to read and add SSH authentication and signing keys on my GitHub account";
export const githubGitHost = {
  consent,
  registration: {
    name: "registerOrganizationSshKey",
    input: {
      _tag: "Choice",
      options: ["No", consent],
    },
  },
} as const;

export const Registration = Schema.Struct({
  binding: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
  attempt: Schema.String.check(Schema.isPattern(/^[a-f0-9-]{36}$/)),
});
export type Registration = typeof Registration.Type;

// The device flow persists and compares only requested pairs when resuming a pending sign-in.
// Keep this private selection out of offers, connection resources and grants.
const approval = "git-host/ensureOrganizationSshKey";
const decode = Schema.decodeUnknownOption(Schema.fromJsonString(Registration), { onExcessProperty: "error" });
export const isApproval = (one: ResourceTypeRef) => one.provider === approval;
export const approvalFor = (binding: string): ResourceTypeRef => ({
  provider: approval, resourceType: JSON.stringify({ binding, attempt: crypto.randomUUID() }),
});

export function deviceSelection(requested: ReadonlyArray<ResourceTypeRef>) {
  const resources = requested.filter((one) => !isApproval(one));
  const approvals = requested.filter(isApproval);
  if (!approvals.length) return { resources, registration: Option.none<Registration>() };
  const registration = decode(approvals[0]!.resourceType);
  if (approvals.length !== 1 || Option.isNone(registration) ||
      !resources.some((one) => one.provider === gitHost.kind && one.resourceType === gitHost.connectionHooks.ensureOrganizationSshKey.resourceType)) {
    return null;
  }
  return { resources, registration };
}
