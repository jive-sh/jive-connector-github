import { Data, Effect, Option } from "effect";
import { signInExpired, type SignInExpired } from "jive-abstract-connector";

/**
 * GitHub couldn't be reached, or refused. The message is what a caller reads: it never carries a credential.
 * `maybeCode` is one of the connector's declared refusals, or none when none of them says why.
 * `signInExpired` is GitHub's own word that it no longer accepts the sign-in: HTTP 401 to a call with the token
 * (https://docs.github.com/en/rest/using-the-rest-api/troubleshooting-the-rest-api), or `bad_refresh_token` to a renewal
 * (https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/refreshing-user-access-tokens).
 * A missing permission is 403 or 404, and a rate limit 403 or 429, so neither is one.
 */
export class GitHubFailure extends Data.TaggedError("SystemFailure")<{
  readonly message: string;
  readonly maybeCode: Option.Option<string>;
  readonly signInExpired: boolean;
}> {}

/** A failure for which no declared refusal exists, and which says nothing of the sign-in. */
export const gitHubFailure = (message: string): GitHubFailure => new GitHubFailure({ message, maybeCode: Option.none(), signInExpired: false });

/** The connection's configured reach does not include `owner`. */
export const outsideReach = (owner: string): GitHubFailure => gitHubFailure(`the connection doesn't reach "${owner}"`);

export const SIGN_IN_REFUSED_STATUS = 401;

/** GitHub no longer accepts the token `named` was sent with. */
export const refusedToken = (named: string): GitHubFailure =>
  new GitHubFailure({ message: `GitHub no longer accepts the sign-in (${named})`, maybeCode: Option.none(), signInExpired: true });

/** A connection's call, its failure telling the component when the account must sign in again. */
export const ofConnection = <A>(call: Effect.Effect<A, GitHubFailure>): Effect.Effect<A, GitHubFailure | SignInExpired> =>
  Effect.mapError(call, (failure) => (failure.signInExpired ? signInExpired : failure));
