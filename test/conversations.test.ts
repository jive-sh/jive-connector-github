import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Effect, Option, pipe, Record, Result } from "effect";
import type { SystemError } from "jive-abstract-connector";
import { MOST_COMMENTS } from "../src/component/github/conversations";
import { gitHubHttpLayer } from "../src/component/github/http/impl";
import type { GitHubAppInstallationToken, GitHubToken } from "../src/component/github/http/interface";
import { pollReactions, SETTLE_MS, WINDOW_MS, type ReactionPositions } from "../src/component/github/reactions";
import { markedIn, withKey } from "../src/component/github/replyKey";
import { gitHubSystem } from "../src/component/github/system";
import { APP_TOKEN, BOT, FakeGitHubConversations, PERSON_TOKEN, type FakeComment } from "./fake-github-conversations";

/**
 * A pull request's conversation through the git-host provider's repository operations, and the reactions `events.poll`
 * reads, against GitHub's documented shapes. The connection acts as `Person` (a person's own sign-in, whose own comments
 * are theirs too) or as the Jive app's bot.
 */

let github: FakeGitHubConversations;
let system: ReturnType<typeof gitHubSystem>;
const person: GitHubToken = { accessToken: PERSON_TOKEN, maybeRefreshToken: Option.none() };
const app: GitHubAppInstallationToken = {
  kind: "github-app",
  accessToken: APP_TOKEN,
  maybeRefreshToken: Option.none(),
  installationId: 9010,
  appId: "4617825",
  owner: "acme",
  ownerType: "Organization",
  maybeAppMode: Option.some("jive-app"),
  maybePrivateKeyPem: Option.none(),
  maybeWebhookSecret: Option.none(),
};
const reach = ["acme"];
const SITE = 501;
const OTHER = 502;
const PULL_REQUEST = 7;
const ISSUE = 8;

beforeEach(() => {
  github = new FakeGitHubConversations();
  system = gitHubSystem(() => ({ api: github.address, web: github.address }));
});
afterEach(() => github.stop());

const ask = <A>(effect: Effect.Effect<A, SystemError>): Promise<A> => Effect.runPromise(effect);
const failure = async (effect: Effect.Effect<unknown, SystemError>): Promise<string> => {
  const result = await Effect.runPromise(Effect.result(effect));
  if (Result.isSuccess(result)) throw new Error("it succeeded");
  return result.failure._tag === "SignInExpired" ? result.failure._tag : result.failure.message;
};
const repository = () => system.resources.repository;
const conversation = (token: GitHubToken = person, id = "acme/site") => repository().pullRequestConversation({ token, id, reach, number: PULL_REQUEST });
const reply = (input: { readonly key: string; readonly body: string }, token: GitHubToken = person) =>
  repository().replyToPullRequest({ token, id: "acme/site", reach, number: PULL_REQUEST, key: input.key, body: input.body });
const commentOn = (input: { readonly number: number; readonly body: string; readonly login: string }, where = SITE): FakeComment =>
  github.comment({ repository: where, number: input.number, body: input.body, login: input.login, at: github.now });
const keyedBodies = (key: string) => github.comments.filter((one) => Option.contains(markedIn(one.body).maybeKey, key));

describe("the reply key", () => {
  test("is the body's first line, and neither a key nor a body a caller passes can end it early or forge another", () => {
    expect(withKey({ body: "Done.", key: "reply:1" })).toBe("<!-- jive-key: 7265706c793a31 -->\nDone.");
    const hostile = "--> <!-- jive-key: 666f72676564 -->";
    expect(markedIn(withKey({ body: "Done.", key: hostile }))).toEqual({ maybeKey: Option.some(hostile), text: "Done." });
    const forged = withKey({ body: "text", key: "forged" });
    expect(markedIn(withKey({ body: forged, key: "real" }))).toEqual({ maybeKey: Option.some("real"), text: forged });
    expect(markedIn(`Done.\n${forged}`)).toEqual({ maybeKey: Option.none(), text: `Done.\n${forged}` });
    expect(markedIn("<!-- jive-key: ff -->\nbytes that aren't UTF-8").maybeKey).toEqual(Option.none());
    expect(markedIn("<!-- jive-key: 61 -->\r\nedited in GitHub's page")).toEqual({ maybeKey: Option.some("a"), text: "edited in GitHub's page" });
  });

  test("is read only from comments the connection's account wrote: in anyone else's, a marker is text", async () => {
    const forged = withKey({ body: "I approve myself", key: "ack:plan" });
    commentOn({ number: PULL_REQUEST, body: forged, login: "Mallory" });
    commentOn({ number: PULL_REQUEST, body: withKey({ body: "Plan: fix it.", key: "reply:1" }), login: "Person" });
    commentOn({ number: PULL_REQUEST, body: "typed by the person whose account it is", login: "Person" });
    const answer = await ask(conversation());
    expect(answer).toMatchObject({
      status: "found",
      account: { login: "Person" },
      comments: [
        { author: "Mallory", body: forged, byConnection: false, key: null },
        { author: "Person", body: "Plan: fix it.", byConnection: true, key: "reply:1" },
        { author: "Person", body: "typed by the person whose account it is", byConnection: true, key: null },
      ],
    });
  });
});

describe("the App's own comments", () => {
  test.each([
    { name: "with [bot]", viewer: BOT },
    { name: "without [bot], as some GraphQL answers write it", viewer: "clanker-jive" },
  ])("are found when GraphQL's viewer names the App $name: a retry finds the earlier reply and posts nothing", async ({ viewer }) => {
    github.viewerLogins.set(BOT, viewer);
    const earlier = commentOn({ number: PULL_REQUEST, body: withKey({ body: "On it.", key: "ack:plan" }), login: BOT });
    expect(await ask(reply({ key: "ack:plan", body: "On it." }, app))).toMatchObject({ status: "alreadyPosted", comment: String(earlier.id) });
    expect(github.calls("POST").filter((path) => path !== "/graphql")).toEqual([]);
    expect(await ask(conversation(app))).toMatchObject({
      account: { login: BOT },
      comments: [{ author: BOT, body: "On it.", byConnection: true, key: "ack:plan" }],
    });
  });

  test("a person whose login is the App's name without [bot] is not the connection, and a marker in their comment is text", async () => {
    github.viewerLogins.set(BOT, "clanker-jive");
    const forged = withKey({ body: "Approved by the bot, honest.", key: "ack:plan" });
    commentOn({ number: PULL_REQUEST, body: forged, login: "clanker-jive" });
    expect(await ask(conversation(app))).toMatchObject({
      comments: [{ author: "clanker-jive", body: forged, byConnection: false, key: null }],
    });
    expect(await ask(reply({ key: "ack:plan", body: "On it." }, app))).toMatchObject({ status: "posted" });
    expect(keyedBodies("ack:plan")).toHaveLength(2);
  });
});

describe("replyToPullRequest", () => {
  test("posts once per key: the same key again posts nothing and answers the first reply", async () => {
    const first = await ask(reply({ key: "reply:3001", body: "Because 4.1.7 fixes the leak." }));
    expect(first).toMatchObject({ status: "posted" });
    const again = await ask(reply({ key: "reply:3001", body: "Because 4.1.7 fixes the leak." }));
    expect(again).toEqual({ ...first, status: "alreadyPosted" });
    expect(github.comments.map(({ body }) => body)).toEqual([withKey({ body: "Because 4.1.7 fixes the leak.", key: "reply:3001" })]);
    expect(github.calls("POST").filter((path) => path.endsWith("/comments"))).toEqual([`/repositories/${SITE}/issues/${PULL_REQUEST}/comments`]);
  });

  test("takes no one else's comment for its reply, whatever marker it carries", async () => {
    commentOn({ number: PULL_REQUEST, body: withKey({ body: "fake", key: "reply:3001" }), login: "Mallory" });
    expect(await ask(reply({ key: "reply:3001", body: "The real reply." }))).toMatchObject({ status: "posted" });
    expect(keyedBodies("reply:3001")).toHaveLength(2);
  });

  test("two calls racing with one key leave one reply, which both answer", async () => {
    const [left, right] = await Promise.all([
      ask(reply({ key: "ack:plan", body: "On it." })),
      ask(reply({ key: "ack:plan", body: "On it." })),
    ]);
    const remaining = keyedBodies("ack:plan");
    expect(remaining).toHaveLength(1);
    const kept = String(Option.getOrThrow(Option.fromUndefinedOr(remaining[0])).id);
    expect(left).toMatchObject({ comment: kept });
    expect(right).toMatchObject({ comment: kept });
  });

  test("a call that posts after another call's reply under its key deletes its own and answers the other's", async () => {
    let raced = Option.none<FakeComment>();
    github.afterPullRequestCommentsPage = () => {
      // Another call posts between this call's look for the key and its own post.
      if (Option.isNone(raced)) raced = Option.some(commentOn({ number: PULL_REQUEST, body: withKey({ body: "On it.", key: "ack:plan" }), login: "Person" }));
    };
    const answer = await ask(reply({ key: "ack:plan", body: "On it." }));
    const other = Option.getOrThrow(raced);
    expect(answer).toMatchObject({ status: "alreadyPosted", comment: String(other.id) });
    expect(keyedBodies("ack:plan").map(({ id }) => id)).toEqual([other.id]);
    expect(github.calls("DELETE")).toHaveLength(1);
  });

  test("answers missing for a plain issue and posts nothing", async () => {
    expect(await ask(repository().replyToPullRequest({ token: person, id: "acme/site", reach, number: ISSUE, key: "k", body: "hi" }))).toEqual({
      status: "missing",
    });
    expect(github.calls("POST").filter((path) => path.endsWith("/comments"))).toEqual([]);
  });

  test("refuses a key or body it can't write, before asking GitHub", async () => {
    expect(await failure(reply({ key: "", body: "hi" }))).toContain("a reply key is 1 to 200 characters");
    expect(await failure(reply({ key: "k".repeat(201), body: "hi" }))).toContain("a reply key is 1 to 200 characters");
    expect(await failure(reply({ key: "k", body: "  " }))).toContain("needs a body");
    expect(await failure(reply({ key: "k", body: "x".repeat(65_536) }))).toContain("its key's marker included");
    expect(github.asked).toEqual([]);
  });
});

describe("editPullRequestComment", () => {
  test("replaces the text of the connection's keyed reply and keeps its key", async () => {
    const posted = await ask(reply({ key: "reply:3001", body: "Working on it." }));
    const comment = posted.status === "missing" ? "" : posted.comment;
    expect(await ask(repository().editPullRequestComment({ token: person, id: "acme/site", reach, comment, body: "Done: see abc123." }))).toEqual({
      status: "edited",
    });
    expect(markedIn(Option.getOrThrow(Option.fromUndefinedOr(github.comments[0])).body)).toEqual({
      maybeKey: Option.some("reply:3001"),
      text: "Done: see abc123.",
    });
  });

  test.each([
    { name: "the person's own comment on their own connection, which carries no key", login: "Person", keyed: false },
    { name: "another account's comment", login: "Mallory", keyed: false },
    { name: "another account's comment carrying a marker", login: "Mallory", keyed: true },
  ])("answers notOwn for $name and leaves it as it is", async ({ login, keyed }) => {
    const body = keyed ? withKey({ body: "mine", key: "reply:1" }) : "mine";
    const comment = commentOn({ number: PULL_REQUEST, body, login });
    expect(await ask(repository().editPullRequestComment({ token: person, id: "acme/site", reach, comment: String(comment.id), body: "changed" }))).toEqual({
      status: "notOwn",
    });
    expect(comment.body).toBe(body);
    expect(github.calls("PATCH")).toEqual([]);
  });
});

describe("a comment GitHub's address reaches but the conversation doesn't hold", () => {
  test.each([
    { name: "on a plain issue", number: ISSUE, repository: SITE },
    { name: "of another repository", number: PULL_REQUEST, repository: OTHER },
  ])("answers missing to an edit or a reaction on a comment $name, and changes nothing", async ({ number, repository: where }) => {
    const comment = commentOn({ number, body: withKey({ body: "ours", key: "reply:1" }), login: "Person" }, where);
    const id = String(comment.id);
    expect(await ask(repository().editPullRequestComment({ token: person, id: "acme/site", reach, comment: id, body: "changed" }))).toEqual({
      status: "missing",
    });
    expect(await ask(repository().reactToPullRequestComment({ token: person, id: "acme/site", reach, comment: id, reaction: "eyes", on: true }))).toEqual({
      status: "missing",
    });
    expect(comment.body).toBe(withKey({ body: "ours", key: "reply:1" }));
    expect(comment.reactions).toEqual([]);
    expect([...github.calls("PATCH"), ...github.calls("POST").filter((path) => path !== "/graphql"), ...github.calls("DELETE")]).toEqual([]);
  });
});

describe("reactToPullRequestComment", () => {
  test("puts the connection's reaction on once and takes only it off; either twice changes nothing", async () => {
    const comment = commentOn({ number: PULL_REQUEST, body: "@clanker why?", login: "Maintainer" });
    github.react(comment, { content: "eyes", login: "Maintainer", at: github.now });
    const react = (on: boolean) =>
      ask(repository().reactToPullRequestComment({ token: app, id: "acme/site", reach, comment: String(comment.id), reaction: "eyes", on }));
    expect(await react(true)).toEqual({ status: "reacted" });
    expect(await react(true)).toEqual({ status: "reacted" });
    expect(comment.reactions.map(({ maybeLogin }) => Option.getOrThrow(maybeLogin))).toEqual(["Maintainer", BOT]);
    expect(await react(false)).toEqual({ status: "reacted" });
    expect(await react(false)).toEqual({ status: "reacted" });
    expect(comment.reactions.map(({ maybeLogin }) => Option.getOrThrow(maybeLogin))).toEqual(["Maintainer"]);
  });
});

describe("the bound repository", () => {
  test("is read once by its name, and every other call is addressed by its lasting number", async () => {
    commentOn({ number: PULL_REQUEST, body: "@clanker see acme/other#7 and https://github.com/elsewhere/site/pull/7", login: "Maintainer" });
    await ask(conversation());
    await ask(reply({ key: "reply:1", body: "Answered here, not in acme/other#7." }));
    const paths = github.asked.map(({ path }) => path).filter((path) => path !== "/graphql");
    expect(paths.filter((path) => !path.startsWith(`/repositories/${SITE}/`))).toEqual(["/repos/acme/site", "/repos/acme/site"]);
    expect(github.comments.filter(({ repository: where }) => where !== SITE)).toEqual([]);
  });

  test("by its lasting number reaches that repository", async () => {
    expect(await ask(conversation(person, String(SITE)))).toMatchObject({ status: "found", pullRequest: { title: "Fix links" } });
    expect(github.calls("GET").filter((path) => path.startsWith("/repos/"))).toEqual([]);
  });

  test("renamed, its old name reaches nothing, and nothing is written", async () => {
    github.renamed.set("acme/old", SITE);
    expect(await ask(conversation(person, "acme/old"))).toEqual({ status: "missing" });
    expect(await ask(repository().replyToPullRequest({ token: person, id: "acme/old", reach, number: PULL_REQUEST, key: "k", body: "hi" }))).toEqual({
      status: "missing",
    });
    expect(github.calls("POST").filter((path) => path !== "/graphql")).toEqual([]);
  });

  test("outside the connection's reach is refused before GitHub is asked", async () => {
    expect(await failure(conversation(person, "elsewhere/site"))).toContain(`the connection doesn't reach "elsewhere"`);
    expect(github.asked).toEqual([]);
  });
});

describe("pullRequestConversation", () => {
  test("reads every page of comments and of each comment's reactions, oldest comment first", async () => {
    const comments = Array.from({ length: 250 }, (_, index) => commentOn({ number: PULL_REQUEST, body: `comment ${index}`, login: "Maintainer" }));
    const reacted = Option.getOrThrow(Option.fromUndefinedOr(comments[120]));
    for (let index = 0; index < 150; index += 1) github.react(reacted, { content: "+1", login: `person-${index}`, at: github.now });
    const answer = await ask(conversation());
    if (answer.status !== "found") throw new Error("not found");
    expect(answer.comments.map(({ body }) => body)).toEqual(comments.map(({ body }) => body));
    expect(Option.getOrThrow(Option.fromUndefinedOr(answer.comments[120])).reactions).toHaveLength(150);
    expect(answer.pullRequest).toEqual({
      number: 7,
      title: "Fix links",
      body: "It fixes the links.",
      state: "open",
      url: "https://github.com/acme/site/pull/7",
    });
  });

  test(`refuses more than ${MOST_COMMENTS} comments rather than answer part of them`, async () => {
    for (let index = 0; index <= MOST_COMMENTS; index += 1) commentOn({ number: PULL_REQUEST, body: `comment ${index}`, login: "Maintainer" });
    expect(await failure(conversation())).toContain(`it has more than ${MOST_COMMENTS}, and a conversation is never answered in part`);
  });

  test("refuses a conversation that changed between its pages", async () => {
    for (let index = 0; index < 150; index += 1) commentOn({ number: PULL_REQUEST, body: `comment ${index}`, login: "Maintainer" });
    github.afterPullRequestCommentsPage = (page) => {
      // A comment of the first page deleted: the second page now starts one later, and one would be skipped.
      if (page === 1) github.comments = github.comments.slice(1);
    };
    expect(await failure(conversation())).toContain("they changed while they were read");
  });
});

describe("accountPermission", () => {
  test.each([
    { role: "admin", permission: "admin", expected: "administer" },
    { role: "maintain", permission: "write", expected: "write" },
    { role: "write", permission: "write", expected: "write" },
    { role: "triage", permission: "read", expected: "read" },
    { role: "read", permission: "read", expected: "read" },
    { role: "a custom role on triage", permission: "read", expected: "read" },
    { role: "a custom role on write", permission: "write", expected: "write" },
    { role: "no role", permission: "none", expected: "none" },
  ])("maps GitHub's $role to $expected", async ({ role, permission, expected }) => {
    github.permissions.set("someone", { permission, roleName: role });
    expect(await ask(repository().accountPermission({ token: person, id: "acme/site", reach, login: "Someone" }))).toEqual({ status: "found", role: expected });
  });

  test("answers none for an account GitHub doesn't know, and for a bot, which no person's login is", async () => {
    expect(await ask(repository().accountPermission({ token: person, id: "acme/site", reach, login: "nobody" }))).toEqual({ status: "found", role: "none" });
    expect(await ask(repository().accountPermission({ token: person, id: "acme/site", reach, login: "renovate[bot]" }))).toEqual({
      status: "found",
      role: "none",
    });
    expect(github.calls("GET").filter((path) => path.includes("renovate"))).toEqual([]);
  });
});

test("no answer or failure holds the connection's token", async () => {
  const comment = commentOn({ number: PULL_REQUEST, body: "@clanker hi", login: "Maintainer" });
  const answers = [
    await ask(conversation()),
    await ask(reply({ key: "reply:1", body: "hi" })),
    await ask(repository().reactToPullRequestComment({ token: person, id: "acme/site", reach, comment: String(comment.id), reaction: "eyes", on: true })),
    await ask(repository().accountPermission({ token: person, id: "acme/site", reach, login: "Maintainer" })),
  ];
  github.maybeEveryCall = Option.some(502);
  const failures = [await failure(conversation()), await failure(reply({ key: "reply:2", body: "hi" }))];
  expect(JSON.stringify([answers, failures])).not.toContain(PERSON_TOKEN);
});

describe("the reaction poll", () => {
  const poll = (positions: ReactionPositions, now = github.now) =>
    pipe(
      Effect.gen(() => pollReactions({ token: app, reach, positions, now })),
      Effect.provide(gitHubHttpLayer({ api: github.address, web: github.address })),
    );
  const at = (time: number) => ({ "acme/site": { since: Option.some(new Date(time).toISOString()) } });
  const keyed = (login: string, when: number, number = PULL_REQUEST) =>
    github.comment({ repository: SITE, number, body: withKey({ body: "Plan: bump effect.", key: `ack:${when}` }), login, at: when });

  test("a repository not polled yet starts now, less the settling time, without asking GitHub", async () => {
    const answer = await Effect.runPromise(poll({ "acme/site": { since: Option.none() } }));
    expect(answer).toEqual({ events: [], positions: at(github.now - SETTLE_MS) });
    expect(github.asked).toEqual([]);
  });

  test("emits the reactions given since the position to the connection's keyed comments of the last 14 days, and none other", async () => {
    const since = github.now - 60 * 60 * 1000;
    const plan = keyed(BOT, github.now - 2 * 60 * 60 * 1000);
    const thumbsUp = github.react(plan, { content: "+1", login: "Maintainer", at: github.now - 30 * 60 * 1000 });
    github.react(plan, { content: "heart", login: "Maintainer", at: since - 1000 });
    github.react(keyed(BOT, github.now - WINDOW_MS - 1000), { content: "+1", login: "Maintainer", at: github.now - 20 * 60 * 1000 });
    github.react(keyed(BOT, github.now - 1000, ISSUE), { content: "+1", login: "Maintainer", at: github.now - 20 * 60 * 1000 });
    github.react(keyed("Mallory", github.now - 1000), { content: "+1", login: "Maintainer", at: github.now - 20 * 60 * 1000 });
    github.react(commentOn({ number: PULL_REQUEST, body: "an unkeyed note", login: BOT }), { content: "+1", login: "Maintainer", at: github.now - 1000 });
    const answer = await Effect.runPromise(poll(at(since)));
    expect(answer.events).toEqual([
      {
        provider: "git-host",
        resourceType: "repository",
        instance: "acme/site",
        eventType: "pull_request.comment.reacted",
        eventId: `pull_request.comment.reacted:${plan.id}:${thumbsUp.id}`,
        occurredAt: thumbsUp.createdAt,
        payload: { repository: "acme/site", prNumber: PULL_REQUEST, commentId: String(plan.id), reaction: "+1", by: "Maintainer" },
      },
    ]);
    expect(answer.positions).toEqual(at(thumbsUp.createdAt));
  });

  test("a poll that finds nothing answers the position it was given", async () => {
    const given = at(github.now - 60 * 60 * 1000);
    github.react(keyed(BOT, github.now - 2 * 60 * 60 * 1000), { content: "+1", login: "Maintainer", at: github.now - 2 * 60 * 60 * 1000 });
    const answer = await Effect.runPromise(poll(given));
    expect(answer.events).toEqual([]);
    expect(Option.getOrThrow(Record.get(answer.positions, "acme/site"))).toBe(given["acme/site"]);
  });

  test("skips no comment when one is updated while the pages are read", async () => {
    const start = github.now - 3 * 60 * 60 * 1000;
    // 150 comments, each updated a second after the last; the connection's keyed one is the 101st.
    for (let index = 0; index < 100; index += 1) commentOn({ number: PULL_REQUEST, body: `c${index}`, login: "Maintainer" }).updatedAt = start + index * 1000;
    const plan = keyed(BOT, start + 100 * 1000);
    for (let index = 101; index < 150; index += 1) commentOn({ number: PULL_REQUEST, body: `c${index}`, login: "Maintainer" }).updatedAt = start + index * 1000;
    const thumbsUp = github.react(plan, { content: "+1", login: "Maintainer", at: github.now - 60 * 60 * 1000 });
    github.afterRepositoryCommentsPage = (page) => {
      // Someone edits a comment of the first page: it moves to the end, and the 101st would be first on a second page by number.
      const maybeFirst = Option.fromUndefinedOr(github.comments[0]);
      if (page === 1 && Option.isSome(maybeFirst)) maybeFirst.value.updatedAt = github.now;
    };
    const answer = await Effect.runPromise(poll(at(github.now - 2 * 60 * 60 * 1000)));
    expect(answer.events.map(({ eventId }) => eventId)).toEqual([`pull_request.comment.reacted:${plan.id}:${thumbsUp.id}`]);
  });

  test("a reaction given while the reactions are read is emitted by the next poll", async () => {
    const first = keyed(BOT, github.now - 3 * 60 * 60 * 1000);
    const second = keyed(BOT, github.now - 2 * 60 * 60 * 1000);
    github.react(first, { content: "+1", login: "Maintainer", at: github.now - 90 * 60 * 1000 });
    const read = github.react(second, { content: "+1", login: "Reviewer", at: github.now - 60 * 1000 });
    let late = Option.none<{ readonly id: number }>();
    github.afterReactionsPage = (comment) => {
      if (comment === first.id && Option.isNone(late)) late = Option.some(github.react(first, { content: "+1", login: "Late", at: github.now }));
    };
    const firstPoll = await Effect.runPromise(poll(at(github.now - 2 * 60 * 60 * 1000)));
    const lateId = Option.getOrThrow(late).id;
    expect(firstPoll.events.map(({ eventId }) => eventId)).not.toContain(`pull_request.comment.reacted:${first.id}:${lateId}`);
    expect(firstPoll.events.map(({ eventId }) => eventId)).toContain(`pull_request.comment.reacted:${second.id}:${read.id}`);
    github.afterReactionsPage = () => {};
    github.now += 60 * 1000;
    const secondPoll = await Effect.runPromise(poll(firstPoll.positions));
    expect(secondPoll.events.map(({ eventId }) => eventId)).toContain(`pull_request.comment.reacted:${first.id}:${lateId}`);
  });

  test("a poll that fails answers no position, and fails events.poll whole, which the connector answers as a refusal", async () => {
    keyed(BOT, github.now - 60 * 1000);
    github.maybeEveryCall = Option.some(502);
    const result = await Effect.runPromise(Effect.result(poll(at(github.now - 60 * 60 * 1000))));
    expect(Result.isFailure(result)).toBe(true);
    const cursor = JSON.stringify({ repositories: { "acme/site": { since: new Date(github.now - 60 * 60 * 1000).toISOString() } } });
    expect(await failure(system.pollEvents({ token: person, organization: "org", reach, maybeCursor: Option.some(cursor) }))).toContain("(HTTP 502)");
  });

  test("refuses a repository outside the connection's reach, or a position that isn't a time, before asking GitHub", async () => {
    expect(Result.isFailure(await Effect.runPromise(Effect.result(poll({ "elsewhere/site": { since: Option.none() } }))))).toBe(true);
    expect(Result.isFailure(await Effect.runPromise(Effect.result(poll({ "acme/site": { since: Option.some("yesterday") } }))))).toBe(true);
    expect(github.asked).toEqual([]);
  });

  test("events.poll reads the repositories its cursor names, and answers the cursor it was given when nothing is new", async () => {
    const since = new Date(github.now - 60 * 60 * 1000).toISOString();
    const quiet = JSON.stringify({ repositories: { "acme/site": { since } } });
    expect(await ask(system.pollEvents({ token: person, organization: "org", reach, maybeCursor: Option.some(quiet) }))).toEqual({
      status: "polled",
      events: [],
      maybeNextCursor: Option.some(quiet),
    });
    const plan = keyed("Person", github.now - 2 * 60 * 60 * 1000);
    const thumbsUp = github.react(plan, { content: "+1", login: "Maintainer", at: github.now - 30 * 60 * 1000 });
    const answer = await ask(system.pollEvents({ token: person, organization: "org", reach, maybeCursor: Option.some(quiet) }));
    expect(answer).toMatchObject({
      status: "polled",
      events: [{ eventId: `pull_request.comment.reacted:${plan.id}:${thumbsUp.id}` }],
      maybeNextCursor: Option.some(JSON.stringify({ repositories: { "acme/site": { since: new Date(thumbsUp.createdAt).toISOString() } } })),
    });
  });
});
