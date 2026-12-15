import { Effect, Option, Schema } from "effect";
import { connectedAccount } from "../../git-host/account";
import { decoded, isMissing, succeeded } from "./answers";
import { GitHubFailure } from "./failure";
import { GitHubHttp, type GitHubToken } from "./http/interface";
import { isNumericId, parseRepositoryId } from "./names";

const repository = Schema.fromJsonString(Schema.Struct({
  id: Schema.Number,
  node_id: Schema.String,
  full_name: Schema.String,
  owner: Schema.Struct({ id: Schema.Number }),
  default_branch: Schema.String,
}));
const repositoryAccess = Schema.fromJsonString(Schema.Struct({
  id: Schema.Number,
  full_name: Schema.String,
  owner: Schema.Struct({ id: Schema.Number, login: Schema.optionalKey(Schema.String) }),
  archived: Schema.Boolean,
  default_branch: Schema.optionalKey(Schema.String),
  name: Schema.optionalKey(Schema.String),
  permissions: Schema.optionalKey(Schema.Struct({ push: Schema.Boolean })),
}));
const branch = Schema.fromJsonString(Schema.Struct({
  data: Schema.Struct({ node: Schema.NullOr(Schema.Struct({
    id: Schema.String,
    ref: Schema.NullOr(Schema.Struct({
      id: Schema.String,
      name: Schema.String,
      prefix: Schema.String,
      target: Schema.Struct({ oid: Schema.String }),
    })),
  })) }),
}));
const commit = Schema.fromJsonString(Schema.Struct({
  data: Schema.optionalKey(Schema.NullOr(Schema.Struct({
    createCommitOnBranch: Schema.NullOr(Schema.Struct({ commit: Schema.Struct({ oid: Schema.String }) })),
  }))),
  errors: Schema.optionalKey(Schema.Array(Schema.Struct({
    type: Schema.optionalKey(Schema.String),
    path: Schema.optionalKey(Schema.Array(Schema.Unknown)),
  }))),
}));

const findBranch = `query JiveSourceBranch($repository: ID!, $branch: String!) {
  node(id: $repository) {
    ... on Repository {
      id
      ref(qualifiedName: $branch) { id name prefix target { oid } }
    }
  }
}`;
const makeCommit = `mutation JiveSourceCommit($input: CreateCommitOnBranchInput!) {
  createCommitOnBranch(input: $input) { commit { oid } }
}`;
const oid = /^[0-9a-f]{40}$/;
const validBase64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

interface FileAddition {
  readonly path: string;
  /** RFC 4648 base64 of the complete file contents. */
  readonly contents: string;
}

export interface SourceCommit {
  readonly id: string;
  readonly token: GitHubToken;
  readonly immutableIds: ReadonlyArray<string> | null;
  readonly repositoryImmutableId: string;
  readonly ownerImmutableId: string;
  readonly branch: string;
  readonly expectedHead: string;
  readonly title: string;
  readonly files: ReadonlyArray<FileAddition>;
}

type Answer = { readonly status: "committed"; readonly commit: string } |
  { readonly status: "conflict" } | { readonly status: "missing" };

function validFiles(files: ReadonlyArray<FileAddition>): boolean {
  if (files.length === 0 || files.length > 32) return false;
  const paths = new Set<string>();
  let remaining = 1_000_000;
  for (const { path, contents } of files) {
    if (path.length > 512 || !/^[^\\\x00-\x1f\x7f]+$/.test(path) || paths.has(path) ||
        path.split("/").some((part) => part === "" || part === "." || part === ".." || part.toLowerCase() === ".git")) return false;
    remaining -= contents.length;
    if (remaining < 0 || !validBase64.test(contents)) return false;
    paths.add(path);
  }
  return true;
}

const restHead = Schema.fromJsonString(Schema.Struct({ object: Schema.Struct({ sha: Schema.String }) }));
const dispatchedRun = Schema.fromJsonString(Schema.Struct({ workflow_run_id: Schema.Number }));

/** Reads repository access with the same credential that would write the commit. */
export function* sourceWriteAccess(input: Pick<SourceCommit, "token" | "id" | "immutableIds" | "repositoryImmutableId" | "ownerImmutableId"> & {
  readonly verify?: { branch: string; providerAccountId: string };
  readonly currentPins?: (input: { permission: string; immutableId: string; accountId: string }) => Promise<boolean>;
}): Effect.fn.Return<{
  readonly writable: boolean;
  readonly head?: string;
}, GitHubFailure, GitHubHttp> {
  const { token, id, immutableIds, repositoryImmutableId, ownerImmutableId } = input;
  const named = parseRepositoryId(id);
  if (Option.isNone(named) || !isNumericId(repositoryImmutableId) || !isNumericId(ownerImmutableId) ||
      !immutableIds?.includes(repositoryImmutableId)) return { writable: false };
  const { verify, currentPins } = input;
  const current = Effect.promise(() => verify && currentPins ? currentPins({
    permission: "write-source", immutableId: repositoryImmutableId, accountId: verify.providerAccountId,
  }) : Promise.resolve(false));
  if (verify) {
    if (verify.branch !== "main" || !isNumericId(verify.providerAccountId)) return { writable: false };
    const account = yield* connectedAccount({ token, accountId: verify.providerAccountId, current });
    if (account.status !== "connected" || !(yield* current)) return { writable: false };
  }
  const http = yield* GitHubHttp;
  const answer = yield* http.api({ token, method: "GET", path: ["repos", named.value.owner, named.value.name] });
  if (isMissing(answer) || answer.status === 403) return { writable: false };
  if (!succeeded(answer)) return yield* new GitHubFailure({ message: "GitHub did not answer the repository access check" });
  const found = yield* decoded({ schema: repositoryAccess, answer, doing: "checking repository access" });
  const writable = String(found.id) === repositoryImmutableId && String(found.owner.id) === ownerImmutableId &&
    found.full_name.toLowerCase() === id && !found.archived && found.permissions?.push === true;
  if (!verify || !writable) return { writable };
  if (found.default_branch !== verify.branch || found.name?.toLowerCase() !== named.value.name ||
      found.owner.login?.toLowerCase() !== named.value.owner || !(yield* current)) return { writable: false };
  const ref = yield* http.api({
    token, method: "GET", path: ["repos", named.value.owner, named.value.name, "git", "ref", "heads", verify.branch],
  });
  if (ref.status !== 200) return { writable: false };
  const tip = yield* decoded({ schema: restHead, answer: ref, doing: "reading the deployment branch" });
  if (!oid.test(tip.object.sha) || !(yield* current)) return { writable: false };
  return { writable: true, head: tip.object.sha };
}

/** Dispatches only the standard caller in the pinned repository. The callback must use the returned run ID. */
export function* dispatchLockPreparation(input: Omit<SourceCommit, "title" | "files"> & {
  readonly package: string;
  readonly version: string;
}): Effect.fn.Return<{ readonly status: "dispatched"; readonly runId: string } |
  { readonly status: "conflict" } | { readonly status: "missing" }, GitHubFailure, GitHubHttp> {
  const { token, id, immutableIds, repositoryImmutableId, ownerImmutableId, expectedHead, branch } = input;
  const named = parseRepositoryId(id);
  if (Option.isNone(named) || !isNumericId(repositoryImmutableId) || !isNumericId(ownerImmutableId) ||
      !immutableIds?.includes(repositoryImmutableId) || !oid.test(expectedHead) || branch !== "main" ||
      !/^jive-(?:connector|agentic-workflow)-[a-z0-9]+(?:-[a-z0-9]+)*$/.test(input.package) || input.package.length > 214 ||
      !/^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.+-]+)?$/.test(input.version) || input.version.length > 128) {
    return yield* new GitHubFailure({ message: "Invalid pinned lock preparation dispatch" });
  }
  const http = yield* GitHubHttp;
  const path = ["repos", named.value.owner, named.value.name];
  const found = yield* http.api({ token, method: "GET", path });
  if (isMissing(found)) return { status: "missing" };
  if (!succeeded(found)) return yield* new GitHubFailure({ message: "GitHub refused to read the repository for lock preparation" });
  const entry = yield* decoded({ schema: repository, answer: found, doing: "reading the preparation repository" });
  if (String(entry.id) !== repositoryImmutableId || String(entry.owner.id) !== ownerImmutableId ||
      entry.full_name.toLowerCase() !== id) return { status: "missing" };
  if (entry.default_branch !== branch) return { status: "conflict" };
  const head = yield* http.api({ token, method: "GET", path: [...path, "git", "ref", "heads", branch] });
  if (isMissing(head)) return { status: "missing" };
  if (!succeeded(head)) return yield* new GitHubFailure({ message: "GitHub refused to read the preparation branch" });
  const tip = yield* decoded({ schema: restHead, answer: head, doing: "reading the preparation branch" });
  if (tip.object.sha !== expectedHead) return { status: "conflict" };
  const sent = yield* http.api({
    token, method: "POST", path: [...path, "actions", "workflows", "pipeline.yml", "dispatches"],
    body: { ref: branch, return_run_details: true, inputs: {
      package: input.package, version: input.version, expected_head: expectedHead,
    } },
  });
  if (sent.status !== 200) return yield* new GitHubFailure({ message: "GitHub returned no bindable workflow run" });
  const { workflow_run_id: runId } = yield* decoded({ schema: dispatchedRun, answer: sent, doing: "reading the dispatched workflow run" });
  if (!Number.isSafeInteger(runId) || runId < 1) return yield* new GitHubFailure({ message: "GitHub returned no valid workflow run ID" });
  return { status: "dispatched", runId: String(runId) };
}

/** Authorizes the numeric repository ID, then appends through that repository's GitHub Ref ID and exact old head. */
export function* commitSource(input: SourceCommit): Effect.fn.Return<Answer, GitHubFailure, GitHubHttp> {
  const { token, id, immutableIds, repositoryImmutableId, ownerImmutableId, expectedHead, title, files } = input;
  const named = parseRepositoryId(id);
  if (Option.isNone(named) || !isNumericId(repositoryImmutableId) || !isNumericId(ownerImmutableId) ||
      !immutableIds?.includes(repositoryImmutableId)) {
    return yield* new GitHubFailure({ message: "Writing source requires a grant pinned to this GitHub repository" });
  }
  const branchName = input.branch;
  if (!oid.test(expectedHead) || !/^[A-Za-z0-9._/-]{1,255}$/.test(branchName) ||
      title.trim() === "" || title.length > 200 || /[\x00-\x1f\x7f]/.test(title) || !validFiles(files)) {
    return yield* new GitHubFailure({ message: "The source commit's branch, expected head, title or files are invalid" });
  }

  const { owner, name } = named.value;
  const http = yield* GitHubHttp;
  const found = yield* http.api({ token, method: "GET", path: ["repos", owner, name] });
  if (isMissing(found)) return { status: "missing" };
  if (!succeeded(found)) return yield* new GitHubFailure({ message: "GitHub refused to read the repository for this commit" });
  const entry = yield* decoded({ schema: repository, answer: found, doing: "reading the source repository" });
  if (String(entry.id) !== repositoryImmutableId || String(entry.owner.id) !== ownerImmutableId ||
      entry.full_name.toLowerCase() !== id) return { status: "missing" };
  if (entry.default_branch !== branchName) return { status: "conflict" };

  const resolved = yield* http.api({
    token, method: "POST", path: ["graphql"],
    body: { query: findBranch, variables: { repository: entry.node_id, branch: "refs/heads/" + branchName } },
  });
  if (!succeeded(resolved)) return yield* new GitHubFailure({ message: "GitHub refused to resolve the branch for this commit" });
  const { data: { node } } = yield* decoded({ schema: branch, answer: resolved, doing: "resolving the source branch" });
  if (!node?.ref || node.id !== entry.node_id || node.ref.name !== branchName || node.ref.prefix !== "refs/heads/") return { status: "missing" };
  if (node.ref.target.oid !== expectedHead) return { status: "conflict" };

  const written = yield* http.api({
    token, method: "POST", path: ["graphql"],
    body: { query: makeCommit, variables: { input: {
      branch: { id: node.ref.id }, expectedHeadOid: expectedHead,
      message: { headline: title }, fileChanges: { additions: files },
    } } },
  });
  if (written.status === 409) return { status: "conflict" };
  if (!succeeded(written)) return yield* new GitHubFailure({ message: "GitHub refused to append the prepared commit" });
  const { data, errors } = yield* decoded({ schema: commit, answer: written, doing: "appending the source commit" });
  if (errors?.length) {
    // GitHub returns a null mutation result and STALE_DATA on the mutation field when its head check fails.
    if (data?.createCommitOnBranch === null && errors.every(({ type, path }) =>
      type === "STALE_DATA" && path?.length === 1 && path[0] === "createCommitOnBranch")) return { status: "conflict" };
    return yield* new GitHubFailure({ message: "GitHub refused to append the prepared commit" });
  }
  const commitId = data?.createCommitOnBranch?.commit.oid;
  if (commitId === undefined || !oid.test(commitId)) {
    return yield* new GitHubFailure({ message: "GitHub returned no valid commit ID" });
  }
  return { status: "committed", commit: commitId };
}
