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

export function* connectedAccount(input: ConnectedAccount): Effect.fn.Return<
  | { status: "connected"; scopes: ReadonlyArray<string> }
  | { status: "accountMismatch" } | { status: "authorizationRequired" },
  GitHubFailure, GitHubHttp
> {
  if (!input.token.accessToken || !(yield* input.current)) return { status: "authorizationRequired" };
  const http = yield* GitHubHttp;
  const answer = yield* http.api({ token: input.token, method: "GET", path: ["user"] });
  if (answer.status === 401 || answer.status === 403) return { status: "authorizationRequired" };
  if (answer.status !== 200) return yield* new GitHubFailure({ message: "GitHub could not verify the connected account." });
  const account = yield* decoded({ schema: Account, answer, doing: "verifying the connected GitHub account" });
  if (String(account.id) !== input.accountId) return { status: "accountMismatch" };
  return { status: "connected", scopes: answer.oauthScopes ?? [] };
}
