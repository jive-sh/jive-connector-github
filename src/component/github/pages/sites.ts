import type { Infer } from "convex/values";
import { Array as Arr, Effect, Equal, Layer, Option, Record, Schema, pipe } from "effect";
import { FetchHttpClient, HttpClient } from "effect/http";
import type { SystemError, SystemResource } from "jive-abstract-connector";
import type { staticSiteHost } from "jive-resource-provider-static-site-host";
import { githubIdentity } from "../../../identity";
import { gitHubFailure, ofConnection, type GitHubFailure } from "../failure";
import { mayReceiveToken, type GitHubAddresses } from "../http/impl";
import type { GitHubToken } from "../http/interface";
import { isNumericId, parseRepositoryId, repositoryId } from "../names";
import { GitHub, repositoryName, type OwnedRepository, type PagesSite, type Repository } from "./client";
import { PUBLISHING_BRANCH, PUBLISHING_PATH, publishSite, sourceProblem } from "./publishing";

type StaticSiteResource = SystemResource<typeof staticSiteHost.resourceTypes.site, GitHubToken>;

/** The site resource type of the static-site-host provider, on GitHub Pages. */
export interface GitHubPagesSites extends StaticSiteResource {}

function* repositoryOf(id: string): Effect.fn.Return<Repository, GitHubFailure> {
  const maybeRepository = parseRepositoryId(id);
  if (Option.isNone(maybeRepository)) return yield* gitHubFailure(`"${id.slice(0, 200)}" isn't a repository's owner/name`);
  return maybeRepository.value;
}

type SiteResource = Infer<typeof staticSiteHost.resourceTypes.site.resource>;

/** A site as a caller reads it: null for a domain or a revision it doesn't have. */
const encodeSite = Schema.encodeSync(
  Schema.Struct({
    id: Schema.String,
    url: Schema.String,
    domain: Schema.OptionFromNullOr(Schema.String),
    revision: Schema.OptionFromNullOr(Schema.String),
  }),
);

function* resourceOf(input: {
  readonly github: GitHub;
  readonly repository: Repository;
  readonly site: PagesSite;
}): Effect.fn.Return<SiteResource, GitHubFailure> {
  const { github, repository, site } = input;
  const maybeHead = yield* github.branchHead({ repository, branch: PUBLISHING_BRANCH });
  return encodeSite({ id: repositoryName(repository), url: site.url, domain: site.maybeDomain, revision: maybeHead });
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
type DomainChange = Option.Option<{ readonly maybeDomain: Option.Option<string> }>;
type LinkedRepository = Parameters<GitHubPagesSites["setup"]>[0]["repository"];

const sameDomain = (maybeLeft: Option.Option<string>, maybeRight: Option.Option<string>): boolean =>
  Equal.equals(
    Option.map(maybeLeft, (value) => value.toLowerCase()),
    Option.map(maybeRight, (value) => value.toLowerCase()),
  );

/** Why a linked git-host repository doesn't name this site's own GitHub repository, or none when it matches. */
function linkedRepositoryProblem(site: Repository, linked: LinkedRepository): Option.Option<string> {
  const maybeSystem = Option.fromUndefinedOr(linked.system);
  if (Option.isSome(maybeSystem) && maybeSystem.value !== githubIdentity.system) {
    return Option.some(`GitHub Pages can only set up a site for a ${githubIdentity.system} repository, not "${maybeSystem.value.slice(0, 100)}"`);
  }
  const maybeLinked = parseRepositoryId(linked.id);
  if (Option.isNone(maybeLinked)) {
    return Option.some(`linked repository "${linked.id.slice(0, 200)}" isn't a repository's owner/name`);
  }
  const expectedId = repositoryId(site);
  if (repositoryId(maybeLinked.value) !== expectedId) {
    return Option.some(`GitHub Pages site "${repositoryName(site)}" must be wired to the same GitHub repository, not "${linked.id.slice(0, 200)}"`);
  }
  const maybeParts = Option.fromUndefinedOr(linked.parts);
  if (Option.isSome(maybeParts)) {
    const parts = maybeParts.value;
    const maybeParsedParts = pipe(
      Option.all({ owner: Record.get(parts, "organization"), name: Record.get(parts, "name") }),
      Option.filter(({ owner, name }) => Object.keys(parts).length === 2 && Option.isSome(parseRepositoryId(`${owner}/${name}`))),
    );
    if (Option.isNone(maybeParsedParts) || repositoryId(maybeParsedParts.value) !== expectedId) {
      return Option.some(`linked repository parts don't match GitHub Pages site "${repositoryName(site)}"`);
    }
  }
  return Option.none();
}

/** Makes sure the repository's site is served from the publishing branch, changing only what is wrong. */
function* ensureSite(input: {
  readonly github: GitHub;
  readonly repository: Repository;
  readonly maybeDomainChange: DomainChange;
}): Effect.fn.Return<EnsuredSite, GitHubFailure> {
  const { github, repository, maybeDomainChange } = input;
  const maybeExisting = yield* github.site(repository);
  let maybeSite = maybeExisting;
  if (Option.isNone(maybeExisting)) {
    yield* ensureBranch({ github, repository });
    yield* github.createSite({ repository, branch: PUBLISHING_BRANCH, path: PUBLISHING_PATH });
    maybeSite = yield* github.site(repository);
  } else if (Option.isSome(sourceProblem(maybeExisting.value))) {
    yield* ensureBranch({ github, repository });
    yield* github.changeSource({ repository, branch: PUBLISHING_BRANCH, path: PUBLISHING_PATH });
    maybeSite = yield* github.site(repository);
  }
  if (Option.isNone(maybeSite)) return { status: "refused", reason: `GitHub shows no Pages site on ${repositoryName(repository)} after making one` };
  const site = maybeSite.value;
  const maybeNeededDomain = Option.filter(maybeDomainChange, ({ maybeDomain }) => !sameDomain(site.maybeDomain, maybeDomain));
  if (Option.isNone(maybeNeededDomain)) return { status: "ready", resource: yield* resourceOf({ github, repository, site }) };
  const { maybeDomain } = maybeNeededDomain.value;
  yield* github.changeDomain({ repository, maybeDomain });
  return { status: "ready", resource: yield* resourceOf({ github, repository, site: { ...site, maybeDomain } }) };
}

const PAGES_DEPLOY = "pages-deploy:";

/** GitHub's own numbers in the holder of the organization's verified Pages route, or none when it isn't written as one. */
const pagesDeployOf = (holder: string): Option.Option<Pick<OwnedRepository, "ownerId" | "repositoryId">> =>
  pipe(
    Option.fromNullOr(/^pages-deploy:([1-9][0-9]*):([1-9][0-9]*)$/.exec(holder)),
    Option.flatMap((found) => Option.all({ ownerId: Arr.get(found, 1), repositoryId: Arr.get(found, 2) })),
  );

/**
 * GitHub Pages as a static site host. A GitHub connector's component gives it the connection's token on each call,
 * after the component checked the caller's grant, and nothing here keeps or returns it.
 */
export function githubPagesSites(addresses: () => GitHubAddresses): GitHubPagesSites {
  type Operation<A> = (dependencies: { readonly github: GitHub; readonly client: HttpClient.HttpClient }) => Effect.fn.Return<A, GitHubFailure>;
  const run = <A>(input: {
    readonly token: GitHubToken;
    readonly maybeOwnedRepository: Option.Option<OwnedRepository>;
    readonly manualRedirect: boolean;
    readonly operation: Operation<A>;
  }): Effect.Effect<A, SystemError> => {
    const { api } = addresses();
    if (!mayReceiveToken(api)) return Effect.fail(gitHubFailure("GitHub's address isn't HTTPS, so nothing was sent"));
    const fetchClient =
      Option.isNone(input.maybeOwnedRepository) && !input.manualRedirect
        ? FetchHttpClient.layer
        : FetchHttpClient.layer.pipe(Layer.provide(Layer.succeed(FetchHttpClient.RequestInit, { redirect: "manual" })));
    return ofConnection(
      pipe(
        HttpClient.HttpClient,
        Effect.flatMap((client) =>
          Effect.gen(() =>
            input.operation({
              client,
              github: new GitHub(client, { apiUrl: api, accessToken: input.token.accessToken, maybeOwnedRepository: input.maybeOwnedRepository }),
            }),
          ),
        ),
        Effect.provide(fetchClient),
      ),
    );
  };
  const immutableGrantRefused = () => Effect.fail(gitHubFailure("GitHub Pages cannot perform site operations using this immutable ID grant"));
  const runByName = <A>(token: GitHubToken, maybeImmutableIds: Option.Option<ReadonlyArray<string>>, operation: Operation<A>) =>
    Option.isNone(maybeImmutableIds) ? run({ token, maybeOwnedRepository: Option.none(), manualRedirect: false, operation }) : immutableGrantRefused();
  const runPublication = <A>(input: {
    readonly token: GitHubToken;
    readonly maybeImmutableIds: Option.Option<ReadonlyArray<string>>;
    readonly id: string;
    readonly holder: string;
    readonly allowPinnedByName: boolean;
    readonly operation: (dependencies: {
      readonly github: GitHub;
      readonly client: HttpClient.HttpClient;
      readonly repository: Repository;
    }) => Effect.fn.Return<A, GitHubFailure>;
  }): Effect.Effect<A, SystemError> =>
    Effect.gen(function* () {
      const repository = yield* repositoryOf(input.id);
      const operation: Operation<A> = function* (dependencies) {
        return yield* input.operation({ ...dependencies, repository });
      };
      if (input.holder.startsWith(PAGES_DEPLOY)) {
        // This holder and its exact immutable grant are supplied only by the organization's verified Pages route.
        const maybeDeploy = Option.filter(pagesDeployOf(input.holder), ({ repositoryId }) =>
          Option.exists(input.maybeImmutableIds, (pinned) => pinned.length === 1 && pinned.includes(repositoryId)),
        );
        if (Option.isNone(maybeDeploy)) return yield* immutableGrantRefused();
        return yield* run({ token: input.token, maybeOwnedRepository: Option.some({ ...repository, ...maybeDeploy.value }), manualRedirect: true, operation });
      }
      if (Option.isNone(input.maybeImmutableIds)) return yield* runByName(input.token, input.maybeImmutableIds, operation);
      const pinned = input.maybeImmutableIds.value;
      if (!input.allowPinnedByName || pinned.length === 0 || !pinned.every(isNumericId)) return yield* immutableGrantRefused();
      return yield* run({
        token: input.token,
        maybeOwnedRepository: Option.none(),
        manualRedirect: true,
        operation: function* (dependencies) {
          yield* dependencies.github.verifyPinnedRepository({ repository, pinned });
          return yield* operation(dependencies);
        },
      });
    });
  return {
    create: ({ token, maybeImmutableIds, spec }) =>
      runByName(token, maybeImmutableIds, function* ({ github }) {
        const repository = yield* repositoryOf(`${spec.repository.owner}/${spec.repository.name}`);
        const maybeDomainChange = Option.map(Option.fromUndefinedOr(spec.domain), (domain) => ({ maybeDomain: Option.some(domain) }));
        return yield* ensureSite({ github, repository, maybeDomainChange });
      }),
    setup: (input) =>
      runByName(input.token, input.maybeImmutableIds, function* ({ github }) {
        const repository = yield* repositoryOf(input.id);
        const maybeProblem = linkedRepositoryProblem(repository, input.repository);
        if (Option.isSome(maybeProblem)) return { status: "refused" as const, reason: maybeProblem.value };
        // A caller that leaves the domain out keeps it, and one that sends null ends it.
        const maybeDomainChange = pipe(
          Option.fromUndefinedOr(input.domain),
          Option.map((domain) => ({ maybeDomain: Option.fromNullOr(domain) })),
        );
        return yield* ensureSite({ github, repository, maybeDomainChange });
      }),
    get: ({ token, maybeImmutableIds, id }) =>
      runByName(token, maybeImmutableIds, function* ({ github }) {
        const repository = yield* repositoryOf(id);
        const maybeSite = yield* github.site(repository);
        if (Option.isNone(maybeSite)) return { status: "missing" as const };
        return { status: "found" as const, resource: yield* resourceOf({ github, repository, site: maybeSite.value }) };
      }),
    list: ({ token, maybeImmutableIds, parent }) =>
      runByName(token, maybeImmutableIds, function* ({ github }) {
        const resources: Array<SiteResource> = [];
        for (const repository of yield* github.repositoriesWithSites(parent.owner)) {
          const maybeSite = yield* github.site(repository);
          if (Option.isSome(maybeSite)) resources.push(yield* resourceOf({ github, repository, site: maybeSite.value }));
        }
        return resources;
      }),
    update: ({ token, maybeImmutableIds, id, changes }) =>
      runByName(token, maybeImmutableIds, function* ({ github }) {
        const repository = yield* repositoryOf(id);
        const maybeSite = yield* github.site(repository);
        if (Option.isNone(maybeSite)) return { status: "missing" as const };
        const site = maybeSite.value;
        // A caller that leaves the domain out keeps it, and one that sends null ends it.
        const maybeChange = pipe(
          Option.fromUndefinedOr(changes.domain),
          Option.map((domain) => ({ maybeDomain: Option.fromNullOr(domain) })),
        );
        if (Option.isNone(maybeChange)) return { status: "ready" as const, resource: yield* resourceOf({ github, repository, site }) };
        yield* github.changeDomain({ repository, ...maybeChange.value });
        return { status: "ready" as const, resource: yield* resourceOf({ github, repository, site: { ...site, ...maybeChange.value } }) };
      }),
    remove: ({ token, maybeImmutableIds, id }) =>
      runByName(token, maybeImmutableIds, function* ({ github }) {
        return { status: (yield* github.removeSite(yield* repositoryOf(id))) ? ("removed" as const) : ("missing" as const) };
      }),
    publish: ({ token, maybeImmutableIds, id, caller, archiveUrl, message }) =>
      runPublication({
        token,
        maybeImmutableIds,
        id,
        holder: caller.holder,
        allowPinnedByName: false,
        operation: function* ({ github, client, repository }) {
          const outcome = yield* publishSite({ github, client, repository, archiveUrl, message });
          // The component answers a failure as a refusal with this reason, which is what a caller reads.
          return outcome.status === "refused" ? yield* gitHubFailure(outcome.reason) : outcome;
        },
      }),
    publication: ({ token, maybeImmutableIds, id, caller, revision }) =>
      runPublication({
        token,
        maybeImmutableIds,
        id,
        holder: caller.holder,
        allowPinnedByName: true,
        operation: function* ({ github, repository }) {
          if (Option.isNone(yield* github.site(repository))) return { status: "missing" as const };
          const maybeBuild = Arr.findFirst(yield* github.builds(repository), ({ commit }) => commit === revision);
          // GitHub starts the build of a push in its own time, so a commit it hasn't built yet is one it is about to.
          if (Option.isNone(maybeBuild)) return { status: "building" as const };
          const build = maybeBuild.value;
          switch (build.status) {
            case "built":
              return { status: "served" as const };
            case "errored":
              return { status: "failed" as const, reason: Option.getOrElse(build.maybeError, () => `its build ended "${build.status}"`) };
            default:
              return { status: "building" as const };
          }
        },
      }),
  };
}
