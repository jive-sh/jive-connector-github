import { Effect, Option, Result, Schema } from "effect";
import { Hex } from "effect/encoding";
import { GitHubFailure } from "../component/github/failure";
import { validGitPath } from "./gitmodules";

export const objectId = /^(?!0+$)(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const sha = Schema.String.check(Schema.isPattern(objectId));
const url = Schema.optionalKey(Schema.String.check(Schema.isPattern(/^https:\/\/api\.github\.com\/repos\//)));
const size = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const entry = { path: Schema.NonEmptyString, sha, url };
const TreeEntry = Schema.Union([
  Schema.Struct({ ...entry, type: Schema.Literal("tree"), mode: Schema.Literal("040000") }),
  Schema.Struct({ ...entry, type: Schema.Literal("commit"), mode: Schema.Literal("160000") }),
  Schema.Struct({
    ...entry, type: Schema.Literal("blob"), mode: Schema.Literals(["100644", "100755", "120000"]), size,
  }),
]);
type TreeEntry = typeof TreeEntry.Type;
export const Head = Schema.fromJsonString(Schema.Struct({
  ref: Schema.String, url, object: Schema.Struct({ type: Schema.Literal("commit"), sha, url }),
}));
export const Commit = Schema.fromJsonString(Schema.Struct({ sha, url, tree: Schema.Struct({ sha, url }) }));
export const Tree = Schema.fromJsonString(Schema.Struct({
  sha, url, truncated: Schema.Literal(false), tree: Schema.Array(TreeEntry),
}));
export const ModulesBlob = Schema.fromJsonString(Schema.Struct({
  sha, url, size, encoding: Schema.Literal("base64"), content: Schema.Uint8ArrayFromBase64,
  truncated: Schema.optionalKey(Schema.Literal(false)),
}));

const invalid = () => new GitHubFailure({ message: "GitHub returned an incomplete or inconsistent checkout object." });
const utf8 = new TextEncoder();

function* verifyObject(input: {
  readonly type: "tree" | "blob";
  readonly expected: string;
  readonly parts: ReadonlyArray<Uint8Array>;
}): Effect.fn.Return<void, GitHubFailure> {
  const size = input.parts.reduce((total, part) => total + part.byteLength, 0);
  const header = utf8.encode(input.type + " " + size + "\0");
  const object = new Uint8Array(header.length + size);
  object.set(header);
  let offset = header.length;
  for (const part of input.parts) {
    object.set(part, offset);
    offset += part.length;
  }
  const digest = yield* Effect.tryPromise({
    try: () => crypto.subtle.digest(input.expected.length === 40 ? "SHA-1" : "SHA-256", object),
    catch: invalid,
  });
  if (Hex.encode(new Uint8Array(digest)) !== input.expected) return yield* invalid();
}

/** Git stores immediate names and binary object IDs. Rebuild each directory to catch omitted entries even in a
 * listing marked complete. Directories sort as if their name ended in a slash. */
export function* verifyTree(input: typeof Tree.Type): Effect.fn.Return<void, GitHubFailure> {
  const directories = new Map<string, { sha: string; children: TreeEntry[] }>();
  directories.set("", { sha: input.sha, children: [] });
  const paths = new Set<string>();
  for (const file of input.tree) {
    if (file.sha.length !== input.sha.length || paths.has(file.path) ||
        file.path.includes("\0") || file.path.split("/").some(part => !part || part === "." || part === "..") ||
        (file.type === "commit" && !validGitPath(file.path))) return yield* invalid();
    paths.add(file.path);
    if (file.type === "tree") directories.set(file.path, { sha: file.sha, children: [] });
  }
  for (const file of input.tree) {
    const directory = directories.get(file.path.substring(0, file.path.lastIndexOf("/")));
    if (!directory) return yield* invalid();
    directory.children.push(file);
  }
  for (const directory of directories.values()) {
    const sorted = directory.children.map(file => {
      const name = file.path.slice(file.path.lastIndexOf("/") + 1);
      return { file, name, key: Hex.encode(file.type === "tree" ? name + "/" : name) };
    }).sort((left, right) => left.key < right.key ? -1 : left.key > right.key ? 1 : 0);
    const parts: Uint8Array[] = [];
    for (const { file, name } of sorted) {
      const id = Hex.decode(file.sha);
      if (Result.isFailure(id)) return yield* invalid();
      parts.push(utf8.encode(file.mode.replace(/^0/, "") + " " + name + "\0"), id.success);
    }
    yield* verifyObject({ type: "tree", expected: directory.sha, parts });
  }
}

export function* modulesText(input: {
  readonly entry: Extract<TreeEntry, { type: "blob" }>;
  readonly blob: typeof ModulesBlob.Type;
}): Effect.fn.Return<string, GitHubFailure> {
  const { entry, blob } = input;
  if (blob.sha !== entry.sha || blob.size !== entry.size || blob.size !== blob.content.length) return yield* invalid();
  yield* verifyObject({ type: "blob", expected: entry.sha, parts: [blob.content] });
  const maybeText = Option.liftThrowable(() => new TextDecoder("utf-8", { fatal: true }).decode(blob.content))();
  if (Option.isNone(maybeText)) return yield* invalid();
  return maybeText.value;
}
