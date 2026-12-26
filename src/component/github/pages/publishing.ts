import { Array as Arr, Effect, Equal, Option, Stream, pipe } from "effect";
import type { HttpClient } from "effect/http";
import { ArchiveRefused, siteFiles, type SiteFile } from "./archive";
import { gitHubFailure, type GitHubFailure } from "../failure";
import { repositoryName, type GitHub, type NewTreeFile, type PagesSite, type Repository } from "./client";

/** The branch a site is published to, at its root, which GitHub Pages serves ("Deploy from a branch", gh-pages, /). */
export const PUBLISHING_BRANCH = "gh-pages";
export const PUBLISHING_PATH = "/";

export type PublishOutcome =
  { readonly status: "published"; readonly revision: string } | { readonly status: "missing" } | { readonly status: "refused"; readonly reason: string };

const refused = (reason: string): PublishOutcome => ({ status: "refused", reason });

/** Text files are given to GitHub inside a tree request, up to this many bytes each time, rather than one by one. */
const TEXT_BATCH_BYTES = 2 * 1024 * 1024;

/** GitHub builds these states are still on their way to the site. A push starts the build. */
const FAILED_BUILD = "errored";

const strictText = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** The file's text when it is UTF-8 that a JSON string carries exactly, else none. */
function textOf({ bytes }: SiteFile): Option.Option<string> {
  return pipe(
    Option.liftThrowable((value: Uint8Array) => strictText.decode(value))(bytes),
    Option.filter((text) => !text.includes("\u0000")),
  );
}

function base64Of(bytes: Uint8Array): string {
  let binary = "";
  for (let index = 0; index < bytes.length; index += 0x8000) binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  return btoa(binary);
}

/** The SHA-1 git names a file's contents by: of `blob <size>\0` followed by them. */
export async function blobSha(bytes: Uint8Array): Promise<string> {
  const header = new TextEncoder().encode(`blob ${bytes.byteLength}\0`);
  const object = new Uint8Array(header.byteLength + bytes.byteLength);
  object.set(header, 0);
  object.set(bytes, header.byteLength);
  return [...new Uint8Array(await crypto.subtle.digest("SHA-1", object))].map((byte) => byte.toString(16).padStart(2, "0")).join("");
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
 * Gives GitHub the files it doesn't have and answers every file's blob. Text goes inside tree requests, many files
 * each, whose trees nothing keeps; a file that isn't text goes as a blob of its own.
 */
function* uploadSite(input: {
  readonly github: GitHub;
  readonly repository: Repository;
  readonly files: AsyncIterable<SiteFile>;
  readonly known: ReadonlySet<string>;
}): Effect.fn.Return<
  {
    readonly files: ReadonlyArray<{ readonly path: string; readonly sha: string }>;
    readonly maybeDomain: Option.Option<string>;
    readonly paths: ReadonlySet<string>;
  },
  GitHubFailure | ArchiveRefused
> {
  const { github, repository, files } = input;
  const site: Array<{ path: string; sha: string }> = [];
  const given = new Set(input.known);
  let maybeDomain = Option.none<string>();
  let batch: Array<NewTreeFile> = [];
  let batchBytes = 0;
  function* add(file: SiteFile): Effect.fn.Return<void, GitHubFailure> {
    const sha = yield* Effect.promise(() => blobSha(file.bytes));
    site.push({ path: file.path, sha });
    if (file.path === "CNAME") maybeDomain = Option.map(textOf(file), (text) => text.trim());
    if (given.has(sha)) return;
    given.add(sha);
    const maybeText = textOf(file);
    if (Option.isNone(maybeText)) {
      const created = yield* github.createBlob({ repository, base64: base64Of(file.bytes) });
      if (created !== sha) return yield* gitHubFailure(`GitHub stored ${file.path} as ${created}, not as the bytes it was given (${sha})`);
      return;
    }
    batch.push({ path: file.path, content: maybeText.value });
    batchBytes += file.bytes.byteLength;
    if (batchBytes >= TEXT_BATCH_BYTES) {
      yield* github.createTree({ repository, files: batch });
      batch = [];
      batchBytes = 0;
    }
  }
  // One file at a time: the next is read from the archive only once GitHub has this one.
  yield* pipe(
    Stream.fromAsyncIterable(files, (error) => (error instanceof ArchiveRefused ? error : new ArchiveRefused("the archive can't be read"))),
    Stream.runForEach((file) => Effect.gen(() => add(file))),
  );
  if (batch.length > 0) yield* github.createTree({ repository, files: batch });
  return { files: site, maybeDomain, paths: new Set(site.map(({ path }) => path)) };
}

/** Why the archive isn't a site this repository's Pages serves as it is set up, or none. */
function siteProblem(input: {
  readonly paths: ReadonlySet<string>;
  readonly maybeDomain: Option.Option<string>;
  readonly site: PagesSite;
}): Option.Option<string> {
  const { paths, site, maybeDomain } = input;
  if (!paths.has("index.html")) return Option.some("the archive has no index.html at its root");
  if (!paths.has(".nojekyll"))
    return Option.some("the archive has no .nojekyll at its root, so GitHub Pages would leave out every file and folder starting with _");
  // The CNAME file of the publishing branch is the site's domain, and changing the domain takes "administer", not "publish".
  const maybeNamed = Option.map(maybeDomain, (domain) => domain.toLowerCase());
  const maybeServed = Option.map(site.maybeDomain, (domain) => domain.toLowerCase());
  if (Equal.equals(maybeNamed, maybeServed) && paths.has("CNAME") === Option.isSome(maybeServed)) return Option.none();
  return Option.some(
    `the archive's CNAME names ${Option.getOrElse(maybeDomain, () => "no domain")} but the site is served at ${Option.getOrElse(site.maybeDomain, () => "no domain of its own")}; publishing doesn't change a site's domain`,
  );
}

function sameFiles(
  left: ReadonlyArray<{ readonly path: string; readonly sha: string }>,
  right: ReadonlyArray<{ readonly path: string; readonly sha: string }>,
): boolean {
  if (left.length !== right.length) return false;
  const byPath = new Map(left.map(({ path, sha }) => [path, sha]));
  return right.every(({ path, sha }) => Option.contains(Option.fromUndefinedOr(byPath.get(path)), sha));
}

/**
 * Publishes the site the archive holds: makes the branch hold exactly its files, in one commit on top of what the
 * branch held when this started, and moves the branch only from there. Everything that could refuse the site is read
 * before anything is written except blobs no branch names.
 */
export function* publishSite(input: {
  readonly github: GitHub;
  readonly client: HttpClient.HttpClient;
  readonly repository: Repository;
  readonly archiveUrl: string;
  readonly message: string;
}): Effect.fn.Return<PublishOutcome, GitHubFailure> {
  const { github, client, repository } = input;
  const maybeSite = yield* github.site(repository);
  if (Option.isNone(maybeSite)) return { status: "missing" };
  const site = maybeSite.value;
  const maybeSourceProblem = sourceProblem(site);
  if (Option.isSome(maybeSourceProblem)) {
    return refused(
      `${repositoryName(repository)}'s GitHub Pages would not serve what this publishes: ${maybeSourceProblem.value}, not the branch ${PUBLISHING_BRANCH} at ${PUBLISHING_PATH}. Set it to "Deploy from a branch", ${PUBLISHING_BRANCH}, ${PUBLISHING_PATH} at https://github.com/${repositoryName(repository)}/settings/pages`,
    );
  }
  const maybeHead = yield* github.branchHead({ repository, branch: PUBLISHING_BRANCH });
  const before = Option.isNone(maybeHead)
    ? { files: [], complete: true }
    : yield* github.treeFiles({ repository, tree: yield* github.commitTree({ repository, commit: maybeHead.value }) });

  const response = yield* pipe(
    client.get(input.archiveUrl),
    Effect.mapError((error) => gitHubFailure(`the archive can't be downloaded: ${error.reason._tag}`)),
  );
  if (response.status !== 200) return yield* gitHubFailure(`the archive's address answers ${response.status}`);
  const uploaded = yield* pipe(
    Effect.gen(() =>
      uploadSite({ github, repository, files: siteFiles(Stream.toReadableStream(response.stream)), known: new Set(before.files.map(({ sha }) => sha)) }),
    ),
    Effect.map((site) => ({ status: "read" as const, site })),
    Effect.catchTag("ArchiveRefused", (error) => Effect.succeed({ status: "refused" as const, reason: error.message })),
  );
  if (uploaded.status === "refused") return refused(`the archive isn't a site to publish: ${uploaded.reason}`);
  const { files, maybeDomain, paths } = uploaded.site;
  const maybeProblem = siteProblem({ paths, maybeDomain, site });
  if (Option.isSome(maybeProblem)) return refused(maybeProblem.value);

  if (Option.isSome(maybeHead) && before.complete && sameFiles(before.files, files)) {
    // A push starts the build, so the branch is moved only when no build of this site is done or on its way.
    const maybeBuild = Arr.findFirst(yield* github.builds(repository), ({ commit }) => commit === maybeHead.value);
    if (Option.isSome(maybeBuild) && maybeBuild.value.status !== FAILED_BUILD) return { status: "published", revision: maybeHead.value };
  }
  const tree = yield* github.createTree({ repository, files });
  const written = yield* github.treeFiles({ repository, tree });
  if (!written.complete || !sameFiles(written.files, files)) {
    return yield* gitHubFailure("GitHub's tree isn't the site this published; nothing was moved");
  }
  const commit = yield* github.createCommit({ repository, message: input.message, tree, maybeParent: maybeHead });
  if (!(yield* github.moveBranch({ repository, branch: PUBLISHING_BRANCH, commit, maybeFrom: maybeHead }))) {
    return refused(
      `${PUBLISHING_BRANCH} moved while this deploy ran, most likely another deploy publishing first; nothing was overwritten, and deploying again publishes on top of it`,
    );
  }
  return { status: "published", revision: commit };
}
