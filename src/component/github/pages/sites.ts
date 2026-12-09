import { Effect, Option, pipe } from "effect";
import { FetchHttpClient, HttpClient } from "effect/http";
import type { SystemResource } from "jive-abstract-connector";
import type { staticSiteHost } from "jive-abstract-resource-provider-static-site-host";
import { GitHubFailure } from "../failure";
import { mayReceiveToken, type GitHubAddresses } from "../http/impl";
import type { GitHubToken } from "../http/interface";
import { parseRepositoryId } from "../names";
import { GitHub, repositoryName, type PagesSite, type Repository } from "./client";
import { PUBLISHING_BRANCH, PUBLISHING_PATH, publishSite, sourceProblem } from "./publishing";

/** The site resource type of the static-site-host provider, on GitHub Pages. */
export type GitHubPagesSites = SystemResource<typeof staticSiteHost.resourceTypes.site, GitHubToken>;

function* repositoryOf(id: string): Effect.fn.Return<Repository, GitHubFailure> {
  const maybeRepository = parseRepositoryId(id);
  if (Option.isNone(maybeRepository)) return yield* new GitHubFailure({ message: `"${id.slice(0, 200)}" isn't a repository's owner/name` });
  return maybeRepository.value;
}

interface SiteResource {
  readonly id: string;
  readonly url: string;
  readonly domain: string | null;
  readonly revision: string | null;
}

function* resourceOf(input: { readonly github: GitHub; readonly repository: Repository; readonly site: PagesSite }): Effect.fn.Return<SiteResource, GitHubFailure> {
  const { github, repository, site } = input;
  const maybeHead = yield* github.branchHead({ repository, branch: PUBLISHING_BRANCH });
  return { id: repositoryName(repository), url: site.url, domain: Option.getOrNull(site.domain), revision: Option.getOrNull(maybeHead) };
}

/** Makes the publishing branch when the repository has none: GitHub makes no Pages site of a branch that doesn't exist. */
function* ensureBranch(input: { readonly github: GitHub; readonly repository: Repository }): Effect.fn.Return<void, GitHubFailure> {
  const { github, repository } = input;
  if (Option.isSome(yield* github.branchHead({ repository, branch: PUBLISHING_BRANCH }))) return;
  const tree = yield* github.createTree({ repository, files: [{ path: ".nojekyll", content: "" }] });
  const commit = yield* github.createCommit({ repository, message: "An empty site, until the first deploy", tree, maybeParent: Option.none() });
  // False when another call made it meanwhile, which is the same outcome.
  yield* github.moveBranch({ repository, branch: PUBLISHING_BRANCH, commit, maybeFrom: Option.none() });
}

type EnsuredSite = { readonly status: "ready"; readonly resource: SiteResource } | { readonly status: "refused"; readonly reason: string };

/** Makes sure the repository's site is served from the publishing branch, changing only what is wrong. */
function* ensureSite(input: { readonly github: GitHub; readonly repository: Repository; readonly maybeDomain: Option.Option<string> }): Effect.fn.Return<EnsuredSite, GitHubFailure> {
  const { github, repository, maybeDomain } = input;
  const maybeExisting = yield* github.site(repository);
  if (Option.isNone(maybeExisting)) {
    yield* ensureBranch({ github, repository });
    yield* github.createSite({ repository, branch: PUBLISHING_BRANCH, path: PUBLISHING_PATH });
  } else if (Option.isSome(sourceProblem(maybeExisting.value))) {
    yield* ensureBranch({ github, repository });
    yield* github.changeSite({ repository, source: { branch: PUBLISHING_BRANCH, path: PUBLISHING_PATH } });
  }
  const maybeMade = yield* github.site(repository);
  if (Option.isNone(maybeMade)) return { status: "refused", reason: `GitHub shows no Pages site on ${repositoryName(repository)} after making one` };
  const differs = Option.isSome(maybeDomain) && Option.getOrNull(Option.map(maybeMade.value.domain, (domain) => domain.toLowerCase())) !== maybeDomain.value.toLowerCase();
  if (!differs) return { status: "ready", resource: yield* resourceOf({ github, repository, site: maybeMade.value }) };
  yield* github.changeSite({ repository, domain: maybeDomain });
  return { status: "ready", resource: yield* resourceOf({ github, repository, site: { ...maybeMade.value, domain: maybeDomain } }) };
}

/**
 * GitHub Pages as a static site host. A GitHub connector's component gives it the connection's token on each call,
 * after the component checked the caller's grant, and nothing here keeps or returns it.
 */
export function githubPagesSites(addresses: () => GitHubAddresses): GitHubPagesSites {
  const runByName = <A>(token: GitHubToken, immutableIds: ReadonlyArray<string> | null, program: (dependencies: { readonly github: GitHub; readonly client: HttpClient.HttpClient }) => Effect.fn.Return<A, GitHubFailure>): Effect.Effect<A, GitHubFailure> => {
    // Pages and Git Data calls address repositories by name. They cannot enforce an immutable repository ID.
    if (immutableIds !== null) return Effect.fail(new GitHubFailure({ message: "GitHub Pages cannot perform site operations using an immutable ID grant" }));
    const { api } = addresses();
    if (!mayReceiveToken(api)) return Effect.fail(new GitHubFailure({ message: "GitHub's address isn't HTTPS, so nothing was sent" }));
    return pipe(
      HttpClient.HttpClient,
      Effect.flatMap((client) => Effect.gen(() => program({ client, github: new GitHub(client, { apiUrl: api, accessToken: token.accessToken }) }))),
      Effect.provide(FetchHttpClient.layer),
    );
  };
  return {
    create: ({ token, immutableIds, spec }) => runByName(token, immutableIds, function* ({ github }) {
      const repository = yield* repositoryOf(`${spec.repository.owner}/${spec.repository.name}`);
      return yield* ensureSite({ github, repository, maybeDomain: Option.fromUndefinedOr(spec.domain) });
    }),
    get: ({ token, immutableIds, id }) => runByName(token, immutableIds, function* ({ github }) {
      const repository = yield* repositoryOf(id);
      const maybeSite = yield* github.site(repository);
      if (Option.isNone(maybeSite)) return { status: "missing" as const };
      return { status: "found" as const, resource: yield* resourceOf({ github, repository, site: maybeSite.value }) };
    }),
    list: ({ token, immutableIds, parent }) => runByName(token, immutableIds, function* ({ github }) {
      const resources: Array<SiteResource> = [];
      for (const repository of yield* github.repositoriesWithSites(parent.owner)) {
        const maybeSite = yield* github.site(repository);
        if (Option.isSome(maybeSite)) resources.push(yield* resourceOf({ github, repository, site: maybeSite.value }));
      }
      return resources;
    }),
    update: ({ token, immutableIds, id, changes }) => runByName(token, immutableIds, function* ({ github }) {
      const repository = yield* repositoryOf(id);
      const maybeSite = yield* github.site(repository);
      if (Option.isNone(maybeSite)) return { status: "missing" as const };
      const site = maybeSite.value;
      if (changes.domain === undefined) return { status: "ready" as const, resource: yield* resourceOf({ github, repository, site }) };
      const domain = Option.fromNullOr(changes.domain);
      yield* github.changeSite({ repository, domain });
      return { status: "ready" as const, resource: yield* resourceOf({ github, repository, site: { ...site, domain } }) };
    }),
    remove: ({ token, immutableIds, id }) => runByName(token, immutableIds, function* ({ github }) {
      return { status: (yield* github.removeSite(yield* repositoryOf(id))) ? "removed" as const : "missing" as const };
    }),
    publish: ({ token, immutableIds, id, archiveUrl, message }) => runByName(token, immutableIds, function* ({ github, client }) {
      return yield* publishSite({ github, client, repository: yield* repositoryOf(id), archiveUrl, message });
    }),
    publication: ({ token, immutableIds, id, revision }) => runByName(token, immutableIds, function* ({ github }) {
      const repository = yield* repositoryOf(id);
      if (Option.isNone(yield* github.site(repository))) return { status: "missing" as const };
      const build = (yield* github.builds(repository)).find(({ commit }) => commit === revision);
      // GitHub starts the build of a push in its own time, so a commit it hasn't built yet is one it is about to.
      if (build === undefined) return { status: "building" as const };
      switch (build.status) {
        case "built": return { status: "served" as const };
        case "errored": return { status: "failed" as const, reason: Option.getOrElse(build.error, () => `its build ended "${build.status}"`) };
        default: return { status: "building" as const };
      }
    }),
  } as GitHubPagesSites;
}
