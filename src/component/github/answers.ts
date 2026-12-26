import { Option, Schema, pipe, type Effect } from "effect";
import { gitHubFailure, type GitHubFailure } from "./failure";
import type { GitHubAnswer } from "./http/interface";

export const ErrorBody = Schema.fromJsonString(Schema.Struct({ message: Schema.String }));
const LONGEST_REASON = 300;

/** Why GitHub refused, in its own words when it gave any. */
export const reasonOf = (answer: GitHubAnswer): string =>
  pipe(
    Schema.decodeUnknownOption(ErrorBody)(answer.text),
    Option.match({
      onNone: () => `GitHub answered ${answer.status}`,
      onSome: ({ message }) => message.slice(0, LONGEST_REASON),
    }),
  );

export const succeeded = (answer: GitHubAnswer): boolean => answer.status >= 200 && answer.status < 300;

/** Gone, never there, hidden from this account, or renamed: GitHub redirects an old name, which no grant names. */
export const isMissing = (answer: GitHubAnswer): boolean => answer.status === 404 || (answer.status >= 300 && answer.status < 400);

export const unexpected = ({ answer, doing }: { readonly answer: GitHubAnswer; readonly doing: string }): GitHubFailure =>
  gitHubFailure(`${doing}: ${reasonOf(answer)} (HTTP ${answer.status})`);

/** Reads a body GitHub sent, or says it isn't the shape GitHub documents. */
export function* decoded<S extends Schema.ConstraintDecoder<unknown>>({
  schema,
  answer,
  doing,
}: {
  readonly schema: S;
  readonly answer: GitHubAnswer;
  readonly doing: string;
}): Effect.fn.Return<S["Type"], GitHubFailure> {
  const maybeBody = Schema.decodeUnknownOption(schema)(answer.text);
  if (Option.isNone(maybeBody)) return yield* gitHubFailure(`${doing}: GitHub's answer isn't in the shape its API documents`);
  return maybeBody.value;
}
