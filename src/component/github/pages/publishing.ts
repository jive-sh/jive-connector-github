import { Array as Arr, Effect, Equal, Option } from "effect";
import { siteFileLimits } from "jive-resource-provider-static-site-host";
import { gitHubFailure, type GitHubFailure } from "../failure";
import { repositoryName, type GitHub, type PagesSite, type Repository } from "./client";
import { base64Of, blobSha, manifestProblem, sameFiles, stagedContents, textOf, type SiteFile } from "./files";

/** The branch a site is published to, at its root, which GitHub Pages serves ("Deploy from a branch", gh-pages, /). */
export const PUBLISHING_BRANCH = "gh-pages";
export const PUBLISHING_PATH = "/";

/** The file of the publishing branch GitHub Pages reads as the site's domain. */
const DOMAIN_FILE = "CNAME";
/** The longest a CNAME file is read: a domain name is at most 253 characters. */
const LONGEST_DOMAIN_FILE_BYTES = 1024;

type Refused = { readonly status: "refused"; readonly reason: string };

export type PublishOutcome = { readonly status: "published"; readonly revision: string } | Refused;
export type PublishedFilesOutcome = { readonly status: "found"; readonly maybeHead: Option.Option<string>; readonly files: ReadonlyArray<SiteFile> } | Refused;
export type StageOutcome = { readonly status: "staged"; readonly files: ReadonlyArray<SiteFile> } | Refused;

/**
 * Checks whether the caller also holds an `administer` grant on this `static-site-host.site` and returns the `GitHub`
 * client authorized for administrative Pages mutations (enforcing any immutable-ID pin on that grant), or none when the
 * caller lacks the `administer` grant.
 */
export type AdministerAccess = () => Effect.fn.Return<Option.Option<GitHub>, GitHubFailure>;

const refused = (reason: string): Refused => ({ status: "refused", reason });

/** GitHub builds these states are still on their way to the site. A push starts the build. */
const FAILED_BUILD = "errored";

/** The shape of a freshly auto-provisioned GitHub Pages site: served from `gh-pages` at `/`, with no custom domain. */
const UNPROVISIONED_SITE: PagesSite = {
  maybeBuildType: Option.some("legacy"),
  maybeSource: Option.some({ branch: PUBLISHING_BRANCH, path: PUBLISHING_PATH }),
  maybeDomain: Option.none(),
  maybeHttpsEnforced: Option.some(true),
  maybeHttpsCertificateState: Option.none(),
  url: "",
};

const missingAdministerGrant = (repository: Repository, maybeSourceProblem: Option.Option<string>, needsHttps: boolean): string => {
  const name = repositoryName(repository);
  const settings = `https://github.com/${name}/settings/pages`;
  const grant = `an "administer" grant on static-site-host.site "${name}"`;
  if (Option.isSome(maybeSourceProblem) && needsHttps) {
    return `${name}'s GitHub Pages would not serve what this publishes (${maybeSourceProblem.value}, not the branch ${PUBLISHING_BRANCH} at ${PUBLISHING_PATH}) and does not have Enforce HTTPS turned on. Correcting the Pages source and turning on Enforce HTTPS requires ${grant} (or update it at ${settings})`;
  }
  if (Option.isSome(maybeSourceProblem)) {
    return `${name}'s GitHub Pages would not serve what this publishes: ${maybeSourceProblem.value}, not the branch ${PUBLISHING_BRANCH} at ${PUBLISHING_PATH}. Correcting the Pages source requires ${grant} (or set it to "Deploy from a branch", ${PUBLISHING_BRANCH}, ${PUBLISHING_PATH} at ${settings})`;
  }
  return `${name}'s GitHub Pages has an HTTPS certificate ready, but Enforce HTTPS is off. Turning on Enforce HTTPS requires ${grant} (or enable it at ${settings})`;
};

/**
 * Whether GitHub has a ready TLS certificate for the site so `https_enforced: true` can be turned on:
 * - For a custom domain (`cname`), GitHub reports `https_certificate.state === "approved"` once provisioned.
 * - For the default `*.github.io` address (no custom domain), GitHub's built-in certificate already exists unless
 *   GitHub explicitly reports a non-approved `https_certificate` state.
 */
export function hasHttpsCertificate(site: PagesSite): boolean {
  if (Option.isSome(site.maybeDomain)) {
    return Option.contains(site.maybeHttpsCertificateState, "approved");
  }
  return Option.match(site.maybeHttpsCertificateState, {
    onNone: () => true,
    onSome: (state) => state === "approved",
  });
}

/** Whether GitHub reports HTTPS is not yet enforced and a certificate exists to turn it on. */
export function needsHttpsEnforcement(site: PagesSite): boolean {
  return Option.contains(site.maybeHttpsEnforced, false) && hasHttpsCertificate(site);
}

/**
 * Makes the publishing branch when the repository has none: GitHub makes no Pages site of a branch that doesn't exist.
 * Answers the commit it created when this call made the branch, or none when the branch already existed or appeared meanwhile.
 */
export function* ensureBranch(input: { readonly github: GitHub; readonly repository: Repository }): Effect.fn.Return<Option.Option<string>, GitHubFailure> {
  const { github, repository } = input;
  if (Option.isSome(yield* github.branchHead({ repository, branch: PUBLISHING_BRANCH }))) return Option.none();
  const tree = yield* github.createTree({ repository, files: [{ path: ".nojekyll", content: "" }] });
  const commit = yield* github.createCommit({ repository, message: "An empty site, until the first deploy", tree, maybeParent: Option.none() });
  // False when another call made it meanwhile, which is the same outcome for callers that don't require an empty branch.
  const created = yield* github.moveBranch({ repository, branch: PUBLISHING_BRANCH, commit, maybeFrom: Option.none() });
  return created ? Option.some(commit) : Option.none();
}

/** Why a repository's Pages settings wouldn't serve the publishing branch, or none when they would. */
export function sourceProblem(site: PagesSite): Option.Option<string> {
  if (
    Option.contains(site.maybeBuildType, "legacy") &&
    Option.exists(site.maybeSource, ({ branch, path }) => branch === PUBLISHING_BRANCH && path === PUBLISHING_PATH)
  )
    return Option.none();
  return Option.some(
    Option.contains(site.maybeBuildType, "workflow")
      ? "its Pages source is GitHub Actions"
      : Option.match(site.maybeSource, {
          onNone: () => "its Pages source isn't set",
          onSome: ({ branch, path }) => `its Pages source is the branch ${branch} at ${path}`,
        }),
  );
}

/**
 * Ensures the repository has a GitHub Pages site when missing (creating `gh-pages` if needed and enabling Pages from
 * `gh-pages` at `/`), then reconciles any wrong source or ready-but-unenforced HTTPS when the caller holds an
 * `administer` grant (preserving custom domains) and refuses naming the missing grant otherwise.
 */
function* ensurePagesSite(input: {
  readonly github: GitHub;
  readonly repository: Repository;
  readonly administer: AdministerAccess;
}): Effect.fn.Return<{ readonly status: "ready"; readonly site: PagesSite } | Refused, GitHubFailure> {
  const { github, repository, administer } = input;
  const maybeExisting = yield* github.site(repository);
  let site: PagesSite;
  if (Option.isSome(maybeExisting)) {
    site = maybeExisting.value;
  } else {
    yield* ensureBranch({ github, repository });
    yield* github.createSite({ repository, branch: PUBLISHING_BRANCH, path: PUBLISHING_PATH });
    const maybeCreated = yield* github.site(repository);
    if (Option.isNone(maybeCreated)) {
      return yield* gitHubFailure(`GitHub shows no Pages site on ${repositoryName(repository)} after making one`);
    }
    site = maybeCreated.value;
  }
  const maybeSourceProblem = sourceProblem(site);
  const enforceHttps = needsHttpsEnforcement(site);
  if (Option.isNone(maybeSourceProblem) && !enforceHttps) return { status: "ready", site };
  const maybeAdminGitHub = yield* administer();
  if (Option.isNone(maybeAdminGitHub)) return refused(missingAdministerGrant(repository, maybeSourceProblem, enforceHttps));
  const adminGitHub = maybeAdminGitHub.value;
  if (Option.isSome(maybeSourceProblem)) yield* ensureBranch({ github: adminGitHub, repository });
  yield* adminGitHub.updateSite({
    repository,
    maybeSource: Option.map(maybeSourceProblem, () => ({ branch: PUBLISHING_BRANCH, path: PUBLISHING_PATH })),
    maybeDomainChange: Option.map(site.maybeDomain, Option.some),
    maybeHttpsEnforced: enforceHttps ? Option.some(true) : Option.none(),
  });
  const maybeUpdated = yield* github.site(repository);
  if (Option.isNone(maybeUpdated)) {
    return yield* gitHubFailure(`GitHub shows no Pages site on ${repositoryName(repository)} after updating it`);
  }
  if (Option.isSome(sourceProblem(maybeUpdated.value))) {
    return yield* gitHubFailure(
      `${repositoryName(repository)}'s GitHub Pages source is still not ${PUBLISHING_BRANCH} at ${PUBLISHING_PATH} after updating it`,
    );
  }
  return { status: "ready", site: maybeUpdated.value };
}

/** Every file the publishing branch holds at `head`, failing when GitHub lists only part of them or more than a site may have. */
function* filesAt(input: {
  readonly github: GitHub;
  readonly repository: Repository;
  readonly head: string;
}): Effect.fn.Return<ReadonlyArray<SiteFile>, GitHubFailure> {
  const { github, repository, head } = input;
  const { files, complete } = yield* github.treeFiles({ repository, tree: yield* github.commitTree({ repository, commit: head }) });
  if (!complete || files.length > siteFileLimits.mostFiles) {
    return yield* gitHubFailure(
      `${repositoryName(repository)}'s ${PUBLISHING_BRANCH} holds more files than the ${siteFileLimits.mostFiles} a site may have, so they can't be listed`,
    );
  }
  return files;
}

/**
 * What the site serves now: the publishing branch's head and each of its files, nothing before the first publish.
 * Idempotently provisions GitHub Pages when missing, and with an `administer` grant corrects a wrong Pages source and
 * turns on Enforce HTTPS once the certificate exists (preserving custom domains).
 */
export function* publishedFiles(input: {
  readonly github: GitHub;
  readonly repository: Repository;
  readonly administer: AdministerAccess;
}): Effect.fn.Return<PublishedFilesOutcome, GitHubFailure> {
  const { github, repository, administer } = input;
  const ensured = yield* ensurePagesSite({ github, repository, administer });
  if (ensured.status === "refused") return ensured;
  const maybeHead = yield* github.branchHead({ repository, branch: PUBLISHING_BRANCH });
  if (Option.isNone(maybeHead)) return { status: "found", maybeHead, files: [] };
  return { status: "found", maybeHead, files: yield* filesAt({ github, repository, head: maybeHead.value }) };
}

/**
 * Gives GitHub the contents of one call's files and answers each file's blob, checked against what GitHub stored. Text
 * goes in one tree request whose tree nothing keeps, its files under names of their own so no path of the site can
 * clash; a file that isn't text goes as a blob of its own. The same contents twice go once. Idempotently provisions
 * GitHub Pages when missing after validating the staged files, and with an `administer` grant corrects a wrong Pages
 * source and turns on Enforce HTTPS once the certificate exists (preserving custom domains).
 */
export function* stageFiles(input: {
  readonly github: GitHub;
  readonly repository: Repository;
  readonly files: ReadonlyArray<{ readonly path: string; readonly contentBase64: string }>;
  readonly administer: AdministerAccess;
}): Effect.fn.Return<StageOutcome, GitHubFailure> {
  const { github, repository, administer } = input;
  const read = stagedContents(input.files);
  if (read.status === "refused") return read;
  const ensured = yield* ensurePagesSite({ github, repository, administer });
  if (ensured.status === "refused") return ensured;
  const staged: Array<SiteFile> = [];
  const given = new Set<string>();
  const texts: Array<{ readonly path: string; readonly content: string; readonly sha: string }> = [];
  for (const { path, bytes } of read.contents) {
    const sha = yield* Effect.promise(() => blobSha(bytes));
    staged.push({ path, sha });
    if (given.has(sha)) continue;
    given.add(sha);
    const maybeText = textOf(bytes);
    if (Option.isSome(maybeText)) {
      texts.push({ path: String(texts.length), content: maybeText.value, sha });
      continue;
    }
    const created = yield* github.createBlob({ repository, base64: base64Of(bytes) });
    if (created !== sha) return yield* gitHubFailure(`GitHub stored ${path} as ${created}, not as the bytes it was given (${sha})`);
  }
  if (texts.length > 0) {
    const made = yield* github.createTreeOf({ repository, files: texts.map(({ path, content }) => ({ path, content })) });
    if (made.status === "refused") return yield* gitHubFailure(`GitHub refused the staged text files: ${made.reason}`);
    const stored = new Map(made.tree.files.map(({ path, sha }) => [path, sha]));
    const maybeWrong = Arr.findFirst(texts, ({ path, sha }) => !Option.contains(Option.fromUndefinedOr(stored.get(path)), sha));
    if (Option.isSome(maybeWrong)) return yield* gitHubFailure("GitHub stored a staged text file as other bytes than it was given");
  }
  return { status: "staged", files: staged };
}

/**
 * The domain a CNAME blob names, read from GitHub rather than taken from the caller, or why it names none: a manifest
 * names blobs, and only their bytes say which domain the site would be served at.
 */
function* domainOf(input: {
  readonly github: GitHub;
  readonly repository: Repository;
  readonly sha: string;
}): Effect.fn.Return<{ readonly status: "named"; readonly domain: string } | Refused, GitHubFailure> {
  const maybeBytes = yield* input.github.blob({ repository: input.repository, sha: input.sha });
  if (Option.isNone(maybeBytes)) return refused(`GitHub has no blob ${input.sha} for ${DOMAIN_FILE}; stage it before publishing`);
  const maybeText = Option.filter(textOf(maybeBytes.value), () => maybeBytes.value.byteLength <= LONGEST_DOMAIN_FILE_BYTES);
  if (Option.isNone(maybeText)) return refused(`the site's ${DOMAIN_FILE} isn't a domain name`);
  return { status: "named", domain: maybeText.value.trim() };
}

/**
 * Why the manifest isn't a site this repository's Pages serves as it is set up, or none. Its CNAME is the site's domain,
 * which publishing never changes: that takes "administer", not "publish", so the CNAME blob's bytes must name the domain
 * the site is served at now, and a site served at a domain must keep its CNAME.
 */
function* siteProblem(input: {
  readonly github: GitHub;
  readonly repository: Repository;
  readonly files: ReadonlyArray<SiteFile>;
  readonly site: PagesSite;
}): Effect.fn.Return<Option.Option<string>, GitHubFailure> {
  const { github, repository, files, site } = input;
  const paths = new Set(files.map(({ path }) => path));
  if (!paths.has("index.html")) return Option.some("the site has no index.html at its root");
  if (!paths.has(".nojekyll"))
    return Option.some("the site has no .nojekyll at its root, so GitHub Pages would leave out every file and folder starting with _");
  const maybeServed = Option.map(site.maybeDomain, (domain) => domain.toLowerCase());
  const maybeDomainFile = Arr.findFirst(files, ({ path }) => path === DOMAIN_FILE);
  if (Option.isNone(maybeDomainFile)) {
    return Option.map(maybeServed, (served) => `the site has no ${DOMAIN_FILE} but is served at ${served}; publishing doesn't change a site's domain`);
  }
  const named = yield* domainOf({ github, repository, sha: maybeDomainFile.value.sha });
  if (named.status === "refused") return Option.some(named.reason);
  if (Option.contains(maybeServed, named.domain.toLowerCase())) return Option.none();
  return Option.some(
    `the site's ${DOMAIN_FILE} names ${named.domain === "" ? "no domain" : named.domain} but the site is served at ${Option.getOrElse(site.maybeDomain, () => "no domain of its own")}; publishing doesn't change a site's domain`,
  );
}

const MOVED = `${PUBLISHING_BRANCH} moved while this deploy ran, most likely another deploy publishing first; nothing was overwritten, and deploying again publishes on top of it`;

/**
 * Publishes the site the manifest names: makes the branch hold exactly its files, in one commit on top of what the
 * branch held when this started (only while that is `maybeExpectedHead`, when given), and moves the branch only from
 * there. Idempotently provisions GitHub Pages when missing (without touching custom domains) only after verifying the
 * manifest, `maybeExpectedHead`, and root/domain rules. When an existing site has a wrong Pages source or ready HTTPS
 * certificate with Enforce HTTPS off, corrects it with an `administer` grant (preserving custom domains) or refuses
 * naming the missing grant.
 */
export function* publishSite(input: {
  readonly github: GitHub;
  readonly repository: Repository;
  readonly files: ReadonlyArray<SiteFile>;
  readonly message: string;
  /** The head the caller read the site at, none for a branch that didn't exist; none at all to publish on whatever is there. */
  readonly maybeExpectedHead: Option.Option<Option.Option<string>>;
  readonly administer: AdministerAccess;
}): Effect.fn.Return<PublishOutcome, GitHubFailure> {
  const { github, repository, files, administer } = input;
  const maybeManifestProblem = manifestProblem(files);
  if (Option.isSome(maybeManifestProblem)) return refused(`the manifest isn't a site to publish: ${maybeManifestProblem.value}`);
  const maybeExistingSite = yield* github.site(repository);
  let maybeHead: Option.Option<string>;
  if (Option.isSome(maybeExistingSite)) {
    const existingSite = maybeExistingSite.value;
    const maybeSourceProblem = sourceProblem(existingSite);
    const enforceHttps = needsHttpsEnforcement(existingSite);
    if (Option.isSome(maybeSourceProblem) || enforceHttps) {
      const maybeAdminGitHub = yield* administer();
      if (Option.isNone(maybeAdminGitHub)) return refused(missingAdministerGrant(repository, maybeSourceProblem, enforceHttps));
      const adminGitHub = maybeAdminGitHub.value;
      const maybeInitialHead = yield* github.branchHead({ repository, branch: PUBLISHING_BRANCH });
      if (Option.exists(input.maybeExpectedHead, (maybeExpected) => !Equal.equals(maybeExpected, maybeInitialHead))) return refused(MOVED);
      const maybeInitialProblem = yield* siteProblem({ github, repository, files, site: existingSite });
      if (Option.isSome(maybeInitialProblem)) return refused(maybeInitialProblem.value);
      const needsBranch = Option.isSome(maybeSourceProblem) && Option.isNone(maybeInitialHead);
      const maybeProvisionedHead = needsBranch ? yield* ensureBranch({ github: adminGitHub, repository }) : Option.none<string>();
      if (needsBranch && Option.isNone(maybeProvisionedHead) && Option.isSome(input.maybeExpectedHead)) return refused(MOVED);
      yield* adminGitHub.updateSite({
        repository,
        maybeSource: Option.map(maybeSourceProblem, () => ({ branch: PUBLISHING_BRANCH, path: PUBLISHING_PATH })),
        maybeDomainChange: Option.map(existingSite.maybeDomain, Option.some),
        maybeHttpsEnforced: enforceHttps ? Option.some(true) : Option.none(),
      });
      const maybeUpdatedSite = yield* github.site(repository);
      if (Option.isNone(maybeUpdatedSite)) {
        return yield* gitHubFailure(`GitHub shows no Pages site on ${repositoryName(repository)} after updating it`);
      }
      const updatedSite = maybeUpdatedSite.value;
      if (Option.isSome(sourceProblem(updatedSite))) {
        return yield* gitHubFailure(
          `${repositoryName(repository)}'s GitHub Pages source is still not ${PUBLISHING_BRANCH} at ${PUBLISHING_PATH} after updating it`,
        );
      }
      const maybeUpdatedProblem = yield* siteProblem({ github, repository, files, site: updatedSite });
      if (Option.isSome(maybeUpdatedProblem)) return refused(maybeUpdatedProblem.value);
      maybeHead = Option.isSome(maybeProvisionedHead)
        ? maybeProvisionedHead
        : Option.isSome(maybeInitialHead)
          ? maybeInitialHead
          : Option.isSome(maybeSourceProblem)
            ? yield* github.branchHead({ repository, branch: PUBLISHING_BRANCH })
            : Option.none();
    } else {
      maybeHead = yield* github.branchHead({ repository, branch: PUBLISHING_BRANCH });
      if (Option.exists(input.maybeExpectedHead, (maybeExpected) => !Equal.equals(maybeExpected, maybeHead))) return refused(MOVED);
      const maybeProblem = yield* siteProblem({ github, repository, files, site: existingSite });
      if (Option.isSome(maybeProblem)) return refused(maybeProblem.value);
    }
  } else {
    const maybeInitialHead = yield* github.branchHead({ repository, branch: PUBLISHING_BRANCH });
    if (Option.exists(input.maybeExpectedHead, (maybeExpected) => !Equal.equals(maybeExpected, maybeInitialHead))) return refused(MOVED);
    const maybeInitialProblem = yield* siteProblem({ github, repository, files, site: UNPROVISIONED_SITE });
    if (Option.isSome(maybeInitialProblem)) return refused(maybeInitialProblem.value);
    const maybeProvisionedHead = Option.isSome(maybeInitialHead) ? Option.none<string>() : yield* ensureBranch({ github, repository });
    if (Option.isNone(maybeInitialHead) && Option.isNone(maybeProvisionedHead) && Option.isSome(input.maybeExpectedHead)) return refused(MOVED);
    yield* github.createSite({ repository, branch: PUBLISHING_BRANCH, path: PUBLISHING_PATH });
    const maybeCreatedSite = yield* github.site(repository);
    if (Option.isNone(maybeCreatedSite)) {
      return yield* gitHubFailure(`GitHub shows no Pages site on ${repositoryName(repository)} after making one`);
    }
    let site = maybeCreatedSite.value;
    const maybeSourceProblem = sourceProblem(site);
    const enforceHttps = needsHttpsEnforcement(site);
    if (Option.isSome(maybeSourceProblem) || enforceHttps) {
      const maybeAdminGitHub = yield* administer();
      if (Option.isNone(maybeAdminGitHub)) return refused(missingAdministerGrant(repository, maybeSourceProblem, enforceHttps));
      const adminGitHub = maybeAdminGitHub.value;
      yield* adminGitHub.updateSite({
        repository,
        maybeSource: Option.map(maybeSourceProblem, () => ({ branch: PUBLISHING_BRANCH, path: PUBLISHING_PATH })),
        maybeDomainChange: Option.map(site.maybeDomain, Option.some),
        maybeHttpsEnforced: enforceHttps ? Option.some(true) : Option.none(),
      });
      const maybeUpdatedSite = yield* github.site(repository);
      if (Option.isNone(maybeUpdatedSite)) {
        return yield* gitHubFailure(`GitHub shows no Pages site on ${repositoryName(repository)} after updating it`);
      }
      site = maybeUpdatedSite.value;
      if (Option.isSome(sourceProblem(site))) {
        return yield* gitHubFailure(
          `${repositoryName(repository)}'s GitHub Pages source is still not ${PUBLISHING_BRANCH} at ${PUBLISHING_PATH} after updating it`,
        );
      }
    }
    const maybeProblem = yield* siteProblem({ github, repository, files, site });
    if (Option.isSome(maybeProblem)) return refused(maybeProblem.value);
    if (Option.isSome(maybeProvisionedHead)) {
      maybeHead = maybeProvisionedHead;
    } else {
      maybeHead = yield* github.branchHead({ repository, branch: PUBLISHING_BRANCH });
      if (Option.exists(input.maybeExpectedHead, (maybeExpected) => !Equal.equals(maybeExpected, maybeHead))) return refused(MOVED);
    }
  }

  const maybeBefore = Option.isNone(maybeHead)
    ? Option.none()
    : Option.some(yield* github.treeFiles({ repository, tree: yield* github.commitTree({ repository, commit: maybeHead.value }) }));
  if (Option.isSome(maybeHead) && Option.exists(maybeBefore, (before) => before.complete && sameFiles(before.files, files))) {
    // A push starts the build, so the branch is moved only when no build of this site is done or on its way.
    const maybeBuild = Arr.findFirst(yield* github.builds(repository), ({ commit }) => commit === maybeHead.value);
    if (Option.isSome(maybeBuild) && maybeBuild.value.status !== FAILED_BUILD) return { status: "published", revision: maybeHead.value };
  }
  const made = yield* github.createTreeOf({ repository, files });
  if (made.status === "refused") {
    return refused(`GitHub refused the site's tree, most likely because it has no blob of a file the manifest names; stage it first: ${made.reason}`);
  }
  const tree = made.tree.sha;
  const written = yield* github.treeFiles({ repository, tree });
  if (!written.complete || !sameFiles(written.files, files)) {
    return yield* gitHubFailure("GitHub's tree isn't the site this published; nothing was moved");
  }
  const commit = yield* github.createCommit({ repository, message: input.message, tree, maybeParent: maybeHead });
  if (!(yield* github.moveBranch({ repository, branch: PUBLISHING_BRANCH, commit, maybeFrom: maybeHead }))) return refused(MOVED);
  return { status: "published", revision: commit };
}
