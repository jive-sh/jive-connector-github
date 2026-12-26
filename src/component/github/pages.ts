import type { Effect, Schema } from "effect";
import { decoded, succeeded, unexpected } from "./answers";
import { gitHubFailure, type GitHubFailure } from "./failure";
import { GitHubHttp, type GitHubToken } from "./http/interface";

/** GitHub's largest page of a listing. */
export const PER_PAGE = 100;
/** The most pages of one listing read before it fails as too long. */
export const MOST_PAGES = 50;

/**
 * Every item of a listing, filtered by `query` where GitHub takes filters, `{}` for all. One longer than the limit fails rather than
 * answering part of it as if it were all.
 */
export function* pages<Item, S extends Schema.ConstraintDecoder<unknown> & { readonly Type: ReadonlyArray<Item> }>({
  token,
  path,
  query,
  schema,
  doing,
}: {
  readonly token: GitHubToken;
  readonly path: ReadonlyArray<string>;
  readonly query: Readonly<Record<string, string>>;
  readonly schema: S;
  readonly doing: string;
}): Effect.fn.Return<ReadonlyArray<S["Type"][number]>, GitHubFailure, GitHubHttp> {
  const http = yield* GitHubHttp;
  const items: Array<S["Type"][number]> = [];
  for (let page = 1; page <= MOST_PAGES; page += 1) {
    const answer = yield* http.read({ token, path, query: { ...query, per_page: String(PER_PAGE), page: String(page) } });
    if (!succeeded(answer)) return yield* unexpected({ answer, doing });
    const read: S["Type"] = yield* decoded({ schema, answer, doing });
    items.push(...read);
    if (read.length < PER_PAGE) return items;
  }
  return yield* gitHubFailure(`${doing}: there are more than ${PER_PAGE * MOST_PAGES}`);
}
