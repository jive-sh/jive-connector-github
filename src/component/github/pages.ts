import { Option, type Effect, type Schema } from "effect";
import { decoded, succeeded, unexpected } from "./answers";
import { gitHubFailure, type GitHubFailure } from "./failure";
import { GitHubHttp, type GitHubAnswer, type GitHubToken } from "./http/interface";

/** GitHub's largest page of a listing. */
export const PER_PAGE = 100;
/** The most pages of one listing read before it fails as too long. */
export const MOST_PAGES = 50;

interface PageRequest<Item, S extends Schema.ConstraintDecoder<unknown> & { readonly Type: ReadonlyArray<Item> }> {
  readonly token: GitHubToken;
  readonly path: ReadonlyArray<string>;
  readonly query: Readonly<Record<string, string>>;
  readonly schema: S;
  readonly doing: string;
}

export function* restOfPages<Item, S extends Schema.ConstraintDecoder<unknown> & { readonly Type: ReadonlyArray<Item> }>(
  { token, path, query, schema, doing }: PageRequest<Item, S>,
  first: GitHubAnswer,
): Effect.fn.Return<ReadonlyArray<S["Type"][number]>, GitHubFailure, GitHubHttp> {
  const firstRead: S["Type"] = yield* decoded({ schema, answer: first, doing });
  const items: Array<S["Type"][number]> = [...firstRead];
  if (firstRead.length < PER_PAGE) return items;
  const http = yield* GitHubHttp;
  for (let page = 2; page <= MOST_PAGES; page += 1) {
    const answer = yield* http.read({ token, path, query: { ...query, per_page: String(PER_PAGE), page: String(page) } });
    if (!succeeded(answer)) return yield* unexpected({ answer, doing });
    const read: S["Type"] = yield* decoded({ schema, answer, doing });
    items.push(...read);
    if (read.length < PER_PAGE) return items;
  }
  return yield* gitHubFailure(`${doing}: there are more than ${PER_PAGE * MOST_PAGES}`);
}

/**
 * Every item of a listing, filtered by `query` where GitHub takes filters, `{}` for all. One longer than the limit fails rather than
 * answering part of it as if it were all.
 */
export function* pages<Item, S extends Schema.ConstraintDecoder<unknown> & { readonly Type: ReadonlyArray<Item> }>(
  input: PageRequest<Item, S>,
): Effect.fn.Return<ReadonlyArray<S["Type"][number]>, GitHubFailure, GitHubHttp> {
  const http = yield* GitHubHttp;
  const first = yield* http.read({ token: input.token, path: input.path, query: { ...input.query, per_page: String(PER_PAGE), page: "1" } });
  if (!succeeded(first)) return yield* unexpected({ answer: first, doing: input.doing });
  return yield* restOfPages(input, first);
}

/**
 * Like `pages`, returning `Option.none()` when the first page answers HTTP 404 (so a caller can distinguish a missing
 * endpoint owner from auth, rate-limit or later-page errors).
 */
export function* getPages<Item, S extends Schema.ConstraintDecoder<unknown> & { readonly Type: ReadonlyArray<Item> }>(
  input: PageRequest<Item, S>,
): Effect.fn.Return<Option.Option<ReadonlyArray<S["Type"][number]>>, GitHubFailure, GitHubHttp> {
  const http = yield* GitHubHttp;
  const first = yield* http.read({ token: input.token, path: input.path, query: { ...input.query, per_page: String(PER_PAGE), page: "1" } });
  if (first.status === 404) return Option.none();
  if (!succeeded(first)) return yield* unexpected({ answer: first, doing: input.doing });
  return Option.some(yield* restOfPages(input, first));
}
