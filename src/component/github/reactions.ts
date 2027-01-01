import { Array as Arr, Effect, Option, Schema } from "effect";
import { reachIncludes } from "jive-abstract-connector";
import type { PullRequestCommentReactionEventPayload } from "jive-resource-provider-git-host";
import { decoded, isMissing, succeeded, unexpected } from "./answers";
import { accountOf, addressOf, GitHubIssueComment, issueNumberOf, keyOf, pullRequestOf, reactionsOf, type Account } from "./conversations";
import { gitHubFailure, type GitHubFailure } from "./failure";
import { GitHubHttp, type GitHubToken } from "./http/interface";
import { parseRepositoryId } from "./names";
import { PER_PAGE } from "./pages";
import { boundRepository, type BoundRepository } from "./repositories";

/**
 * `pull_request.comment.reacted` for `events.poll`: GitHub sends no webhook for a reaction
 * (https://docs.github.com/en/webhooks/webhook-events-and-payloads), so a poll reads the reactions on the connection's own
 * comments that carry a reply key, posted on a pull request in the last {@link WINDOW_MS}. The caller keeps where each
 * repository's poll is; the connector keeps nothing.
 *
 * Where a repository is: `since`, the creation time from which its reactions are new, or null for a repository not polled
 * yet, which starts now and is read from the next poll on. A reaction created at or after `since` is emitted, with the id
 * `pull_request.comment.reacted:<comment>:<reaction>`, so one emitted twice is one event to the organization's server.
 *
 * Nothing is skipped when something changes while pages are read. The repository's comments are listed by the time each
 * was last updated, and each next page is asked for from the last time read, not by its number, so a comment updated or
 * deleted meanwhile moves no other past the read. Every page of a comment's reactions is read. A reaction given to a
 * comment whose reactions were already read is newer than the moment this poll began, and the next position is never
 * later than that moment less {@link SETTLE_MS}, which covers the difference between GitHub's clock and this one and the
 * moment GitHub takes to list a new reaction. So the next poll reads it. A poll that finds no new reaction answers the
 * position it was given. One that fails fails whole, and the caller keeps its position.
 */

/** How old a comment of the connection's may be for its reactions to be read: the contract's 14 days. */
export const WINDOW_MS = 14 * 24 * 60 * 60 * 1000;
/** How far behind this poll's start the next one begins, at least. */
export const SETTLE_MS = 5 * 60 * 1000;
/** The most pages of a repository's recent comments one poll reads; more fails the poll rather than skip any. */
const MOST_COMMENT_PAGES = 50;
const SECOND_MS = 1000;

/** Where each repository's poll is, by the repository's id (`owner/name`). */
export const ReactionPositions = Schema.Record(Schema.String, Schema.Struct({ since: Schema.OptionFromNullOr(Schema.String) }));
export type ReactionPositions = typeof ReactionPositions.Type;

const ManyComments = Schema.fromJsonString(Schema.Array(GitHubIssueComment));

/** A `git-host.repository` `pull_request.comment.reacted` event. */
const reactedEvent = (input: {
  readonly repository: string;
  readonly prNumber: number;
  readonly commentId: number;
  readonly reactionId: number;
  readonly occurredAt: number;
  readonly payload: Omit<PullRequestCommentReactionEventPayload, "repository" | "prNumber" | "commentId">;
}) => {
  const payload: PullRequestCommentReactionEventPayload = {
    repository: input.repository,
    prNumber: input.prNumber,
    commentId: String(input.commentId),
    reaction: input.payload.reaction,
    by: input.payload.by,
  };
  return {
    provider: "git-host",
    resourceType: "repository",
    instance: input.repository,
    eventType: "pull_request.comment.reacted",
    eventId: `pull_request.comment.reacted:${input.commentId}:${input.reactionId}`,
    occurredAt: input.occurredAt,
    payload,
  } as const;
};
type ReactedEvent = ReturnType<typeof reactedEvent>;

/** What a poll of the reactions found, and where each repository's next poll begins. */
export interface PolledReactions {
  readonly events: ReadonlyArray<ReactedEvent>;
  readonly positions: ReactionPositions;
}

/**
 * Every comment of the repository updated since `from`, each once, as last read. GitHub lists them oldest update first
 * (https://docs.github.com/en/rest/issues/comments#list-issue-comments-for-a-repository); the next page is asked for from a
 * second before the last update read, as GitHub keeps whole seconds, and by page number only where a whole page has one time.
 */
function* recentComments({
  token,
  repository,
  from,
}: {
  readonly token: GitHubToken;
  readonly repository: BoundRepository;
  readonly from: number;
}): Effect.fn.Return<Option.Option<ReadonlyArray<GitHubIssueComment>>, GitHubFailure, GitHubHttp> {
  const doing = `reading the recent comments of ${repository.fullName}`;
  const http = yield* GitHubHttp;
  const read = new Map<number, GitHubIssueComment>();
  let since = from;
  let page = 1;
  for (let asked = 1; ; asked += 1) {
    if (asked > MOST_COMMENT_PAGES) return yield* gitHubFailure(`${doing}: there are more than ${MOST_COMMENT_PAGES} pages of them`);
    const answer = yield* http.read({
      token,
      path: addressOf(repository, "issues", "comments"),
      query: { sort: "updated", direction: "asc", since: new Date(since).toISOString(), per_page: String(PER_PAGE), page: String(page) },
    });
    if (isMissing(answer)) return Option.none();
    if (!succeeded(answer)) return yield* unexpected({ answer, doing });
    const batch = yield* decoded({ schema: ManyComments, answer, doing });
    for (const comment of batch) read.set(comment.id, comment);
    const maybeLast = Arr.last(batch);
    if (batch.length < PER_PAGE || Option.isNone(maybeLast)) break;
    const next = Date.parse(maybeLast.value.updated_at) - SECOND_MS;
    if (!Number.isFinite(next)) return yield* gitHubFailure(`${doing}: GitHub's answer isn't in the shape its API documents`);
    if (next > since) {
      since = next;
      page = 1;
    } else {
      page += 1;
    }
  }
  return Option.some([...read.values()]);
}

/**
 * The new reactions of one repository since `since`, and where its next poll begins: never later than `now` less
 * {@link SETTLE_MS}, never earlier than `since`, and `since` itself when nothing new was found. None once the repository
 * is gone.
 */
function* repositoryReactions({
  token,
  repository,
  account,
  since,
  now,
}: {
  readonly token: GitHubToken;
  readonly repository: BoundRepository;
  readonly account: Account;
  readonly since: number;
  readonly now: number;
}): Effect.fn.Return<Option.Option<{ readonly events: ReadonlyArray<ReactedEvent>; readonly next: number }>, GitHubFailure, GitHubHttp> {
  const from = now - WINDOW_MS;
  const maybeComments = yield* recentComments({ token, repository, from });
  if (Option.isNone(maybeComments)) return Option.none();
  const candidates = maybeComments.value.filter(
    (comment) =>
      Date.parse(comment.created_at) >= from &&
      Option.isSome(keyOf(comment, account)) &&
      Option.exists(comment.reactions, ({ total_count }) => total_count > 0),
  );
  const isPullRequest = new Map<number, boolean>();
  const events: Array<ReactedEvent> = [];
  let latest = since;
  for (const comment of candidates) {
    const maybeNumber = issueNumberOf(comment);
    if (Option.isNone(maybeNumber)) continue;
    const number = maybeNumber.value;
    const maybeKnown = Option.fromUndefinedOr(isPullRequest.get(number));
    const onPullRequest = Option.isSome(maybeKnown) ? maybeKnown.value : Option.isSome(yield* pullRequestOf(token, repository, number));
    isPullRequest.set(number, onPullRequest);
    // A keyed comment on a plain issue isn't a reply to a pull request: its reactions are no pull request's.
    if (!onPullRequest) continue;
    const maybeReactions = yield* reactionsOf({ token, repository, comment: comment.id, maybeContent: Option.none() });
    // A comment deleted since it was listed has no reactions left.
    if (Option.isNone(maybeReactions)) continue;
    for (const reaction of maybeReactions.value) {
      const createdAt = Date.parse(reaction.created_at);
      if (!Number.isFinite(createdAt)) return yield* gitHubFailure("reading a comment's reactions: GitHub's answer isn't in the shape its API documents");
      if (createdAt < since) continue;
      latest = Math.max(latest, createdAt);
      events.push(
        reactedEvent({
          repository: repository.fullName,
          prNumber: number,
          commentId: comment.id,
          reactionId: reaction.id,
          occurredAt: createdAt,
          payload: { reaction: reaction.content, by: Option.getOrElse(Option.map(reaction.user, ({ login: by }) => by), () => "ghost") },
        }),
      );
    }
  }
  return Option.some({ events, next: Math.max(since, Math.min(latest, now - SETTLE_MS)) });
}

/**
 * The reactions of every repository `positions` names, as `pull_request.comment.reacted` events oldest first, and the
 * positions to poll from next. A repository outside the connection's reach, or a position that isn't one, fails the poll
 * before GitHub is asked anything; a repository GitHub no longer answers for keeps its position.
 */
export function* pollReactions({
  token,
  reach,
  positions,
  now,
}: {
  readonly token: GitHubToken;
  readonly reach: ReadonlyArray<string>;
  readonly positions: ReactionPositions;
  readonly now: number;
}): Effect.fn.Return<PolledReactions, GitHubFailure, GitHubHttp> {
  const doing = "polling the reactions on the connection's pull request comments";
  for (const [name, position] of Object.entries(positions)) {
    const maybeName = parseRepositoryId(name);
    if (Option.isNone(maybeName)) return yield* gitHubFailure(`${doing}: "${name}" isn't a GitHub repository's owner/name`);
    if (!reachIncludes(reach, maybeName.value.owner)) return yield* gitHubFailure(`${doing}: the connection doesn't reach "${maybeName.value.owner}"`);
    if (Option.exists(position.since, (since) => !Number.isFinite(Date.parse(since)))) {
      return yield* gitHubFailure(`${doing}: the position of ${name} isn't a time`);
    }
  }
  const events: Array<ReactedEvent> = [];
  const next: Record<string, ReactionPositions[string]> = {};
  let maybeAccount = Option.none<Account>();
  for (const [name, position] of Object.entries(positions)) {
    if (Option.isNone(position.since)) {
      next[name] = { since: Option.some(new Date(now - SETTLE_MS).toISOString()) };
      continue;
    }
    const maybeRepository = yield* boundRepository({ token, id: name, reach });
    if (Option.isNone(maybeRepository)) {
      yield* Effect.logWarning(`${doing}: GitHub no longer answers for ${name} to this connection, so its position stays`);
      next[name] = position;
      continue;
    }
    // Asked once a poll, and only of a poll that reads a repository.
    const account = Option.isSome(maybeAccount) ? maybeAccount.value : yield* accountOf(token);
    maybeAccount = Option.some(account);
    const since = Date.parse(position.since.value);
    const maybeRead = yield* repositoryReactions({ token, repository: maybeRepository.value, account, since, now });
    if (Option.isNone(maybeRead)) {
      yield* Effect.logWarning(`${doing}: GitHub no longer answers for ${name} to this connection, so its position stays`);
      next[name] = position;
      continue;
    }
    events.push(...maybeRead.value.events);
    next[name] = maybeRead.value.next === since ? position : { since: Option.some(new Date(maybeRead.value.next).toISOString()) };
  }
  return { events: events.sort((left, right) => left.occurredAt - right.occurredAt), positions: next };
}
