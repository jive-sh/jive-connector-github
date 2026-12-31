import { Array as Arr, Option, Schema, type Effect } from "effect";
import { decoded, reasonOf, succeeded, unexpected } from "./answers";
import type { GitHubFailure } from "./failure";
import { GitHubHttp, type GitHubAnswer, type GitHubToken } from "./http/interface";
import type { RepositoryName } from "./names";
import { PER_PAGE, restOfPages } from "./pages";

/**
 * A default branch nobody may force-push or delete, administrators included. It is a repository ruleset with nobody on
 * its bypass list: it adds to what a repository already has, while branch protection's one PUT replaces all of it.
 */

const RULESET_NAME = "protect default branch";
/** GitHub's rule types for the two protections. */
const RULES = ["deletion", "non_fast_forward"] as const;
const SIGNATURE_RULE = "required_signatures";
const RECENT_COMMIT_COUNT = 5;

const RecentCommits = Schema.fromJsonString(
  Schema.Array(
    Schema.Struct({
      commit: Schema.Struct({
        verification: Schema.OptionFromOptionalKey(Schema.Struct({ verified: Schema.Boolean, reason: Schema.OptionFromOptionalKey(Schema.String) })),
      }),
    }),
  ),
);
const BranchRules = Schema.fromJsonString(Schema.Array(Schema.Struct({ type: Schema.String, ruleset_id: Schema.OptionFromOptionalKey(Schema.Number) })));
/** `bypass_actors` is only in the answer to someone who may change the ruleset. */
const Ruleset = Schema.fromJsonString(
  Schema.Struct({
    enforcement: Schema.String,
    bypass_actors: Schema.OptionFromOptionalKey(Schema.Array(Schema.Unknown)),
    target: Schema.OptionFromOptionalKey(Schema.String),
    conditions: Schema.OptionFromOptionalKey(
      Schema.Struct({
        ref_name: Schema.OptionFromOptionalKey(Schema.Struct({ include: Schema.Array(Schema.String), exclude: Schema.Array(Schema.String) })),
      }),
    ),
  }),
);
const BranchProtection = Schema.fromJsonString(
  Schema.Struct({
    enforce_admins: Schema.Struct({ enabled: Schema.Boolean }),
    allow_force_pushes: Schema.Struct({ enabled: Schema.Boolean }),
    allow_deletions: Schema.Struct({ enabled: Schema.Boolean }),
  }),
);

export interface ProtectedBranch {
  readonly token: GitHubToken;
  readonly repository: RepositoryName;
  readonly branch: string;
}

/** A plan without the feature ("Upgrade to GitHub Pro or make this repository public"), not any other 403. */
export const isPlanRefusal = (answer: GitHubAnswer): boolean => answer.status === 403 && /\bupgrade\b/i.test(reasonOf(answer));

/** Such a plan, or a branch with no protection, protects nothing. Any other refusal says nothing either way. */
const protectsNothing = (answer: GitHubAnswer): boolean => answer.status === 404 || isPlanRefusal(answer);

/** The default branch also sees every rule covering all branches. Check each candidate's scope and bypass list once. */
function* enforcedRules(
  { token, repository: { owner, name }, branch }: ProtectedBranch,
  types: ReadonlyArray<string>,
): Effect.fn.Return<ReadonlySet<string>, GitHubFailure, GitHubHttp> {
  const doing = "reading the branch's rules";
  const http = yield* GitHubHttp;
  const path = ["repos", owner, name, "rules", "branches", branch];
  const answer = yield* http.read({ token, path, query: { per_page: String(PER_PAGE) } });
  const enforced = new Set<string>();
  if (protectsNothing(answer)) return enforced;
  if (!succeeded(answer)) return yield* unexpected({ answer, doing });
  const rules = yield* restOfPages({ token, path, query: {}, schema: BranchRules, doing }, answer);
  const candidates = new Set(Arr.getSomes(rules.filter((rule) => types.includes(rule.type)).map((rule) => rule.ruleset_id)));
  for (const id of candidates) {
    const ruleset = yield* http.read({ token, path: ["repos", owner, name, "rulesets", String(id)], query: {} });
    if (protectsNothing(ruleset)) continue;
    if (!succeeded(ruleset)) return yield* unexpected({ answer: ruleset, doing });
    const detail = yield* decoded({ schema: Ruleset, answer: ruleset, doing });
    if (detail.enforcement !== "active" || !Option.exists(detail.bypass_actors, (actors) => actors.length === 0)) continue;
    const maybeRefs = Option.flatMap(detail.conditions, (conditions) => conditions.ref_name);
    const includesAll = Option.exists(maybeRefs, ({ include, exclude }) => include.includes("~ALL") && exclude.length === 0);
    for (const rule of rules) {
      if (!Option.contains(rule.ruleset_id, id)) continue;
      if (rule.type === SIGNATURE_RULE && (!Option.contains(detail.target, "branch") || !includesAll)) continue;
      enforced.add(rule.type);
    }
  }
  return enforced;
}

function* branchProtectionProtects({ token, repository: { owner, name }, branch }: ProtectedBranch): Effect.fn.Return<boolean, GitHubFailure, GitHubHttp> {
  const doing = "reading the branch's protection";
  const http = yield* GitHubHttp;
  const answer = yield* http.read({ token, path: ["repos", owner, name, "branches", branch, "protection"], query: {} });
  if (protectsNothing(answer)) return false;
  if (!succeeded(answer)) return yield* unexpected({ answer, doing });
  const protection = yield* decoded({ schema: BranchProtection, answer, doing });
  return protection.enforce_admins.enabled && !protection.allow_force_pushes.enabled && !protection.allow_deletions.enabled;
}

/** Whether GitHub refuses a force push to the branch and its deletion, to administrators too. */
function* defaultBranchProtected(target: ProtectedBranch, rules: ReadonlySet<string>): Effect.fn.Return<boolean, GitHubFailure, GitHubHttp> {
  if (RULES.every((type) => rules.has(type))) return true;
  return yield* branchProtectionProtects(target);
}

export function* isProtected(target: ProtectedBranch): Effect.fn.Return<boolean, GitHubFailure, GitHubHttp> {
  return yield* defaultBranchProtected(target, yield* enforcedRules(target, RULES));
}

export function* requiresSignedCommits(target: ProtectedBranch): Effect.fn.Return<boolean, GitHubFailure, GitHubHttp> {
  return (yield* enforcedRules(target, [SIGNATURE_RULE])).has(SIGNATURE_RULE);
}

interface RepositoryProtection {
  readonly protected: boolean;
  readonly requireSignedCommits: boolean;
}

export function* repositoryProtection(target: ProtectedBranch): Effect.fn.Return<RepositoryProtection, GitHubFailure, GitHubHttp> {
  const rules = yield* enforcedRules(target, [...RULES, SIGNATURE_RULE]);
  return { protected: yield* defaultBranchProtected(target, rules), requireSignedCommits: rules.has(SIGNATURE_RULE) };
}

export type Protected = { readonly status: "protected" } | { readonly status: "refused"; readonly reason: string };

/** Protects the default branch unless it already is, and reads the result back rather than trusting the answer. */
export function* protect(target: ProtectedBranch): Effect.fn.Return<Protected, GitHubFailure, GitHubHttp> {
  if (yield* isProtected(target)) return { status: "protected" };
  const {
    token,
    repository: { owner, name },
  } = target;
  const http = yield* GitHubHttp;
  const answer = yield* http.write({
    token,
    method: "POST",
    path: ["repos", owner, name, "rulesets"],
    body: {
      name: RULESET_NAME,
      target: "branch",
      enforcement: "active",
      bypass_actors: [],
      conditions: { ref_name: { include: ["~DEFAULT_BRANCH"], exclude: [] } },
      rules: RULES.map((type) => ({ type })),
    },
  });
  if (answer.status === 403 || answer.status === 404 || answer.status === 422) {
    return { status: "refused", reason: `GitHub refused to protect ${owner}/${name}'s default branch: ${reasonOf(answer)}` };
  }
  if (!succeeded(answer)) return yield* unexpected({ answer, doing: "protecting the default branch" });
  return (yield* isProtected(target))
    ? { status: "protected" }
    : { status: "refused", reason: `GitHub accepted the rules, but ${owner}/${name}'s default branch isn't protected by them` };
}

export function* signingRefusal(target: ProtectedBranch): Effect.fn.Return<Option.Option<string>, GitHubFailure, GitHubHttp> {
  const {
    token,
    repository: { owner, name },
    branch,
  } = target;
  const http = yield* GitHubHttp;
  const answer = yield* http.read({ token, path: ["repos", owner, name, "commits"], query: { sha: branch, per_page: String(RECENT_COMMIT_COUNT) } });
  if (answer.status === 409) return Option.none();
  if (answer.status === 403 || answer.status === 404 || answer.status === 422) {
    return Option.some(`GitHub refused to list recent commits on ${owner}/${name} (${branch}): ${reasonOf(answer)}`);
  }
  const doing = "reading recent commits";
  if (!succeeded(answer)) return yield* unexpected({ answer, doing });
  const commits = yield* decoded({ schema: RecentCommits, answer, doing });
  const maybeHead = Arr.head(commits);
  if (Option.isNone(maybeHead)) return Option.none();

  // A verified merge from GitHub can hide a signing key it didn't recognize on the preceding commits.
  const hasUnknownKey = commits.some(({ commit }) =>
    Option.exists(commit.verification, (verification) => !verification.verified && Option.contains(verification.reason, "unknown_key")),
  );
  const maybeVerification = maybeHead.value.commit.verification;
  if (!hasUnknownKey && Option.exists(maybeVerification, (verification) => verification.verified)) return Option.none();
  const maybeReason = Option.flatMap(maybeVerification, (verification) => verification.reason);
  const reason = hasUnknownKey ? "unknown_key" : Option.getOrElse(maybeReason, () => "unverified");
  const advice = "Register the signing key on GitHub before enabling signed-commit enforcement.";
  return Option.some(`Recent commits on ${owner}/${name} (${branch}) aren't verified by GitHub (${reason}). ${advice}`);
}

export function* addSigningRuleset(target: ProtectedBranch): Effect.fn.Return<Protected, GitHubFailure, GitHubHttp> {
  const {
    token,
    repository: { owner, name },
  } = target;
  const http = yield* GitHubHttp;
  const answer = yield* http.write({
    token,
    method: "POST",
    path: ["repos", owner, name, "rulesets"],
    body: {
      name: "require signed commits",
      target: "branch",
      enforcement: "active",
      bypass_actors: [],
      conditions: { ref_name: { include: ["~ALL"], exclude: [] } },
      rules: [{ type: SIGNATURE_RULE }],
    },
  });
  if (answer.status === 403 || answer.status === 404 || answer.status === 422) {
    return { status: "refused", reason: `GitHub refused to require signed commits on ${owner}/${name}: ${reasonOf(answer)}` };
  }
  if (!succeeded(answer)) return yield* unexpected({ answer, doing: "requiring signed commits" });
  return (yield* requiresSignedCommits(target))
    ? { status: "protected" }
    : { status: "refused", reason: `GitHub accepted the rules, but signed commits aren't required on every branch of ${owner}/${name}` };
}
