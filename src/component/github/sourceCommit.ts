import { Option, Schema, pipe, type Effect } from "effect";
import { reachIncludes } from "jive-abstract-connector";
import { decoded, isMissing, succeeded } from "./answers";
import type { RepositoryPin } from "./checkRuns";
import { gitHubFailure, outsideReach, type GitHubFailure } from "./failure";
import { GitHubHttp, type GitHubToken } from "./http/interface";
import { hasControlCharacter, isBase64, isNumericId, isObjectId, parseRepositoryId, repositoryId } from "./names";

const repository = Schema.fromJsonString(
  Schema.Struct({
    id: Schema.Number,
    node_id: Schema.String,
    full_name: Schema.String,
    owner: Schema.Struct({ id: Schema.Number, login: Schema.OptionFromOptionalKey(Schema.String) }),
    default_branch: Schema.String,
  }),
);
const repositoryAccess = Schema.fromJsonString(
  Schema.Struct({
    id: Schema.Number,
    full_name: Schema.String,
    owner: Schema.Struct({ id: Schema.Number, login: Schema.OptionFromOptionalKey(Schema.String) }),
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

interface FileAddition {
  readonly path: string;
  /** RFC 4648 base64 of the complete file contents. */
  readonly contents: string;
}

interface FileDeletion {
  readonly path: string;
}

export interface SourceCommit {
  readonly id: string;
  readonly token: GitHubToken;
  readonly reach: ReadonlyArray<string>;
  readonly repositoryImmutableId: string;
  readonly ownerImmutableId: string;
  readonly branch: string;
  readonly expectedHead: string;
  readonly title: string;
  readonly files: ReadonlyArray<FileAddition>;
  readonly deletions: ReadonlyArray<FileDeletion>;
}

type Answer = { readonly status: "committed"; readonly commit: string } | { readonly status: "conflict" } | { readonly status: "missing" };

/** The repository as the source operations read it. */
type SourceRepository = typeof repository.Type;

const ownerOf = (entry: { readonly full_name: string; readonly owner: { readonly login: Option.Option<string> } }): Option.Option<string> =>
  Option.orElse(entry.owner.login, () => Option.map(parseRepositoryId(entry.full_name), ({ owner }) => owner));

/**
 * At least one change and at most 32, additions and deletions together; a path GitHub's tree can take, never twice
 * across both lists, which GitHub calls a validation error; and at most a million base64 characters of contents.
 */
function validChanges({ files, deletions }: Pick<SourceCommit, "files" | "deletions">): boolean {
  const changes = files.length + deletions.length;
  if (changes === 0 || changes > 32) return false;
  const paths = new Set<string>();
  for (const { path } of [...files, ...deletions]) {
    if (
      path.length > 512 ||
      path.includes("\\") ||
      hasControlCharacter(path) ||
      paths.has(path) ||
      path.split("/").some((part) => part === "" || part === "." || part === ".." || part.toLowerCase() === ".git")
    )
      return false;
    paths.add(path);
  }
  let remaining = 1_000_000;
  for (const { contents } of files) {
    remaining -= contents.length;
    if (remaining < 0 || !isBase64(contents)) return false;
  }
  return true;
}

/**
 * The repository addressed by either its lasting numeric ID or `owner/name`, enforcing `reach` on its owner and
 * verifying `maybePin` when given. A redirect on a name lookup is treated as missing.
 */
function* readSourceRepository({
  token,
  id,
  reach,
  maybePin,
  purpose,
}: {
  readonly token: GitHubToken;
  readonly id: string;
  readonly reach: ReadonlyArray<string>;
  readonly maybePin: Option.Option<RepositoryPin>;
  readonly purpose: string;
}): Effect.fn.Return<Option.Option<SourceRepository>, GitHubFailure, GitHubHttp> {
  const http = yield* GitHubHttp;
  if (isNumericId(id)) {
    if (Option.isSome(maybePin) && maybePin.value.repositoryImmutableId !== id) return Option.none();
    const found = yield* http.read({ token, path: ["repositories", id], query: {} });
    if (isMissing(found)) return Option.none();
    if (!succeeded(found)) return yield* gitHubFailure(`GitHub refused to read the repository ${purpose}`);
    const entry = yield* decoded({ schema: repository, answer: found, doing: "reading the source repository" });
    if (String(entry.id) !== id) return Option.none();
    const maybeOwner = ownerOf(entry);
    if (Option.isNone(maybeOwner)) return Option.none();
    if (!reachIncludes(reach, maybeOwner.value)) return yield* outsideReach(maybeOwner.value);
    if (Option.isSome(maybePin) && String(entry.owner.id) !== maybePin.value.ownerImmutableId) return Option.none();
    return Option.some(entry);
  }

  const maybeName = parseRepositoryId(id);
  if (Option.isNone(maybeName)) return Option.none();
  const name = maybeName.value;
  if (!reachIncludes(reach, name.owner)) return yield* outsideReach(name.owner);
  const found = yield* http.read({ token, path: ["repos", name.owner, name.name], query: {} });
  if (isMissing(found)) return Option.none();
  if (!succeeded(found)) return yield* gitHubFailure(`GitHub refused to read the repository ${purpose}`);
  const entry = yield* decoded({ schema: repository, answer: found, doing: "reading the source repository" });
  const maybeOwner = ownerOf(entry);
  if (Option.isSome(maybeOwner) && !reachIncludes(reach, maybeOwner.value)) return yield* outsideReach(maybeOwner.value);
  const isPinned = Option.match(maybePin, {
    onNone: () => true,
    onSome: (pin) => String(entry.id) === pin.repositoryImmutableId && String(entry.owner.id) === pin.ownerImmutableId,
  });
  return isPinned && entry.full_name.toLowerCase() === repositoryId(name) ? Option.some(entry) : Option.none();
}

/**
 * The default branch's ref as GraphQL resolves it, by the repository's node ID: the ref `createCommitOnBranch` appends to
 * and the head its `expectedHeadOid` is checked against. None when the repository has no commit, so no branch.
 */
function* defaultBranchRef({
  token,
  entry,
  purpose,
}: {
  readonly token: GitHubToken;
  readonly entry: SourceRepository;
  readonly purpose: string;
}): Effect.fn.Return<Option.Option<{ readonly id: string; readonly target: { readonly oid: string } }>, GitHubFailure, GitHubHttp> {
  const http = yield* GitHubHttp;
  const resolved = yield* http.write({
    token,
    method: "POST",
    path: ["graphql"],
    body: { query: findBranch, variables: { repository: entry.node_id, branch: "refs/heads/" + entry.default_branch } },
  });
  if (!succeeded(resolved)) return yield* gitHubFailure(`GitHub refused to resolve the branch ${purpose}`);
  const {
    data: { node },
  } = yield* decoded({ schema: branch, answer: resolved, doing: "resolving the source branch" });
  return pipe(
    node,
    Option.filter((one) => one.id === entry.node_id),
    Option.flatMap(({ ref }) => ref),
    Option.filter((ref) => ref.name === entry.default_branch && ref.prefix === "refs/heads/"),
  );
}

/**
 * The default branch and the commit at its head, read the way `commitSource` checks `expectedHead`. Accepts either
 * `owner/name` or a lasting numeric repository ID, enforcing `reach` on its owner.
 */
export function* defaultBranchHead({
  token,
  id,
  reach,
  maybePin,
}: {
  readonly token: GitHubToken;
  readonly id: string;
  readonly reach: ReadonlyArray<string>;
  readonly maybePin: Option.Option<RepositoryPin>;
}): Effect.fn.Return<
  { readonly status: "found"; readonly branch: string; readonly headCommit: string } | { readonly status: "missing" },
  GitHubFailure,
  GitHubHttp
> {
  if (Option.isSome(maybePin) && (!isNumericId(maybePin.value.repositoryImmutableId) || !isNumericId(maybePin.value.ownerImmutableId))) {
    return yield* gitHubFailure("Invalid default branch head repository pin");
  }
  const purpose = "for its default branch head";
  const maybeEntry = yield* readSourceRepository({ token, id, reach, maybePin, purpose });
  if (Option.isNone(maybeEntry)) return { status: "missing" };
  const maybeRef = yield* defaultBranchRef({ token, entry: maybeEntry.value, purpose });
  if (Option.isNone(maybeRef)) return { status: "missing" };
  if (!isObjectId(maybeRef.value.target.oid)) return yield* gitHubFailure("GitHub returned no valid head commit ID");
  return { status: "found", branch: maybeEntry.value.default_branch, headCommit: maybeRef.value.target.oid };
}

const restHead = Schema.fromJsonString(Schema.Struct({ object: Schema.Struct({ sha: Schema.String }) }));
const dispatchedRun = Schema.fromJsonString(Schema.Struct({ workflow_run_id: Schema.Number }));

/** Reads repository access with the same credential that would write the commit. */
export function* sourceWriteAccess(
  input: Pick<SourceCommit, "token" | "id" | "reach" | "repositoryImmutableId" | "ownerImmutableId">,
): Effect.fn.Return<{ readonly writable: boolean }, GitHubFailure, GitHubHttp> {
  const { token, id, reach, repositoryImmutableId, ownerImmutableId } = input;
  if (!isNumericId(repositoryImmutableId) || !isNumericId(ownerImmutableId)) return { writable: false };

  const http = yield* GitHubHttp;
  if (isNumericId(id)) {
    if (id !== repositoryImmutableId) return { writable: false };
    const answer = yield* http.read({ token, path: ["repositories", id], query: {} });
    if (isMissing(answer) || answer.status === 403) return { writable: false };
    if (!succeeded(answer)) return yield* gitHubFailure("GitHub did not answer the repository access check");
    const found = yield* decoded({ schema: repositoryAccess, answer, doing: "checking repository access" });
    const maybeOwner = ownerOf(found);
    if (Option.isNone(maybeOwner)) return { writable: false };
    if (!reachIncludes(reach, maybeOwner.value)) return yield* outsideReach(maybeOwner.value);
    return {
      writable:
        String(found.id) === repositoryImmutableId &&
        String(found.owner.id) === ownerImmutableId &&
        !found.archived &&
        Option.exists(found.permissions, ({ push }) => push),
    };
  }

  const maybeName = parseRepositoryId(id);
  if (Option.isNone(maybeName)) return { writable: false };
  if (!reachIncludes(reach, maybeName.value.owner)) return yield* outsideReach(maybeName.value.owner);
  const answer = yield* http.read({ token, path: ["repos", maybeName.value.owner, maybeName.value.name], query: {} });
  if (isMissing(answer) || answer.status === 403) return { writable: false };
  if (!succeeded(answer)) return yield* gitHubFailure("GitHub did not answer the repository access check");
  const found = yield* decoded({ schema: repositoryAccess, answer, doing: "checking repository access" });
  const maybeOwner = ownerOf(found);
  if (Option.isSome(maybeOwner) && !reachIncludes(reach, maybeOwner.value)) return yield* outsideReach(maybeOwner.value);
  return {
    writable:
      String(found.id) === repositoryImmutableId &&
      String(found.owner.id) === ownerImmutableId &&
      found.full_name.toLowerCase() === repositoryId(maybeName.value) &&
      !found.archived &&
      Option.exists(found.permissions, ({ push }) => push),
  };
}

/** Dispatches the standard lock preparation workflow in the pinned repository. The callback must use the returned run ID. */
export function* dispatchLockPreparation(
  input: Omit<SourceCommit, "title" | "files" | "deletions"> & {
    readonly package: string;
    readonly version: string;
  },
): Effect.fn.Return<
  { readonly status: "dispatched"; readonly runId: string } | { readonly status: "conflict" } | { readonly status: "missing" },
  GitHubFailure,
  GitHubHttp
> {
  const { token, id, reach, repositoryImmutableId, ownerImmutableId, expectedHead, branch } = input;
  const maybeName = parseRepositoryId(id);
  if (
    (!isNumericId(id) && Option.isNone(maybeName)) ||
    !isNumericId(repositoryImmutableId) ||
    !isNumericId(ownerImmutableId) ||
    !isObjectId(expectedHead) ||
    branch !== "main" ||
    !/^jive-(?:connector|agentic-workflow)-[a-z0-9]+(?:-[a-z0-9]+)*$/.test(input.package) ||
    input.package.length > 214 ||
    !/^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.+-]+)?$/.test(input.version) ||
    input.version.length > 128
  ) {
    return yield* gitHubFailure("Invalid pinned lock preparation dispatch");
  }

  const maybeEntry = yield* readSourceRepository({
    token,
    id,
    reach,
    maybePin: Option.some({ repositoryImmutableId, ownerImmutableId }),
    purpose: "for lock preparation",
  });
  if (Option.isNone(maybeEntry)) return { status: "missing" };
  const entry = maybeEntry.value;
  const maybeResolvedName = parseRepositoryId(entry.full_name);
  if (Option.isNone(maybeResolvedName)) return { status: "missing" };
  if (entry.default_branch !== branch) return { status: "conflict" };

  const http = yield* GitHubHttp;
  const path = ["repos", maybeResolvedName.value.owner, maybeResolvedName.value.name];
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

/** Verifies the numeric repository ID and owner within connection reach, then appends through GitHub's Ref ID and exact old head. */
export function* commitSource(input: SourceCommit): Effect.fn.Return<Answer, GitHubFailure, GitHubHttp> {
  const { token, id, reach, repositoryImmutableId, ownerImmutableId, expectedHead, title, files, deletions } = input;
  const maybeName = parseRepositoryId(id);
  if ((!isNumericId(id) && Option.isNone(maybeName)) || !isNumericId(repositoryImmutableId) || !isNumericId(ownerImmutableId)) {
    return yield* gitHubFailure("Writing source requires a valid GitHub repository and owner ID");
  }
  const branchName = input.branch;
  if (
    !isObjectId(expectedHead) ||
    !/^[A-Za-z0-9._/-]{1,255}$/.test(branchName) ||
    title.trim() === "" ||
    title.length > 200 ||
    hasControlCharacter(title) ||
    !validChanges({ files, deletions })
  ) {
    return yield* gitHubFailure("The source commit's branch, expected head, title or files are invalid");
  }

  const purpose = "for this commit";
  const maybeEntry = yield* readSourceRepository({
    token,
    id,
    reach,
    maybePin: Option.some({ repositoryImmutableId, ownerImmutableId }),
    purpose,
  });
  if (Option.isNone(maybeEntry)) return { status: "missing" };
  if (maybeEntry.value.default_branch !== branchName) return { status: "conflict" };
  const maybeRef = yield* defaultBranchRef({ token, entry: maybeEntry.value, purpose });
  if (Option.isNone(maybeRef)) return { status: "missing" };
  if (maybeRef.value.target.oid !== expectedHead) return { status: "conflict" };

  // GitHub aborts the whole commit when a deletion names a path the branch doesn't have at the expected head.
  const http = yield* GitHubHttp;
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
          fileChanges: { additions: files, deletions },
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
    Option.filter(({ commit: { oid: commitId } }) => isObjectId(commitId)),
  );
  if (Option.isNone(maybeCommit)) {
    return yield* gitHubFailure("GitHub returned no valid commit ID");
  }
  return { status: "committed", commit: maybeCommit.value.commit.oid };
}
