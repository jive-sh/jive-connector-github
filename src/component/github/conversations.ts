import type { Infer } from "convex/values";
import { Array as Arr, Option, Schema, pipe, type Effect } from "effect";
import type { gitHost } from "jive-resource-provider-git-host";
import { decoded, isMissing, succeeded, unexpected } from "./answers";
import { gitHubFailure, type GitHubFailure } from "./failure";
import { GitHubHttp, isGitHubAppToken, type GitHubToken } from "./http/interface";
import { isNumericId, isOrganizationName } from "./names";
import { getPages, PER_PAGE } from "./pages";
import { isKey, markedIn, withKey } from "./replyKey";
import { boundRepository, type BoundRepository, type NamedRepository } from "./repositories";

/**
 * A pull request's conversation on GitHub: its issue comments, which GitHub's issue-comment endpoints serve for a pull
 * request as for an issue (https://docs.github.com/en/rest/issues/comments). Every call is addressed by the bound
 * repository's lasting number (`/repositories/{id}/…`, as `archiveLink` is), never by a name an argument or a comment's
 * text holds, so it reaches only that repository. A comment id of another repository is one GitHub doesn't find there.
 */

/** The most comments a conversation is read with; one with more is refused rather than answered in part. */
export const MOST_COMMENTS = 4000;
/** GitHub caps issue and pull request comment bodies at 65,536 characters. */
const LONGEST_COMMENT = 65_536;

type Operations = typeof gitHost.resourceTypes.repository.operations;
type ConversationAnswer = Infer<Operations["pullRequestConversation"]["returns"]>;
type ReplyAnswer = Infer<Operations["replyToPullRequest"]["returns"]>;
type EditAnswer = Infer<Operations["editPullRequestComment"]["returns"]>;
type ReactAnswer = Infer<Operations["reactToPullRequestComment"]["returns"]>;
type PermissionAnswer = Infer<Operations["accountPermission"]["returns"]>;
type Reaction = Infer<Operations["reactToPullRequestComment"]["args"]["reaction"]>;
type ConversationComment = Extract<ConversationAnswer, { readonly status: "found" }>["comments"][number];

const GitHubId = Schema.Int.check(Schema.isGreaterThan(0));

/** The eight reactions GitHub has, by the words its API uses (https://docs.github.com/en/rest/reactions/reactions#about-reactions). */
export const GitHubReactionContent = Schema.Literals(["+1", "-1", "laugh", "confused", "heart", "hooray", "rocket", "eyes"]);

/** An issue comment, as far as the connector reads it. `body` is sent unless a media type asks for another form; `user` is null for a deleted account. */
export const GitHubIssueComment = Schema.Struct({
  id: GitHubId,
  body: Schema.OptionFromOptionalKey(Schema.String),
  user: Schema.OptionFromNullOr(Schema.Struct({ login: Schema.String, type: Schema.String })),
  created_at: Schema.String,
  updated_at: Schema.String,
  html_url: Schema.String,
  issue_url: Schema.String,
  reactions: Schema.OptionFromOptionalKey(Schema.Struct({ total_count: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)) })),
});
export type GitHubIssueComment = typeof GitHubIssueComment.Type;
const OneComment = Schema.fromJsonString(GitHubIssueComment);
const ManyComments = Schema.fromJsonString(Schema.Array(GitHubIssueComment));

export const GitHubReaction = Schema.Struct({
  id: GitHubId,
  content: GitHubReactionContent,
  user: Schema.OptionFromNullOr(Schema.Struct({ login: Schema.String, type: Schema.String })),
  created_at: Schema.String,
});
export type GitHubReaction = typeof GitHubReaction.Type;
const ManyReactions = Schema.fromJsonString(Schema.Array(GitHubReaction));

/** A pull request, as far as a conversation reads it: `comments` counts its conversation comments. */
const GitHubPullRequest = Schema.fromJsonString(
  Schema.Struct({
    number: GitHubId,
    state: Schema.Literals(["open", "closed"]),
    title: Schema.String,
    body: Schema.OptionFromNullOr(Schema.String),
    merged_at: Schema.OptionFromNullOr(Schema.String),
    html_url: Schema.String,
    comments: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    base: Schema.Struct({ repo: Schema.Struct({ id: GitHubId }) }),
  }),
);
type GitHubPullRequest = typeof GitHubPullRequest.Type;

const Viewer = Schema.fromJsonString(Schema.Struct({ data: Schema.Struct({ viewer: Schema.Struct({ login: Schema.String }) }) }));

/**
 * GitHub's legacy base role of an account on a repository: `maintain` is answered `write`, `triage` `read`, and a custom
 * role its base role (https://docs.github.com/en/rest/collaborators/collaborators#get-repository-permissions-for-a-user).
 */
const CollaboratorPermission = Schema.fromJsonString(Schema.Struct({ permission: Schema.Literals(["admin", "write", "read", "none"]) }));

/** The contract's word for each of GitHub's legacy base roles; see {@link accountPermission}. */
const ROLES: Readonly<Record<"admin" | "write" | "read" | "none", "administer" | "write" | "read" | "none">> = {
  admin: "administer",
  write: "write",
  read: "read",
  none: "none",
};

/** Nullable fields as a caller reads them: null for none. */
const encodeComment = Schema.encodeSync(Schema.Struct({ author: Schema.OptionFromNullOr(Schema.String), key: Schema.OptionFromNullOr(Schema.String) }));
const encodeReaction = Schema.encodeSync(Schema.Struct({ by: Schema.OptionFromNullOr(Schema.String) }));
const encodeBody = Schema.encodeSync(Schema.OptionFromNullOr(Schema.String));

const ISSUE_NUMBER = /\/issues\/([1-9][0-9]{0,9})$/;

/** The address of a call on the bound repository: by its lasting number, whatever its name is now. */
export const addressOf = (repository: BoundRepository, ...rest: ReadonlyArray<string>): ReadonlyArray<string> => [
  "repositories",
  repository.immutableId,
  ...rest,
];

/** The number of the issue or pull request a comment is on, as its `issue_url` names it. */
export const issueNumberOf = (comment: GitHubIssueComment): Option.Option<number> =>
  pipe(
    Option.fromNullOr(ISSUE_NUMBER.exec(comment.issue_url)),
    Option.flatMap((match) => Arr.get(match, 1)),
    Option.map(Number),
  );

/**
 * The account the connection acts as: a person for an OAuth sign-in, or a GitHub App's bot for an installation token.
 * `login` is as REST writes it, so a bot's ends in `[bot]`.
 */
export interface Account {
  readonly login: string;
  readonly isBot: boolean;
}

const BOT_SUFFIX = "[bot]";
const withoutBotSuffix = (login: string): string => (login.toLowerCase().endsWith(BOT_SUFFIX) ? login.slice(0, -BOT_SUFFIX.length) : login).toLowerCase();

/**
 * Whether the connection's own account wrote it. GitHub writes a bot as `name[bot]` in REST and as `name` in some GraphQL
 * answers, so logins are compared without that suffix. What keeps a person from passing for the App is the account's type:
 * an App's connection owns only what a `Bot` wrote, and a person's connection only what no bot wrote. A person called
 * `clanker-jive` is never the `clanker-jive[bot]` App, as no person's account has the type `Bot`.
 */
export const isByAccount = (written: { readonly user: Option.Option<{ readonly login: string; readonly type: string }> }, account: Account): boolean =>
  Option.exists(written.user, (user) => (user.type === "Bot") === account.isBot && withoutBotSuffix(user.login) === withoutBotSuffix(account.login));

/** The key a comment was posted under: read only from one the connection's account wrote. In anyone else's, a marker is text. */
export const keyOf = (comment: GitHubIssueComment, account: Account): Option.Option<string> =>
  isByAccount(comment, account) ? markedIn(Option.getOrElse(comment.body, () => "")).maybeKey : Option.none();

/**
 * The account the connection acts as. GraphQL's `viewer` answers a person for an OAuth sign-in and the App's bot for an
 * installation token (https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/authenticating-as-a-github-app-installation),
 * whose login it may write without `[bot]`; it is answered as REST writes it, as the reactions a caller compares it with are.
 */
export function* accountOf(token: GitHubToken): Effect.fn.Return<Account, GitHubFailure, GitHubHttp> {
  const doing = "reading which account the connection acts as";
  const http = yield* GitHubHttp;
  const answer = yield* http.write({ token, method: "POST", path: ["graphql"], body: { query: "query { viewer { login } }" } });
  if (!succeeded(answer)) return yield* unexpected({ answer, doing });
  const { login } = (yield* decoded({ schema: Viewer, answer, doing })).data.viewer;
  const isBot = isGitHubAppToken(token);
  return { login: isBot && !login.toLowerCase().endsWith(BOT_SUFFIX) ? `${login}${BOT_SUFFIX}` : login, isBot };
}

/**
 * The pull request of this number in the bound repository, or none: a plain issue's number is none, since GitHub's pulls
 * endpoint doesn't find it, and so is a pull request GitHub answers as another repository's.
 */
export function* pullRequestOf(
  token: GitHubToken,
  repository: BoundRepository,
  number: number,
): Effect.fn.Return<Option.Option<GitHubPullRequest>, GitHubFailure, GitHubHttp> {
  const doing = "reading the pull request";
  const http = yield* GitHubHttp;
  const answer = yield* http.read({ token, path: addressOf(repository, "pulls", String(number)), query: {} });
  if (isMissing(answer)) return Option.none();
  if (!succeeded(answer)) return yield* unexpected({ answer, doing });
  const pullRequest = yield* decoded({ schema: GitHubPullRequest, answer, doing });
  return pullRequest.number === number && String(pullRequest.base.repo.id) === repository.immutableId ? Option.some(pullRequest) : Option.none();
}

/**
 * Every conversation comment of the pull request, oldest first, or none once it is gone. One with more than
 * {@link MOST_COMMENTS} is refused. GitHub lists them by ascending id a page at a time; a comment deleted between two pages
 * would move another from the next page to the one already read, so a listing of more than one page counts as read only
 * when the pull request's count is the same before and after it and equals what was read.
 */
function* commentsOf(
  token: GitHubToken,
  repository: BoundRepository,
  pullRequest: GitHubPullRequest,
): Effect.fn.Return<Option.Option<ReadonlyArray<GitHubIssueComment>>, GitHubFailure, GitHubHttp> {
  const doing = `reading the comments of the pull request #${pullRequest.number}`;
  const tooMany = gitHubFailure(`${doing}: it has more than ${MOST_COMMENTS}, and a conversation is never answered in part`);
  const changed = gitHubFailure(`${doing}: they changed while they were read, so read them again`);
  if (pullRequest.comments > MOST_COMMENTS) return yield* tooMany;
  const http = yield* GitHubHttp;
  const listed: Array<GitHubIssueComment> = [];
  const ids = new Set<number>();
  let pagesRead = 0;
  for (let page = 1; page <= MOST_COMMENTS / PER_PAGE + 1; page += 1) {
    const answer = yield* http.read({
      token,
      path: addressOf(repository, "issues", String(pullRequest.number), "comments"),
      query: { per_page: String(PER_PAGE), page: String(page) },
    });
    if (isMissing(answer)) return Option.none();
    if (!succeeded(answer)) return yield* unexpected({ answer, doing });
    const batch = yield* decoded({ schema: ManyComments, answer, doing });
    pagesRead += 1;
    for (const comment of batch) {
      if (ids.has(comment.id)) return yield* changed;
      ids.add(comment.id);
      listed.push(comment);
    }
    if (listed.length > MOST_COMMENTS) return yield* tooMany;
    if (batch.length < PER_PAGE) break;
  }
  if (pagesRead > 1) {
    const maybeAfter = yield* pullRequestOf(token, repository, pullRequest.number);
    if (Option.isNone(maybeAfter)) return Option.none();
    if (maybeAfter.value.comments !== pullRequest.comments || listed.length !== pullRequest.comments) return yield* changed;
  }
  return Option.some(listed);
}

/** Every reaction on a comment, all pages, only those of `maybeContent` where it is given; none once the comment is gone. */
export function* reactionsOf({
  token,
  repository,
  comment,
  maybeContent,
}: {
  readonly token: GitHubToken;
  readonly repository: BoundRepository;
  readonly comment: number;
  readonly maybeContent: Option.Option<Reaction>;
}): Effect.fn.Return<Option.Option<ReadonlyArray<GitHubReaction>>, GitHubFailure, GitHubHttp> {
  return yield* getPages({
    token,
    path: addressOf(repository, "issues", "comments", String(comment), "reactions"),
    query: Option.match(maybeContent, { onNone: () => ({}), onSome: (content) => ({ content }) }),
    schema: ManyReactions,
    doing: "reading a comment's reactions",
  });
}

/** The comment of this id in the bound repository, with the pull request it is on; none for one on a plain issue, or gone. */
function* pullRequestCommentOf(
  token: GitHubToken,
  repository: BoundRepository,
  comment: string,
): Effect.fn.Return<Option.Option<GitHubIssueComment>, GitHubFailure, GitHubHttp> {
  if (!isNumericId(comment)) return Option.none();
  const doing = "reading the comment";
  const http = yield* GitHubHttp;
  const answer = yield* http.read({ token, path: addressOf(repository, "issues", "comments", comment), query: {} });
  if (isMissing(answer)) return Option.none();
  if (!succeeded(answer)) return yield* unexpected({ answer, doing });
  const found = yield* decoded({ schema: OneComment, answer, doing });
  if (String(found.id) !== comment) return Option.none();
  const maybeNumber = issueNumberOf(found);
  if (Option.isNone(maybeNumber)) return Option.none();
  // GitHub's comment address reaches a plain issue's comments too; only a pull request's are the conversation's.
  const maybePullRequest = yield* pullRequestOf(token, repository, maybeNumber.value);
  return Option.isSome(maybePullRequest) ? Option.some(found) : Option.none();
}

/** The pull request's conversation, with who reacted how to each comment. */
export function* pullRequestConversation({
  token,
  id,
  reach,
  number,
}: NamedRepository & { readonly number: number }): Effect.fn.Return<ConversationAnswer, GitHubFailure, GitHubHttp> {
  const maybeRepository = yield* boundRepository({ token, id, reach });
  if (Option.isNone(maybeRepository)) return { status: "missing" };
  const repository = maybeRepository.value;
  const maybePullRequest = yield* pullRequestOf(token, repository, number);
  if (Option.isNone(maybePullRequest)) return { status: "missing" };
  const pullRequest = maybePullRequest.value;
  const account = yield* accountOf(token);
  const maybeComments = yield* commentsOf(token, repository, pullRequest);
  if (Option.isNone(maybeComments)) return { status: "missing" };
  const comments: Array<ConversationComment> = [];
  for (const comment of maybeComments.value) {
    const hasReactions = Option.exists(comment.reactions, ({ total_count }) => total_count > 0);
    const maybeReactions: Option.Option<ReadonlyArray<GitHubReaction>> = hasReactions
      ? yield* reactionsOf({ token, repository, comment: comment.id, maybeContent: Option.none() })
      : Option.some([]);
    // A comment deleted while the conversation was read is no longer in it.
    if (Option.isNone(maybeReactions)) continue;
    const body = Option.getOrElse(comment.body, () => "");
    const maybeKey = keyOf(comment, account);
    comments.push({
      id: String(comment.id),
      body: Option.isSome(maybeKey) ? markedIn(body).text : body,
      createdAt: Date.parse(comment.created_at),
      updatedAt: Date.parse(comment.updated_at),
      url: comment.html_url,
      byConnection: isByAccount(comment, account),
      ...encodeComment({ author: Option.map(comment.user, ({ login: author }) => author), key: maybeKey }),
      reactions: maybeReactions.value.map((reaction) => ({
        reaction: reaction.content,
        ...encodeReaction({ by: Option.map(reaction.user, ({ login: by }) => by) }),
      })),
    });
  }
  return {
    status: "found",
    pullRequest: {
      number: pullRequest.number,
      title: pullRequest.title,
      body: encodeBody(pullRequest.body),
      state: Option.isSome(pullRequest.merged_at) ? "merged" : pullRequest.state,
      url: pullRequest.html_url,
    },
    account: { login: account.login },
    comments,
  };
}

/** The connection's own comments on the pull request posted under `key`, earliest first. */
const postedUnder = ({ comments, account, key }: { readonly comments: ReadonlyArray<GitHubIssueComment>; readonly account: Account; readonly key: string }) =>
  comments.filter((comment) => Option.contains(keyOf(comment, account), key)).sort((left, right) => left.id - right.id);

/** Why a comment can't be posted: no words, or longer than GitHub takes once the key's marker is added. */
const refusalOf = ({ body, sent }: { readonly body: string; readonly sent: string }): Option.Option<GitHubFailure> => {
  if (body.trim() === "") return Option.some(gitHubFailure("a pull request comment needs a body"));
  if (sent.length > LONGEST_COMMENT) {
    return Option.some(gitHubFailure(`a pull request comment is at most ${LONGEST_COMMENT} characters, its key's marker included`));
  }
  return Option.none();
};

/**
 * Posts `body` on the pull request once per `key`. The key is looked for only in the connection's own comments. Two calls
 * with one key at once can each find none and both post; so after posting, a call reads the conversation again, and of the
 * connection's comments under the key the earliest is the reply: a call whose comment isn't the earliest deletes its own and
 * answers the earliest, `alreadyPosted`. Both calls then answer the same comment, and one remains.
 */
export function* replyToPullRequest({
  token,
  id,
  reach,
  number,
  key,
  body,
}: NamedRepository & { readonly number: number; readonly key: string; readonly body: string }): Effect.fn.Return<ReplyAnswer, GitHubFailure, GitHubHttp> {
  if (!isKey(key)) return yield* gitHubFailure("a reply key is 1 to 200 characters");
  const marked = withKey({ body, key });
  const maybeInvalid = refusalOf({ body, sent: marked });
  if (Option.isSome(maybeInvalid)) return yield* maybeInvalid.value;
  const maybeRepository = yield* boundRepository({ token, id, reach });
  if (Option.isNone(maybeRepository)) return { status: "missing" };
  const repository = maybeRepository.value;
  const maybePullRequest = yield* pullRequestOf(token, repository, number);
  if (Option.isNone(maybePullRequest)) return { status: "missing" };
  const account = yield* accountOf(token);
  const maybeBefore = yield* commentsOf(token, repository, maybePullRequest.value);
  if (Option.isNone(maybeBefore)) return { status: "missing" };
  const maybeAlready = Arr.head(postedUnder({ comments: maybeBefore.value, account, key }));
  if (Option.isSome(maybeAlready)) return { status: "alreadyPosted", comment: String(maybeAlready.value.id), url: maybeAlready.value.html_url };

  const doing = "commenting on the pull request";
  const http = yield* GitHubHttp;
  const answer = yield* http.write({
    token,
    method: "POST",
    path: addressOf(repository, "issues", String(number), "comments"),
    body: { body: marked },
  });
  if (isMissing(answer)) return { status: "missing" };
  if (!succeeded(answer)) return yield* unexpected({ answer, doing });
  const posted = yield* decoded({ schema: OneComment, answer, doing });

  // Read again for a comment another call posted under the key meanwhile. Where the pull request is gone now, this call's comment is the reply.
  const maybePullRequestAfter = yield* pullRequestOf(token, repository, number);
  const maybeAfter: Option.Option<ReadonlyArray<GitHubIssueComment>> = Option.isSome(maybePullRequestAfter)
    ? yield* commentsOf(token, repository, maybePullRequestAfter.value)
    : Option.none();
  const maybeEarliest = Arr.head(postedUnder({ comments: Option.getOrElse(maybeAfter, () => []), account, key }));
  if (Option.isNone(maybeEarliest) || maybeEarliest.value.id === posted.id) {
    return { status: "posted", comment: String(posted.id), url: posted.html_url };
  }
  const removed = yield* http.write({ token, method: "DELETE", path: addressOf(repository, "issues", "comments", String(posted.id)), body: {} });
  if (!succeeded(removed) && !isMissing(removed)) {
    return yield* unexpected({ answer: removed, doing: "deleting this call's reply, as another call posted one under the same key first" });
  }
  return { status: "alreadyPosted", comment: String(maybeEarliest.value.id), url: maybeEarliest.value.html_url };
}

/**
 * Replaces the text of a reply the connection posted, keeping its key. The connected account can be a person's own, whose
 * comments the connection's account wrote too, so only a comment that account wrote and that carries a key is the
 * connection's reply. Any other comment is `notOwn` and stays as it is.
 */
export function* editPullRequestComment({
  token,
  id,
  reach,
  comment,
  body,
}: NamedRepository & { readonly comment: string; readonly body: string }): Effect.fn.Return<EditAnswer, GitHubFailure, GitHubHttp> {
  if (body.trim() === "") return yield* gitHubFailure("a pull request comment needs a body");
  const maybeRepository = yield* boundRepository({ token, id, reach });
  if (Option.isNone(maybeRepository)) return { status: "missing" };
  const repository = maybeRepository.value;
  const maybeComment = yield* pullRequestCommentOf(token, repository, comment);
  if (Option.isNone(maybeComment)) return { status: "missing" };
  const account = yield* accountOf(token);
  const maybeKey = keyOf(maybeComment.value, account);
  if (Option.isNone(maybeKey)) return { status: "notOwn" };
  const marked = withKey({ body, key: maybeKey.value });
  const maybeInvalid = refusalOf({ body, sent: marked });
  if (Option.isSome(maybeInvalid)) return yield* maybeInvalid.value;
  const doing = "editing the comment";
  const http = yield* GitHubHttp;
  const answer = yield* http.write({ token, method: "PATCH", path: addressOf(repository, "issues", "comments", comment), body: { body: marked } });
  if (isMissing(answer)) return { status: "missing" };
  if (!succeeded(answer)) return yield* unexpected({ answer, doing });
  return { status: "edited" };
}

/** Puts the connection's reaction on a pull request comment, or takes it off. Either twice changes nothing. */
export function* reactToPullRequestComment({
  token,
  id,
  reach,
  comment,
  reaction,
  on,
}: NamedRepository & { readonly comment: string; readonly reaction: Reaction; readonly on: boolean }): Effect.fn.Return<
  ReactAnswer,
  GitHubFailure,
  GitHubHttp
> {
  const maybeRepository = yield* boundRepository({ token, id, reach });
  if (Option.isNone(maybeRepository)) return { status: "missing" };
  const repository = maybeRepository.value;
  const maybeComment = yield* pullRequestCommentOf(token, repository, comment);
  if (Option.isNone(maybeComment)) return { status: "missing" };
  const doing = "reacting to the comment";
  const http = yield* GitHubHttp;
  if (on) {
    // GitHub answers 200 for a reaction the account already gave, and 201 for a new one.
    const answer = yield* http.write({
      token,
      method: "POST",
      path: addressOf(repository, "issues", "comments", comment, "reactions"),
      body: { content: reaction },
    });
    if (isMissing(answer)) return { status: "missing" };
    if (!succeeded(answer)) return yield* unexpected({ answer, doing });
    return { status: "reacted" };
  }
  const account = yield* accountOf(token);
  const maybeReactions = yield* reactionsOf({ token, repository, comment: maybeComment.value.id, maybeContent: Option.some(reaction) });
  if (Option.isNone(maybeReactions)) return { status: "missing" };
  for (const own of maybeReactions.value.filter((given) => given.content === reaction && isByAccount(given, account))) {
    const answer = yield* http.write({
      token,
      method: "DELETE",
      path: addressOf(repository, "issues", "comments", comment, "reactions", String(own.id)),
      body: {},
    });
    if (!succeeded(answer) && !isMissing(answer)) return yield* unexpected({ answer, doing });
  }
  return { status: "reacted" };
}

/**
 * An account's role on the repository now, in the contract's four words, from GitHub's legacy base role, which counts every
 * grant: the repository's, a team's, the organization's and the enterprise's
 * (https://docs.github.com/en/rest/collaborators/collaborators#get-repository-permissions-for-a-user). GitHub's roles
 * (https://docs.github.com/en/organizations/managing-user-access-to-your-organizations-repositories/managing-repository-roles/repository-roles-for-an-organization#permissions-for-each-role):
 * - `admin` is `administer`.
 * - `maintain` is answered `write`, and is `write`: it may push.
 * - `write` is `write`.
 * - `triage` is answered `read`, and is `read`: it may manage issues and pull requests but not push.
 * - `read` is `read`.
 * - A custom role is answered as the base role it inherits, so it is `write` only where that role may push
 *   (https://docs.github.com/en/organizations/managing-user-access-to-your-organizations-repositories/managing-repository-roles/about-custom-repository-roles).
 * A login GitHub doesn't know, or no person's login, is `none`.
 */
export function* accountPermission({
  token,
  id,
  reach,
  login,
}: NamedRepository & { readonly login: string }): Effect.fn.Return<PermissionAnswer, GitHubFailure, GitHubHttp> {
  const maybeRepository = yield* boundRepository({ token, id, reach });
  if (Option.isNone(maybeRepository)) return { status: "missing" };
  if (!isOrganizationName(login)) return { status: "found", role: "none" };
  const doing = "reading the account's role on the repository";
  const http = yield* GitHubHttp;
  const answer = yield* http.read({ token, path: addressOf(maybeRepository.value, "collaborators", login, "permission"), query: {} });
  if (answer.status === 404) return { status: "found", role: "none" };
  if (!succeeded(answer)) return yield* unexpected({ answer, doing });
  const { permission } = yield* decoded({ schema: CollaboratorPermission, answer, doing });
  return { status: "found", role: ROLES[permission] };
}
