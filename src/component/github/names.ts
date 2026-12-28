import { Array as Arr, Option, pipe } from "effect";

/** GitHub's own rules for what it names, checked before a name reaches an address. */

const ORGANIZATION = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const REPOSITORY = /^[A-Za-z0-9._-]{1,100}$/;
const FULL_COMMIT = /^[0-9a-f]{40}$/;
/** Git lets any prefix of a commit's hash name it, so a short one could name a commit only a fork has. */
const SHORT_COMMIT = /^[0-9a-fA-F]{4,39}$/;
const REF_CHARACTERS = /^[A-Za-z0-9._/+-]{1,200}$/;
const NUMERIC_ID = /^[1-9][0-9]{0,15}$/;
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

export interface RepositoryName {
  readonly owner: string;
  readonly name: string;
}

export const isOrganizationName = (name: string): boolean => ORGANIZATION.test(name);

export const isRepositoryName = (name: string): boolean => REPOSITORY.test(name) && name !== "." && name !== "..";

/** GitHub's own lasting number for a repository or an account, which a grant pins. */
export const isNumericId = (id: string): boolean => NUMERIC_ID.test(id);

/** A git object's whole SHA-1 (a commit, a tree or a blob), as GitHub writes it: 40 lowercase hex digits. */
export const isObjectId = (sha: string): boolean => FULL_COMMIT.test(sha);

/** RFC 4648 base64 with its padding and nothing else: no line breaks, spaces or URL-safe letters. */
export const isBase64 = (text: string): boolean => BASE64.test(text);

/** Whether the text has one of ASCII's control characters: U+0000 to U+001F, or U+007F. */
export const hasControlCharacter = (text: string): boolean => [...text].some((character) => character < " " || character === "\x7f");

export const parseRepositoryId = (id: string): Option.Option<RepositoryName> => {
  const parts = id.split("/");
  return pipe(
    Option.all({ owner: Arr.get(parts, 0), name: Arr.get(parts, 1) }),
    Option.filter(({ owner, name }) => parts.length === 2 && isOrganizationName(owner) && isRepositoryName(name)),
  );
};

/** The id grants and calls name a repository by. GitHub ignores the case of both parts. */
export const repositoryId = ({ owner, name }: RepositoryName): string => `${owner}/${name}`.toLowerCase();

/**
 * A branch, a tag or a whole commit hash of the repository. Not a pull request's ref, whose code anyone may have
 * written, and not a path: GitHub answers `tarball/..%2F..%2Fother%2Ftarball%2Fmain` with another repository's address.
 */
export const isArchiveRef = (ref: string): boolean =>
  REF_CHARACTERS.test(ref) &&
  ref.split("/").every((part) => part !== "" && !part.startsWith(".") && !part.endsWith(".lock")) &&
  !ref.includes("..") &&
  !/^(refs\/)?pull\//.test(ref) &&
  (FULL_COMMIT.test(ref) || !SHORT_COMMIT.test(ref));
