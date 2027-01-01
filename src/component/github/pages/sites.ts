import type { Infer } from "convex/values";
import { Array as Arr, Effect, Equal, Layer, Option, Record, Schema, pipe } from "effect";
import { FetchHttpClient, HttpClient } from "effect/http";
import { reachIncludes, type OnName, type SystemCall, type SystemError, type SystemResolveResult, type SystemResource } from "jive-abstract-connector";
import { githubIdentity } from "../../../identity";
import { gitHubFailure, ofConnection, outsideReach, type GitHubFailure } from "../failure";
import { mayReceiveToken, type GitHubAddresses } from "../http/impl";
import type { GitHubToken } from "../http/interface";
import { isNumericId, parseRepositoryId, repositoryId } from "../names";
import { GitHub, repositoryName, type OwnedRepository, type PagesSite, type Repository } from "./client";
import type { staticSiteHostProvider } from "./provider";
import { PUBLISHING_BRANCH, PUBLISHING_PATH, ensureBranch, needsHttpsEnforcement, publishedFiles, publishSite, sourceProblem, stageFiles } from "./publishing";

type StaticSiteResource = SystemResource<typeof staticSiteHostProvider.resourceTypes.site, GitHubToken>;

/** The site resource type of the static-site-host provider, on GitHub Pages. */
export interface GitHubPagesSites extends StaticSiteResource {
  readonly resolve: (input: SystemCall<GitHubToken> & OnName) => Effect.Effect<SystemResolveResult, SystemError>;
}

function* repositoryOf(id: string): Effect.fn.Return<Repository, GitHubFailure> {
  const maybeRepository = parseRepositoryId(id);
  if (Option.isNone(maybeRepository)) return yield* gitHubFailure(`"${id.slice(0, 200)}" isn't a repository's owner/name`);
  return maybeRepository.value;
}

type SiteResource = Infer<typeof staticSiteHostProvider.resourceTypes.site.resource>;

/** What the site serves now as a caller reads it: a null head before the first publish. */
const encodePublishedFiles = Schema.encodeSync(
  Schema.Struct({
    status: Schema.Literal("found"),
    headSha: Schema.OptionFromNullOr(Schema.String),
    files: Schema.Array(Schema.Struct({ path: Schema.String, sha: Schema.String })),
  }),
);

/** A site as a caller reads it: null for a domain or a revision it doesn't have. */
const encodeSite = Schema.encodeSync(
  Schema.Struct({
    id: Schema.String,
    url: Schema.String,
    domain: Schema.OptionFromNullOr(Schema.String),
    revision: Schema.OptionFromNullOr(Schema.String),
  }),
);

const manualFetchLayer = FetchHttpClient.layer.pipe(Layer.provide(Layer.succeed(FetchHttpClient.RequestInit, { redirect: "manual" })));

function* resourceOf(input: {
  readonly github: GitHub;
  readonly repository: Repository;
  readonly site: PagesSite;
}): Effect.fn.Return<SiteResource, GitHubFailure> {
  const { github, repository, site } = input;
  const maybeHead = yield* github.branchHead({ repository, branch: PUBLISHING_BRANCH });
  return encodeSite({ id: repositoryName(repository), url: site.url, domain: site.maybeDomain, revision: maybeHead });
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
function linkedRepositoryProblem(site: Repository, maybeOwned: Option.Option<OwnedRepository>, linked: LinkedRepository): Option.Option<string> {
  const maybeSystem = Option.fromUndefinedOr(linked.system);
  if (Option.isSome(maybeSystem) && maybeSystem.value !== githubIdentity.system) {
    return Option.some(`GitHub Pages can only set up a site for a ${githubIdentity.system} repository, not "${maybeSystem.value.slice(0, 100)}"`);
  }
  const expectedId = repositoryId(site);
  if (isNumericId(linked.id)) {
    if (!Option.exists(maybeOwned, ({ repositoryId: repoId }) => repoId === linked.id)) {
      return Option.some(`GitHub Pages site "${repositoryName(site)}" must be wired to the same GitHub repository, not "${linked.id.slice(0, 200)}"`);
    }
  } else {
    const maybeLinked = parseRepositoryId(linked.id);
    if (Option.isNone(maybeLinked)) {
      return Option.some(`linked repository "${linked.id.slice(0, 200)}" isn't a repository's owner/name`);
    }
    if (repositoryId(maybeLinked.value) !== expectedId) {
      return Option.some(`GitHub Pages site "${repositoryName(site)}" must be wired to the same GitHub repository, not "${linked.id.slice(0, 200)}"`);
    }
  }
  const maybeLinkedImmutableId = Option.fromUndefinedOr(linked.immutableId);
  if (Option.isSome(maybeLinkedImmutableId) && Option.isSome(maybeOwned) && maybeLinkedImmutableId.value !== maybeOwned.value.repositoryId) {
    return Option.some(`GitHub Pages site "${repositoryName(site)}" must be wired to the same GitHub repository, not "${maybeLinkedImmutableId.value}"`);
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

/** Makes sure the repository's site is served from the publishing branch with HTTPS enforced once the certificate exists, changing only what is wrong. */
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
  }
  if (Option.isNone(maybeSite)) return { status: "refused", reason: `GitHub shows no Pages site on ${repositoryName(repository)} after making one` };
  const site = maybeSite.value;
  const needsSourceFix = Option.isSome(sourceProblem(site));
  const maybeNeededDomain = Option.filter(maybeDomainChange, ({ maybeDomain }) => !sameDomain(site.maybeDomain, maybeDomain));
  const maybeNextDomain = Option.match(maybeNeededDomain, { onNone: () => site.maybeDomain, onSome: ({ maybeDomain }) => maybeDomain });
  const enforceHttps = Option.isNone(maybeNeededDomain) && needsHttpsEnforcement(site);
  if (!needsSourceFix && Option.isNone(maybeNeededDomain) && !enforceHttps) {
    return { status: "ready", resource: yield* resourceOf({ github, repository, site }) };
  }
  if (needsSourceFix) yield* ensureBranch({ github, repository });
  const maybePutDomain = Option.match(maybeNeededDomain, {
    onNone: () => Option.map(site.maybeDomain, Option.some),
    onSome: ({ maybeDomain }) => Option.some(maybeDomain),
  });
  yield* github.updateSite({
    repository,
    maybeSource: needsSourceFix ? Option.some({ branch: PUBLISHING_BRANCH, path: PUBLISHING_PATH }) : Option.none(),
    maybeDomainChange: maybePutDomain,
    maybeHttpsEnforced: enforceHttps ? Option.some(true) : Option.none(),
  });
  return {
    status: "ready",
    resource: yield* resourceOf({
      github,
      repository,
      site: {
        ...site,
        maybeDomain: maybeNextDomain,
        maybeHttpsEnforced: enforceHttps ? Option.some(true) : site.maybeHttpsEnforced,
      },
    }),
  };
}

/**
 * Resolves either a lasting numeric GitHub repository ID or `owner/name`, enforcing `reach` on the repository's owner.
 * Returns `Option.none()` when a numeric repository ID is not found on GitHub.
 */
function* resolveTarget(input: {
  readonly github: GitHub;
  readonly id: string;
  readonly reach: ReadonlyArray<string>;
}): Effect.fn.Return<Option.Option<{ readonly repository: Repository; readonly maybeOwned: Option.Option<OwnedRepository> }>, GitHubFailure> {
  if (isNumericId(input.id)) {
    const maybeOwned = yield* input.github.repositoryById(input.id);
    if (Option.isNone(maybeOwned)) return Option.none();
    const owned = maybeOwned.value;
    if (!reachIncludes(input.reach, owned.owner)) return yield* outsideReach(owned.owner);
    return Option.some({ repository: { owner: owned.owner, name: owned.name }, maybeOwned: Option.some(owned) });
  }
  const repository = yield* repositoryOf(input.id);
  if (!reachIncludes(input.reach, repository.owner)) return yield* outsideReach(repository.owner);
  return Option.some({ repository, maybeOwned: Option.none() });
}

/**
 * GitHub Pages as a static site host. A GitHub connector's component gives it the connection's token on each call,
 * after checking organization ownership, connection reach, and enabled resource types, and nothing here keeps or
 * returns the token.
 */
export function githubPagesSites(addresses: () => GitHubAddresses): GitHubPagesSites {
  type Operation<A> = (dependencies: { readonly github: GitHub }) => Effect.fn.Return<A, GitHubFailure>;
  const run = <A>(input: {
    readonly token: GitHubToken;
    readonly manualRedirect: boolean;
    readonly operation: Operation<A>;
  }): Effect.Effect<A, SystemError> => {
    const { api } = addresses();
    if (!mayReceiveToken(api)) return Effect.fail(gitHubFailure("GitHub's address isn't HTTPS, so nothing was sent"));
    const fetchClient = input.manualRedirect ? manualFetchLayer : FetchHttpClient.layer;
    return ofConnection(
      pipe(
        HttpClient.HttpClient,
        Effect.flatMap((client) =>
          Effect.gen(() =>
            input.operation({ github: new GitHub(client, { apiUrl: api, accessToken: input.token.accessToken, maybeOwnedRepository: Option.none() }) }),
          ),
        ),
        Effect.provide(fetchClient),
      ),
    );
  };

  /**
   * Runs one of a site's publishing operations. A numeric repository ID resolves its current owner/name, checks
   * connection reach, and pins every subsequent GitHub request to those verified repository and owner IDs without
   * following redirects.
   */
  const runPublication = <A>(input: {
    readonly token: GitHubToken;
    readonly id: string;
    readonly reach: ReadonlyArray<string>;
    readonly operation: (dependencies: { readonly github: GitHub; readonly repository: Repository }) => Effect.fn.Return<A, GitHubFailure>;
  }): Effect.Effect<A | { readonly status: "missing" }, SystemError> =>
    run({
      token: input.token,
      manualRedirect: isNumericId(input.id),
      operation: function* ({ github }) {
        const maybeTarget = yield* resolveTarget({ github, id: input.id, reach: input.reach });
        if (Option.isNone(maybeTarget)) return { status: "missing" as const };
        const { repository, maybeOwned } = maybeTarget.value;
        const activeGitHub = Option.match(maybeOwned, { onNone: () => github, onSome: (owned) => github.pinnedTo(owned) });
        return yield* input.operation({ github: activeGitHub, repository });
      },
    });

  return {
    resolve: ({ token, name, reach }) =>
      run({
        token,
        manualRedirect: true,
        operation: function* ({ github }) {
          const maybeRepository = parseRepositoryId(name);
          if (Option.isNone(maybeRepository)) return { status: "not_found" as const };
          if (!reachIncludes(reach, maybeRepository.value.owner)) return yield* outsideReach(maybeRepository.value.owner);
          const maybeOwned = yield* github.repositoryByName(maybeRepository.value);
          if (Option.isNone(maybeOwned)) return { status: "not_found" as const };
          if (!reachIncludes(reach, maybeOwned.value.owner)) return yield* outsideReach(maybeOwned.value.owner);
          return { status: "resolved" as const, immutableId: maybeOwned.value.repositoryId };
        },
      }),
    create: ({ token, spec, reach }) =>
      run({
        token,
        manualRedirect: false,
        operation: function* ({ github }) {
          const repository = yield* repositoryOf(`${spec.repository.owner}/${spec.repository.name}`);
          if (!reachIncludes(reach, repository.owner)) return yield* outsideReach(repository.owner);
          const maybeDomainChange = Option.map(Option.fromUndefinedOr(spec.domain), (domain) => ({ maybeDomain: Option.some(domain) }));
          return yield* ensureSite({ github, repository, maybeDomainChange });
        },
      }),
    setup: (input) =>
      run({
        token: input.token,
        manualRedirect: isNumericId(input.id),
        operation: function* ({ github }) {
          const maybeTarget = yield* resolveTarget({ github, id: input.id, reach: input.reach });
          if (Option.isNone(maybeTarget)) return { status: "refused" as const, reason: `GitHub repository "${input.id}" was not found` };
          const { repository, maybeOwned } = maybeTarget.value;
          const maybeProblem = linkedRepositoryProblem(repository, maybeOwned, input.repository);
          if (Option.isSome(maybeProblem)) return { status: "refused" as const, reason: maybeProblem.value };
          // A caller that leaves the domain out keeps it, and one that sends null ends it.
          const maybeDomainChange = pipe(
            Option.fromUndefinedOr(input.domain),
            Option.map((domain) => ({ maybeDomain: Option.fromNullOr(domain) })),
          );
          const activeGitHub = Option.match(maybeOwned, { onNone: () => github, onSome: (owned) => github.pinnedTo(owned) });
          return yield* ensureSite({ github: activeGitHub, repository, maybeDomainChange });
        },
      }),
    get: ({ token, id, reach }) =>
      run({
        token,
        manualRedirect: isNumericId(id),
        operation: function* ({ github }) {
          const maybeTarget = yield* resolveTarget({ github, id, reach });
          if (Option.isNone(maybeTarget)) return { status: "missing" as const };
          const { repository, maybeOwned } = maybeTarget.value;
          const activeGitHub = Option.match(maybeOwned, { onNone: () => github, onSome: (owned) => github.pinnedTo(owned) });
          const maybeSite = yield* activeGitHub.site(repository);
          if (Option.isNone(maybeSite)) return { status: "missing" as const };
          return { status: "found" as const, resource: yield* resourceOf({ github: activeGitHub, repository, site: maybeSite.value }) };
        },
      }),
    list: ({ token, parent, reach }) =>
      run({
        token,
        manualRedirect: false,
        operation: function* ({ github }) {
          if (!reachIncludes(reach, parent.owner)) return yield* outsideReach(parent.owner);
          const resources: Array<SiteResource> = [];
          for (const repository of yield* github.repositoriesWithSites(parent.owner)) {
            const maybeSite = yield* github.site(repository);
            if (Option.isSome(maybeSite)) resources.push(yield* resourceOf({ github, repository, site: maybeSite.value }));
          }
          return resources;
        },
      }),
    update: ({ token, id, reach, changes }) =>
      run({
        token,
        manualRedirect: isNumericId(id),
        operation: function* ({ github }) {
          const maybeTarget = yield* resolveTarget({ github, id, reach });
          if (Option.isNone(maybeTarget)) return { status: "missing" as const };
          const { repository, maybeOwned } = maybeTarget.value;
          const activeGitHub = Option.match(maybeOwned, { onNone: () => github, onSome: (owned) => github.pinnedTo(owned) });
          const maybeSite = yield* activeGitHub.site(repository);
          if (Option.isNone(maybeSite)) return { status: "missing" as const };
          const site = maybeSite.value;
          // A caller that leaves the domain out keeps it, and one that sends null ends it.
          const maybeChange = pipe(
            Option.fromUndefinedOr(changes.domain),
            Option.map((domain) => ({ maybeDomain: Option.fromNullOr(domain) })),
          );
          const maybeNeededDomain = Option.filter(maybeChange, ({ maybeDomain }) => !sameDomain(site.maybeDomain, maybeDomain));
          const enforceHttps = Option.isNone(maybeNeededDomain) && needsHttpsEnforcement(site);
          if (Option.isNone(maybeNeededDomain) && !enforceHttps) {
            return { status: "ready" as const, resource: yield* resourceOf({ github: activeGitHub, repository, site }) };
          }
          const maybePutDomain = Option.match(maybeNeededDomain, {
            onNone: () => Option.map(site.maybeDomain, Option.some),
            onSome: ({ maybeDomain }) => Option.some(maybeDomain),
          });
          const maybeNextDomain = Option.match(maybeNeededDomain, { onNone: () => site.maybeDomain, onSome: ({ maybeDomain }) => maybeDomain });
          yield* activeGitHub.updateSite({
            repository,
            maybeSource: Option.none(),
            maybeDomainChange: maybePutDomain,
            maybeHttpsEnforced: enforceHttps ? Option.some(true) : Option.none(),
          });
          return {
            status: "ready" as const,
            resource: yield* resourceOf({
              github: activeGitHub,
              repository,
              site: {
                ...site,
                maybeDomain: maybeNextDomain,
                maybeHttpsEnforced: enforceHttps ? Option.some(true) : site.maybeHttpsEnforced,
              },
            }),
          };
        },
      }),
    remove: ({ token, id, reach }) =>
      run({
        token,
        manualRedirect: isNumericId(id),
        operation: function* ({ github }) {
          const maybeTarget = yield* resolveTarget({ github, id, reach });
          if (Option.isNone(maybeTarget)) return { status: "missing" as const };
          const { repository, maybeOwned } = maybeTarget.value;
          const activeGitHub = Option.match(maybeOwned, { onNone: () => github, onSome: (owned) => github.pinnedTo(owned) });
          return { status: (yield* activeGitHub.removeSite(repository)) ? ("removed" as const) : ("missing" as const) };
        },
      }),
    publishedFiles: ({ token, id, reach }) =>
      runPublication({
        token,
        id,
        reach,
        operation: function* ({ github, repository }) {
          const outcome = yield* publishedFiles({ github, repository });
          if (outcome.status === "refused") return yield* gitHubFailure(outcome.reason);
          const encoded = encodePublishedFiles({ status: outcome.status, headSha: outcome.maybeHead, files: outcome.files });
          return { ...encoded, files: [...encoded.files] };
        },
      }),
    stageFiles: ({ token, id, reach, files }) =>
      runPublication({
        token,
        id,
        reach,
        operation: function* ({ github, repository }) {
          const outcome = yield* stageFiles({ github, repository, files });
          // The component answers a failure as a refusal with this reason, which is what a caller reads.
          if (outcome.status === "refused") return yield* gitHubFailure(outcome.reason);
          return { status: outcome.status, files: [...outcome.files] };
        },
      }),
    publish: (input) =>
      runPublication({
        token: input.token,
        id: input.id,
        reach: input.reach,
        operation: function* ({ github, repository }) {
          // Left out, it publishes on whatever the branch holds; null, only while there is no branch yet.
          const maybeExpectedHead = Option.map(Option.fromUndefinedOr(input.expectedHeadSha), Option.fromNullOr);
          const outcome = yield* publishSite({ github, repository, files: input.files, message: input.message, maybeExpectedHead });
          return outcome.status === "refused" ? yield* gitHubFailure(outcome.reason) : outcome;
        },
      }),
    publication: ({ token, id, reach, revision }) =>
      runPublication({
        token,
        id,
        reach,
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
