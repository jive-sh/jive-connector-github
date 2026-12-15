import { Option, type Effect, type Schema } from "effect";
import { gitHost, type GitHostConnectionHooks } from "jive-abstract-resource-provider-git-host";
import { decoded } from "../component/github/answers";
import { resourceTypesCoveredBy } from "../component/github/credential";
import { GitHubFailure } from "../component/github/failure";
import { GITHUB } from "../component/github/http/impl";
import { GitHubHttp } from "../component/github/http/interface";
import { parseRepositoryId, repositoryId, type RepositoryName } from "../component/github/names";
import type { ConnectedAccount } from "./account";
import { Commit, Head, ModulesBlob, Tree, modulesText, objectId, verifyTree } from "./checkout-objects";
import { pinnedRepository } from "./commit-identity";
import { submoduleRepositories } from "./gitmodules";

type Read = GitHostConnectionHooks["checkoutTree"];
type Answer = Awaited<ReturnType<Read>>;
export type CheckoutTreeRequest = ConnectedAccount & Pick<Parameters<Read>[0], "id" | "pin" | "commit">;
type PinnedRepository = CheckoutTreeRequest & { readonly name: RepositoryName };
type Denied = Extract<Answer, { status: "authorizationRequired" | "missing" | "accountMismatch" }>;
const invalid = () => new GitHubFailure({ message: "GitHub could not confirm the checkout tree." });

function* repository(input: PinnedRepository): Effect.fn.Return<
  { status: "verified"; branch: string } | Denied, GitHubFailure, GitHubHttp
> {
  const result = yield* pinnedRepository(input);
  if (result.status !== "connected") return result;
  if (!resourceTypesCoveredBy(result.scopes).some(resource =>
    resource.provider === gitHost.kind && resource.resourceType === gitHost.connectionHooks.checkoutTree.resourceType)) {
    return { status: "authorizationRequired" };
  }
  const { html_url, default_branch } = result.repository;
  const prefix = GITHUB.web + "/";
  if (!html_url?.startsWith(prefix) ||
      gitHost.resourceTypes.repository.id.parse(html_url.slice(prefix.length))?.id !== repositoryId(input.name) ||
      !default_branch) return yield* invalid();
  return { status: "verified", branch: default_branch };
}

/** The preceding repository read binds each request to the name. Check again before using the response,
 * including the last one, in case a transfer or replacement raced the request. */
function* gitData<S extends Schema.ConstraintDecoder<unknown>>(input: {
  readonly target: PinnedRepository;
  readonly path: readonly string[];
  readonly schema: S;
  readonly query?: Readonly<Record<string, string>>;
  readonly defaultBranch?: string;
}): Effect.fn.Return<{ status: "read"; value: S["Type"] } | Denied, GitHubFailure, GitHubHttp> {
  const { target, path, schema, query } = input;
  const { token, name } = target;
  const http = yield* GitHubHttp;
  if (!(yield* target.current)) return { status: "authorizationRequired" };
  const answer = yield* http.api({
    token, method: "GET", path: ["repos", name.owner, name.name, "git", ...path], query,
  });
  if (answer.status === 401 || answer.status === 403) return { status: "authorizationRequired" };
  if (answer.status === 404) return { status: "missing" };
  if (answer.status !== 200) return yield* invalid();
  const live = yield* repository(target);
  if (live.status !== "verified") return live;
  if (input.defaultBranch !== undefined && live.branch !== input.defaultBranch) return yield* invalid();
  return { status: "read", value: yield* decoded({ schema, answer, doing: "reading the checkout tree" }) };
}

export function* checkoutTree(input: CheckoutTreeRequest): Effect.fn.Return<Answer, GitHubFailure, GitHubHttp> {
  const named = parseRepositoryId(input.id);
  if (Option.isNone(named) ||
      (input.commit !== undefined && !objectId.test(input.commit))) return { status: "missing" };

  // Only the connector's GitHub API and the isolated test server can receive the sealed connection's token.
  const http = yield* GitHubHttp;
  const base = http.apiUrl([]);
  if (base !== GITHUB.api + "/" && !/^http:\/\/127\.0\.0\.1:[0-9]+\/$/.test(base)) return yield* invalid();

  const target = { ...input, name: named.value };
  const verified = yield* repository(target);
  if (verified.status !== "verified") return verified;
  const request = input.commit === undefined ? { target, defaultBranch: verified.branch } : { target };
  let commit = input.commit;
  if (commit === undefined) {
    const parts = verified.branch.split("/");
    if (parts.some(part => !part || part.startsWith(".") || part.endsWith(".lock")) ||
        /[\x00-\x20\x7f~^:?*\\\[]|\.\.|@\{|\.$/.test(verified.branch)) return yield* invalid();
    const head = yield* gitData({ ...request, path: ["ref", "heads", ...parts], schema: Head });
    if (head.status !== "read") return head;
    if (head.value.ref !== "refs/heads/" + verified.branch) return yield* invalid();
    commit = head.value.object.sha;
  }
  const revision = yield* gitData({ ...request, path: ["commits", commit], schema: Commit });
  if (revision.status !== "read") return revision;
  const root = revision.value.tree.sha;
  if (revision.value.sha !== commit || root.length !== commit.length) return yield* invalid();
  const listing = yield* gitData({ ...request, path: ["trees", root], query: { recursive: "1" }, schema: Tree });
  if (listing.status !== "read") return listing;
  if (listing.value.sha !== root) return yield* invalid();
  yield* verifyTree(listing.value);

  const entries = listing.value.tree;
  const links = entries.filter(entry => entry.type === "commit");
  const entry = entries.find(file => file.path === ".gitmodules");
  if (!entry) {
    if (links.length) return yield* invalid();
    return { status: "complete", commit, gitlinks: [] };
  }
  if (entry.type !== "blob" || entry.mode === "120000") return yield* invalid();
  const contents = yield* gitData({ ...request, path: ["blobs", entry.sha], schema: ModulesBlob });
  if (contents.status !== "read") return contents;
  const mappings = submoduleRepositories(yield* modulesText({ entry, blob: contents.value }));
  if (Option.isNone(mappings)) return yield* invalid();
  const gitlinks: Array<{ id: string; commit: string }> = [];
  for (const link of links) {
    const child = mappings.value.get(link.path);
    if (!child) return yield* invalid();
    gitlinks.push({ id: child, commit: link.sha });
  }
  return { status: "complete", commit, gitlinks };
}
