import type { Infer } from "convex/values";
import { Effect, Layer, Option, pipe } from "effect";
import { FetchHttpClient, HttpClient } from "effect/http";
import type { SystemResource } from "jive-abstract-connector";
import type { staticSiteHost } from "jive-abstract-resource-provider-static-site-host";
import { GitHubFailure } from "../failure";
import { mayReceiveToken, type GitHubAddresses } from "../http/impl";
import type { GitHubToken } from "../http/interface";
import { parseRepositoryId } from "../names";
import { GitHub, repositoryName, type OwnedRepository, type PagesSite, type Repository } from "./client";
import { PUBLISHING_BRANCH, PUBLISHING_PATH, publishSite, sourceProblem } from "./publishing";

/** The site resource type of the static-site-host provider, on GitHub Pages. */
export type GitHubPagesSites = SystemResource<typeof staticSiteHost.resourceTypes.site, GitHubToken>;

function* repositoryOf(id: string): Effect.fn.Return<Repository, GitHubFailure> {
  const maybeRepository = parseRepositoryId(id);
  if (Option.isNone(maybeRepository)) return yield* new GitHubFailure({ message: `"${id.slice(0, 200)}" isn't a repository's owner/name` });
  return maybeRepository.value;
}

type SiteResource = Infer<typeof staticSiteHost.resourceTypes.site.resource>;

const siteResource = ({ repository, site, revision }: {
  readonly repository: Repository; readonly site: PagesSite; readonly revision: string | null;
}): SiteResource => ({ id: repositoryName(repository), url: site.url, domain: Option.getOrNull(site.domain), revision });

function* resourceOf(input: { readonly github: GitHub; readonly repository: Repository; readonly site: PagesSite }): Effect.fn.Return<SiteResource, GitHubFailure> {
  const { github, repository, site } = input;
  const maybeHead = yield* github.branchHead({ repository, branch: PUBLISHING_BRANCH });
  return siteResource({ repository, site, revision: Option.getOrNull(maybeHead) });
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
  type Operation<A> = (dependencies: { readonly github: GitHub; readonly client: HttpClient.HttpClient }) => Effect.fn.Return<A, GitHubFailure>;
  const run = <A>(input: { readonly token: GitHubToken; readonly ownedRepository?: OwnedRepository; readonly operation: Operation<A> }): Effect.Effect<A, GitHubFailure> => {
    const { api } = addresses();
    if (!mayReceiveToken(api)) return Effect.fail(new GitHubFailure({ message: "GitHub's address isn't HTTPS, so nothing was sent" }));
    const fetchClient = input.ownedRepository === undefined
      ? FetchHttpClient.layer
      : FetchHttpClient.layer.pipe(Layer.provide(Layer.succeed(FetchHttpClient.RequestInit, { redirect: "manual" })));
    return pipe(
      HttpClient.HttpClient,
      Effect.flatMap((client) => Effect.gen(() => input.operation({
        client,
        github: new GitHub(client, { apiUrl: api, accessToken: input.token.accessToken, ownedRepository: input.ownedRepository }),
      }))),
      Effect.provide(fetchClient),
    );
  };
  const immutableGrantRefused = () => Effect.fail(new GitHubFailure({ message: "GitHub Pages cannot perform site operations using this immutable ID grant" }));
  const runByName = <A>(token: GitHubToken, immutableIds: ReadonlyArray<string> | null, operation: Operation<A>) =>
    immutableIds === null ? run({ token, operation }) : immutableGrantRefused();
  const runPublication = <A>(input: {
    readonly token: GitHubToken;
    readonly immutableIds: ReadonlyArray<string> | null;
    readonly id: string;
    readonly holder: string;
    readonly operation: (dependencies: { readonly github: GitHub; readonly client: HttpClient.HttpClient; readonly repository: Repository }) => Effect.fn.Return<A, GitHubFailure>;
  }): Effect.Effect<A, GitHubFailure> => Effect.gen(function* () {
    const repository = yield* repositoryOf(input.id);
    // This holder and its exact immutable grant are supplied only by the organization's verified Pages route.
    const binding = /^pages-deploy:([1-9][0-9]*):([1-9][0-9]*)$/.exec(input.holder);
    const operation: Operation<A> = function* (dependencies) {
      return yield* input.operation({ ...dependencies, repository });
    };
    if (binding === null && !input.holder.startsWith("pages-deploy:")) return yield* runByName(input.token, input.immutableIds, operation);
    const ownerId = binding?.[1];
    const repositoryId = binding?.[2];
    if (ownerId === undefined || repositoryId === undefined ||
      input.immutableIds?.length !== 1 || input.immutableIds[0] !== repositoryId) {
      return yield* immutableGrantRefused();
    }
    return yield* run({ token: input.token, ownedRepository: { ...repository, ownerId, repositoryId }, operation });
  });
  return {
    provision: ({ token, immutableIds, id }) => pipe(
      runByName(token, immutableIds, function* ({ github }) {
        const repository = yield* repositoryOf(id);
        const site = yield* github.provisionSite(repository);
        // A gh-pages branch unrelated to the site's source is not a published revision.
        const resource = Option.isNone(sourceProblem(site))
          ? yield* resourceOf({ github, repository, site })
          : siteResource({ repository, site, revision: null });
        return { status: "ready" as const, resource };
      }),
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
    ),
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
    publish: ({ token, immutableIds, id, caller, archiveUrl, message }) => runPublication({
      token, immutableIds, id, holder: caller.holder,
      operation: function* ({ github, client, repository }) {
        return yield* publishSite({ github, client, repository, archiveUrl, message });
      },
    }),
    publication: ({ token, immutableIds, id, caller, revision }) => runPublication({
      token, immutableIds, id, holder: caller.holder,
      operation: function* ({ github, repository }) {
        if (Option.isNone(yield* github.site(repository))) return { status: "missing" as const };
        const build = (yield* github.builds(repository)).find(({ commit }) => commit === revision);
        // GitHub starts the build of a push in its own time, so a commit it hasn't built yet is one it is about to.
        if (build === undefined) return { status: "building" as const };
        switch (build.status) {
          case "built": return { status: "served" as const };
          case "errored": return { status: "failed" as const, reason: Option.getOrElse(build.error, () => `its build ended "${build.status}"`) };
          default: return { status: "building" as const };
        }
      },
    }),
  } as GitHubPagesSites;
}
