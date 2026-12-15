import { Schema, type Effect } from "effect";
import { decoded } from "../component/github/answers";
import { GitHubFailure } from "../component/github/failure";
import { GitHubHttp, type GitHubToken } from "../component/github/http/interface";

export interface ConnectedAccount {
  readonly token: GitHubToken;
  readonly accountId: string;
  readonly current: Effect.Effect<boolean>;
}

export const GitHubId = Schema.Int.check(Schema.isGreaterThan(0));
const Account = Schema.fromJsonString(Schema.Struct({ id: GitHubId }));

export function* authenticatedAccount(token: GitHubToken): Effect.fn.Return<
  | { status: "connected"; accountId: string; scopes: ReadonlyArray<string> }
  | { status: "authorizationRequired" },
  GitHubFailure, GitHubHttp
> {
  if (!token.accessToken) return { status: "authorizationRequired" };
  const http = yield* GitHubHttp;
  const answer = yield* http.api({ token, method: "GET", path: ["user"] });
  if (answer.status === 401 || answer.status === 403) return { status: "authorizationRequired" };
  if (answer.status !== 200) return yield* new GitHubFailure({ message: "GitHub could not verify the connected account." });
  const account = yield* decoded({ schema: Account, answer, doing: "verifying the connected GitHub account" });
  return { status: "connected", accountId: String(account.id), scopes: answer.oauthScopes ?? [] };
}

export function* connectedAccount(input: ConnectedAccount): Effect.fn.Return<
  | { status: "connected"; scopes: ReadonlyArray<string> }
  | { status: "accountMismatch" } | { status: "authorizationRequired" },
  GitHubFailure, GitHubHttp
> {
  if (!input.token.accessToken || !(yield* input.current)) return { status: "authorizationRequired" };
  const account = yield* authenticatedAccount(input.token);
  if (account.status !== "connected") return account;
  if (account.accountId !== input.accountId) return { status: "accountMismatch" };
  return { status: "connected", scopes: account.scopes };
}
