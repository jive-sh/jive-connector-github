import { Option, Schema, pipe, type Effect } from "effect";
import { decoded, isMissing, succeeded } from "./answers";
import { gitHubFailure, type GitHubFailure } from "./failure";
import { GitHubHttp, type GitHubToken } from "./http/interface";
import { hasControlCharacter, isNumericId, parseRepositoryId } from "./names";

const repository = Schema.fromJsonString(
  Schema.Struct({
    id: Schema.Number,
    node_id: Schema.String,
    full_name: Schema.String,
    owner: Schema.Struct({ id: Schema.Number }),
    default_branch: Schema.String,
  }),
);
const repositoryAccess = Schema.fromJsonString(
  Schema.Struct({
    id: Schema.Number,
    full_name: Schema.String,
    owner: Schema.Struct({ id: Schema.Number }),
    archived: Schema.Boolean,
    permissions: Schema.OptionFromOptionalKey(Schema.Struct({ push: Schema.Boolean })),
  }),
);
const branch = Schema.fromJsonString(
  Schema.Struct({
    data: Schema.Struct({
      node: Schema.OptionFromNullOr(
        Schema.Struct({
          id: Schema.String,
          ref: Schema.OptionFromNullOr(
            Schema.Struct({
              id: Schema.String,
              name: Schema.String,
              prefix: Schema.String,
              target: Schema.Struct({ oid: Schema.String }),
            }),
          ),
        }),
      ),
    }),
  }),
);
const commit = Schema.fromJsonString(
  Schema.Struct({
    data: Schema.OptionFromOptionalNullOr(
      Schema.Struct({
        createCommitOnBranch: Schema.OptionFromNullOr(Schema.Struct({ commit: Schema.Struct({ oid: Schema.String }) })),
      }),
    ),
    errors: Schema.OptionFromOptionalKey(
      Schema.Array(
        Schema.Struct({
          type: Schema.OptionFromOptionalKey(Schema.String),
          path: Schema.OptionFromOptionalKey(Schema.Array(Schema.Unknown)),
        }),
      ),
    ),
  }),
);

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
  readonly maybeImmutableIds: Option.Option<ReadonlyArray<string>>;
  readonly repositoryImmutableId: string;
  readonly ownerImmutableId: string;
  readonly branch: string;
  readonly expectedHead: string;
  readonly title: string;
  readonly files: ReadonlyArray<FileAddition>;
}

type Answer = { readonly status: "committed"; readonly commit: string } | { readonly status: "conflict" } | { readonly status: "missing" };

function validFiles(files: ReadonlyArray<FileAddition>): boolean {
  if (files.length === 0 || files.length > 32) return false;
  const paths = new Set<string>();
  let remaining = 1_000_000;
  for (const { path, contents } of files) {
    if (
      path.length > 512 ||
      path.includes("\\") ||
      hasControlCharacter(path) ||
      paths.has(path) ||
      path.split("/").some((part) => part === "" || part === "." || part === ".." || part.toLowerCase() === ".git")
    )
      return false;
    remaining -= contents.length;
    if (remaining < 0 || !validBase64.test(contents)) return false;
    paths.add(path);
  }
  return true;
}

const restHead = Schema.fromJsonString(Schema.Struct({ object: Schema.Struct({ sha: Schema.String }) }));
const dispatchedRun = Schema.fromJsonString(Schema.Struct({ workflow_run_id: Schema.Number }));

/** Reads repository access with the same credential that would write the commit. */
export function* sourceWriteAccess(
  input: Pick<SourceCommit, "token" | "id" | "maybeImmutableIds" | "repositoryImmutableId" | "ownerImmutableId">,
): Effect.fn.Return<
  {
    readonly writable: boolean;
  },
  GitHubFailure,
  GitHubHttp
> {
  const { token, id, maybeImmutableIds, repositoryImmutableId, ownerImmutableId } = input;
  const maybeName = parseRepositoryId(id);
  if (
    Option.isNone(maybeName) ||
    !isNumericId(repositoryImmutableId) ||
    !isNumericId(ownerImmutableId) ||
    !Option.exists(maybeImmutableIds, (pinned) => pinned.includes(repositoryImmutableId))
  )
    return { writable: false };
  const http = yield* GitHubHttp;
  const answer = yield* http.read({ token, path: ["repos", maybeName.value.owner, maybeName.value.name], query: {} });
  if (isMissing(answer) || answer.status === 403) return { writable: false };
  if (!succeeded(answer)) return yield* gitHubFailure("GitHub did not answer the repository access check");
  const found = yield* decoded({ schema: repositoryAccess, answer, doing: "checking repository access" });
  return {
    writable:
      String(found.id) === repositoryImmutableId &&
      String(found.owner.id) === ownerImmutableId &&
      found.full_name.toLowerCase() === id &&
      !found.archived &&
      Option.exists(found.permissions, ({ push }) => push),
  };
}

/** Dispatches only the standard caller in the pinned repository. The callback must use the returned run ID. */
export function* dispatchLockPreparation(
  input: Omit<SourceCommit, "title" | "files"> & {
    readonly package: string;
    readonly version: string;
  },
): Effect.fn.Return<
  { readonly status: "dispatched"; readonly runId: string } | { readonly status: "conflict" } | { readonly status: "missing" },
  GitHubFailure,
  GitHubHttp
> {
  const { token, id, maybeImmutableIds, repositoryImmutableId, ownerImmutableId, expectedHead, branch } = input;
  const maybeName = parseRepositoryId(id);
  if (
    Option.isNone(maybeName) ||
    !isNumericId(repositoryImmutableId) ||
    !isNumericId(ownerImmutableId) ||
    !Option.exists(maybeImmutableIds, (pinned) => pinned.includes(repositoryImmutableId)) ||
    !oid.test(expectedHead) ||
    branch !== "main" ||
    !/^jive-(?:connector|agentic-workflow)-[a-z0-9]+(?:-[a-z0-9]+)*$/.test(input.package) ||
    input.package.length > 214 ||
    !/^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.+-]+)?$/.test(input.version) ||
    input.version.length > 128
  ) {
    return yield* gitHubFailure("Invalid pinned lock preparation dispatch");
  }
  const http = yield* GitHubHttp;
  const path = ["repos", maybeName.value.owner, maybeName.value.name];
  const found = yield* http.read({ token, path, query: {} });
  if (isMissing(found)) return { status: "missing" };
  if (!succeeded(found)) return yield* gitHubFailure("GitHub refused to read the repository for lock preparation");
  const entry = yield* decoded({ schema: repository, answer: found, doing: "reading the preparation repository" });
  if (String(entry.id) !== repositoryImmutableId || String(entry.owner.id) !== ownerImmutableId || entry.full_name.toLowerCase() !== id)
    return { status: "missing" };
  if (entry.default_branch !== branch) return { status: "conflict" };
  const head = yield* http.read({ token, path: [...path, "git", "ref", "heads", branch], query: {} });
  if (isMissing(head)) return { status: "missing" };
  if (!succeeded(head)) return yield* gitHubFailure("GitHub refused to read the preparation branch");
  const tip = yield* decoded({ schema: restHead, answer: head, doing: "reading the preparation branch" });
  if (tip.object.sha !== expectedHead) return { status: "conflict" };
  const sent = yield* http.write({
    token,
    method: "POST",
    path: [...path, "actions", "workflows", "pipeline.yml", "dispatches"],
    body: {
      ref: branch,
      return_run_details: true,
      inputs: {
        package: input.package,
        version: input.version,
        expected_head: expectedHead,
      },
    },
  });
  if (sent.status !== 200) return yield* gitHubFailure("GitHub returned no bindable workflow run");
  const { workflow_run_id: runId } = yield* decoded({ schema: dispatchedRun, answer: sent, doing: "reading the dispatched workflow run" });
  if (!Number.isSafeInteger(runId) || runId < 1) return yield* gitHubFailure("GitHub returned no valid workflow run ID");
  return { status: "dispatched", runId: String(runId) };
}

/** Authorizes the numeric repository ID, then appends through that repository's GitHub Ref ID and exact old head. */
export function* commitSource(input: SourceCommit): Effect.fn.Return<Answer, GitHubFailure, GitHubHttp> {
  const { token, id, maybeImmutableIds, repositoryImmutableId, ownerImmutableId, expectedHead, title, files } = input;
  const maybeName = parseRepositoryId(id);
  if (
    Option.isNone(maybeName) ||
    !isNumericId(repositoryImmutableId) ||
    !isNumericId(ownerImmutableId) ||
    !Option.exists(maybeImmutableIds, (pinned) => pinned.includes(repositoryImmutableId))
  ) {
    return yield* gitHubFailure("Writing source requires a grant pinned to this GitHub repository");
  }
  const branchName = input.branch;
  if (
    !oid.test(expectedHead) ||
    !/^[A-Za-z0-9._/-]{1,255}$/.test(branchName) ||
    title.trim() === "" ||
    title.length > 200 ||
    hasControlCharacter(title) ||
    !validFiles(files)
  ) {
    return yield* gitHubFailure("The source commit's branch, expected head, title or files are invalid");
  }

  const { owner, name } = maybeName.value;
  const http = yield* GitHubHttp;
  const found = yield* http.read({ token, path: ["repos", owner, name], query: {} });
  if (isMissing(found)) return { status: "missing" };
  if (!succeeded(found)) return yield* gitHubFailure("GitHub refused to read the repository for this commit");
  const entry = yield* decoded({ schema: repository, answer: found, doing: "reading the source repository" });
  if (String(entry.id) !== repositoryImmutableId || String(entry.owner.id) !== ownerImmutableId || entry.full_name.toLowerCase() !== id)
    return { status: "missing" };
  if (entry.default_branch !== branchName) return { status: "conflict" };

  const resolved = yield* http.write({
    token,
    method: "POST",
    path: ["graphql"],
    body: { query: findBranch, variables: { repository: entry.node_id, branch: "refs/heads/" + branchName } },
  });
  if (!succeeded(resolved)) return yield* gitHubFailure("GitHub refused to resolve the branch for this commit");
  const {
    data: { node },
  } = yield* decoded({ schema: branch, answer: resolved, doing: "resolving the source branch" });
  const maybeRef = pipe(
    node,
    Option.filter((one) => one.id === entry.node_id),
    Option.flatMap(({ ref }) => ref),
    Option.filter((ref) => ref.name === branchName && ref.prefix === "refs/heads/"),
  );
  if (Option.isNone(maybeRef)) return { status: "missing" };
  if (maybeRef.value.target.oid !== expectedHead) return { status: "conflict" };

  const written = yield* http.write({
    token,
    method: "POST",
    path: ["graphql"],
    body: {
      query: makeCommit,
      variables: {
        input: {
          branch: { id: maybeRef.value.id },
          expectedHeadOid: expectedHead,
          message: { headline: title },
          fileChanges: { additions: files },
        },
      },
    },
  });
  if (written.status === 409) return { status: "conflict" };
  if (!succeeded(written)) return yield* gitHubFailure("GitHub refused to append the prepared commit");
  const { data, errors } = yield* decoded({ schema: commit, answer: written, doing: "appending the source commit" });
  const failures = Option.getOrElse(errors, () => []);
  if (failures.length > 0) {
    // GitHub returns a null mutation result and STALE_DATA on the mutation field when its head check fails.
    if (
      Option.exists(data, ({ createCommitOnBranch }) => Option.isNone(createCommitOnBranch)) &&
      failures.every(
        ({ type, path }) =>
          Option.contains(type, "STALE_DATA") && Option.exists(path, (fields) => fields.length === 1 && fields.includes("createCommitOnBranch")),
      )
    )
      return { status: "conflict" };
    return yield* gitHubFailure("GitHub refused to append the prepared commit");
  }
  const maybeCommit = pipe(
    data,
    Option.flatMap(({ createCommitOnBranch }) => createCommitOnBranch),
    Option.filter(({ commit: { oid: commitId } }) => oid.test(commitId)),
  );
  if (Option.isNone(maybeCommit)) {
    return yield* gitHubFailure("GitHub returned no valid commit ID");
  }
  return { status: "committed", commit: maybeCommit.value.commit.oid };
}
