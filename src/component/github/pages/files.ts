import { Array as Arr, Option, Schema, pipe } from "effect";
import { siteFileLimits } from "jive-resource-provider-static-site-host";
import { hasControlCharacter, isBase64, isObjectId } from "../names";

/** A site's file, named by its path from the site's root and the git blob SHA-1 of its bytes. */
export interface SiteFile {
  readonly path: string;
  readonly sha: string;
}

/** A file's contents, given to stage before a publish names its blob. */
export interface StagedContent {
  readonly path: string;
  readonly bytes: Uint8Array<ArrayBuffer>;
}

/**
 * Why `path` can't be a file's path in a site, or none when it can. It is the exact path, never tidied: GitHub's tree
 * must not get a path git reads specially, nor one whose place in the branch would run something (`.github/workflows`).
 */
export function pathProblem(path: string): Option.Option<string> {
  const quoted = `"${path.slice(0, 100)}"`;
  if (path === "" || path.length > siteFileLimits.longestPath) return Option.some(`${quoted} isn't a file's path`);
  if (path.startsWith("/") || path.includes("\\") || hasControlCharacter(path)) return Option.some(`${quoted} isn't a relative path`);
  const segments = path.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) return Option.some(`${quoted} isn't a path inside the site`);
  if (segments.some((segment) => segment.toLowerCase() === ".git" || /^git~\d+$/i.test(segment))) return Option.some(`${quoted} is git's own`);
  if (Option.exists(Arr.head(segments), (first) => first.toLowerCase() === ".github"))
    return Option.some(`${quoted} is under .github, which GitHub reads as the repository's own settings and workflows`);
  return Option.none();
}

/** Why these paths can't all be files of one site, or none: each a valid path, none twice, none also a folder of another. */
function pathsProblem(paths: ReadonlyArray<string>): Option.Option<string> {
  const seen = new Set<string>();
  for (const path of paths) {
    const maybeProblem = pathProblem(path);
    if (Option.isSome(maybeProblem)) return maybeProblem;
    if (seen.has(path)) return Option.some(`"${path.slice(0, 100)}" is in the site twice`);
    seen.add(path);
  }
  for (const path of paths) {
    const segments = path.split("/");
    for (let end = 1; end < segments.length; end += 1) {
      const folder = segments.slice(0, end).join("/");
      if (seen.has(folder)) return Option.some(`"${folder.slice(0, 100)}" is both a file and the folder of "${path.slice(0, 100)}"`);
    }
  }
  return Option.none();
}

/** Why a manifest isn't a site to publish, or none: every path valid and once, every blob a whole SHA-1, within the limits. */
export function manifestProblem(files: ReadonlyArray<SiteFile>): Option.Option<string> {
  if (files.length > siteFileLimits.mostFiles)
    return Option.some(`the site has ${files.length} files, more than the ${siteFileLimits.mostFiles} a site may have`);
  const maybeBadSha = Arr.findFirst(files, ({ sha }) => !isObjectId(sha));
  if (Option.isSome(maybeBadSha))
    return Option.some(`"${maybeBadSha.value.path.slice(0, 100)}" names "${maybeBadSha.value.sha.slice(0, 100)}", not a blob's whole SHA-1 in lowercase hex`);
  return pathsProblem(files.map(({ path }) => path));
}

const decodeBase64 = Schema.decodeUnknownOption(Schema.Uint8ArrayFromBase64);

/**
 * The contents one staging call gives, decoded, or why it can't stage them: within `siteFileLimits`, every path valid
 * and once, every file's contents canonical base64.
 */
export function stagedContents(
  files: ReadonlyArray<{ readonly path: string; readonly contentBase64: string }>,
): { readonly status: "read"; readonly contents: ReadonlyArray<StagedContent> } | { readonly status: "refused"; readonly reason: string } {
  const { mostStagedBytes, mostStagedFiles } = siteFileLimits;
  if (files.length > mostStagedFiles) return { status: "refused", reason: `${files.length} files were staged at once, more than ${mostStagedFiles}` };
  const maybePathsProblem = pathsProblem(files.map(({ path }) => path));
  if (Option.isSome(maybePathsProblem)) return { status: "refused", reason: maybePathsProblem.value };
  const contents: Array<StagedContent> = [];
  let bytes = 0;
  for (const { path, contentBase64 } of files) {
    // Checked before decoding, so a call can't make this hold more than the limit: base64 is 4 characters for 3 bytes.
    if (contentBase64.length > Math.ceil((mostStagedBytes - bytes) / 3) * 4)
      return { status: "refused", reason: `the files staged at once are more than ${mostStagedBytes} bytes; stage fewer at a time` };
    const maybeBytes = isBase64(contentBase64) ? Option.map(decodeBase64(contentBase64), (decoded) => new Uint8Array(decoded)) : Option.none();
    if (Option.isNone(maybeBytes)) return { status: "refused", reason: `"${path.slice(0, 100)}"'s contents aren't base64` };
    bytes += maybeBytes.value.byteLength;
    if (bytes > mostStagedBytes) return { status: "refused", reason: `the files staged at once are more than ${mostStagedBytes} bytes; stage fewer at a time` };
    contents.push({ path, bytes: maybeBytes.value });
  }
  return { status: "read", contents };
}

const strictText = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** The file's text when it is UTF-8 that a JSON string carries exactly, else none. */
export function textOf(bytes: Uint8Array): Option.Option<string> {
  return pipe(
    Option.liftThrowable((value: Uint8Array) => strictText.decode(value))(bytes),
    Option.filter((text) => !text.includes("\u0000")),
  );
}

export function base64Of(bytes: Uint8Array): string {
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

/** Whether two lists of files are the same site: the same paths, each with the same blob. */
export function sameFiles(left: ReadonlyArray<SiteFile>, right: ReadonlyArray<SiteFile>): boolean {
  if (left.length !== right.length) return false;
  const byPath = new Map(left.map(({ path, sha }) => [path, sha]));
  return right.every(({ path, sha }) => Option.contains(Option.fromUndefinedOr(byPath.get(path)), sha));
}
