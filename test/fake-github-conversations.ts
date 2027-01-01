import { Array as Arr, Option, Schema } from "effect";
import { bodyOf, empty, json, segmentsOf, type Segments } from "./json";

/**
 * GitHub's pull request conversations as this connector reads and writes them: issue comments and their reactions, a pull
 * request's and a repository's listing of comments, who an account is on a repository, and GraphQL's `viewer`, served on this
 * machine in the shapes GitHub's REST API documents (https://docs.github.com/en/rest/issues/comments,
 * https://docs.github.com/en/rest/reactions/reactions, https://docs.github.com/en/rest/collaborators/collaborators). Every
 * address a repository is reached by is answered: `/repos/{owner}/{name}/…` and `/repositories/{id}/…`.
 */

export interface FakeRepository {
  readonly id: number;
  readonly owner: string;
  readonly name: string;
  readonly ownerId: number;
}

export interface FakeReaction {
  readonly id: number;
  readonly content: string;
  readonly maybeLogin: Option.Option<string>;
  readonly createdAt: number;
}

export interface FakeComment {
  readonly id: number;
  readonly repository: number;
  readonly number: number;
  body: string;
  readonly maybeLogin: Option.Option<string>;
  readonly createdAt: number;
  updatedAt: number;
  reactions: Array<FakeReaction>;
}

export interface FakePullRequest {
  readonly repository: number;
  readonly number: number;
  readonly title: string;
  readonly maybeBody: Option.Option<string>;
  readonly state: "open" | "closed";
  readonly merged: boolean;
}

export interface Asked {
  readonly method: string;
  readonly path: string;
  readonly query: URLSearchParams;
  readonly body: string;
}

/** The token of a person's own sign-in, which acts as `Person`. */
export const PERSON_TOKEN = "person-token";
/** An installation token of a GitHub App, which acts as its bot. */
export const APP_TOKEN = "ghs_installation-token";
export const BOT = "clanker-jive[bot]";

const NewComment = Schema.Struct({ body: Schema.String });
const NewReaction = Schema.Struct({ content: Schema.String });

const notFound = () => json({ message: "Not Found", documentation_url: "https://docs.github.com/rest", status: "404" }, 404);

export class FakeGitHubConversations {
  asked: Array<Asked> = [];
  repositories: Array<FakeRepository> = [
    { id: 501, owner: "acme", name: "site", ownerId: 84 },
    { id: 502, owner: "acme", name: "other", ownerId: 84 },
    { id: 503, owner: "elsewhere", name: "site", ownerId: 85 },
  ];
  /** An old full name to the id of the repository it became: GitHub redirects it (301). */
  renamed = new Map<string, number>();
  pullRequests: Array<FakePullRequest> = [
    { repository: 501, number: 7, title: "Fix links", maybeBody: Option.some("It fixes the links."), state: "open", merged: false },
    { repository: 502, number: 7, title: "Another repository's", maybeBody: Option.none(), state: "open", merged: false },
  ];
  /** Plain issues' numbers, by repository id. */
  issues: Array<{ readonly repository: number; readonly number: number }> = [{ repository: 501, number: 8 }];
  comments: Array<FakeComment> = [];
  /** GitHub's legacy base role (`permission`) and the role itself (`roleName`) of a login, by lowercase login; any other is a 404. */
  permissions = new Map<string, { readonly permission: string; readonly roleName: string }>();
  /** How GraphQL's `viewer` writes a login, where it differs from REST: a bot without `[bot]`, as some of its answers do. */
  viewerLogins = new Map<string, string>();
  logins = new Map<string, string>([
    [PERSON_TOKEN, "Person"],
    [APP_TOKEN, BOT],
  ]);
  /** What the clock says now, in ms; GitHub keeps whole seconds. */
  now = Date.parse("2027-01-01T12:00:00Z");
  /** Called after each page of a repository's comment listing is answered, with its page number. */
  afterRepositoryCommentsPage: (page: number) => void = () => {};
  /** Called after each page of a pull request's comment listing is answered, with its page number. */
  afterPullRequestCommentsPage: (page: number) => void = () => {};
  /** Called after each page of a comment's reactions is answered, with the comment's id. */
  afterReactionsPage: (comment: number) => void = () => {};
  /** A status GitHub answers every call with, for a failure that may pass by itself. */
  maybeEveryCall: Option.Option<number> = Option.none();
  private next = 9000;
  private readonly server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (request) => this.answer(request) });

  get address(): string {
    return this.server.url.origin;
  }

  stop(): void {
    this.server.stop(true).catch(() => {});
  }

  /** Adds a comment written at `at`, and answers it. */
  comment(input: { readonly repository: number; readonly number: number; readonly body: string; readonly login: string; readonly at: number }): FakeComment {
    const { at } = input;
    const added: FakeComment = {
      id: this.next++,
      repository: input.repository,
      number: input.number,
      body: input.body,
      maybeLogin: Option.some(input.login),
      createdAt: at,
      updatedAt: at,
      reactions: [],
    };
    this.comments.push(added);
    return added;
  }

  /** Adds a reaction to a comment, given at `at`. */
  react(comment: FakeComment, input: { readonly content: string; readonly login: string; readonly at: number }): FakeReaction {
    const added: FakeReaction = { id: this.next++, content: input.content, maybeLogin: Option.some(input.login), createdAt: input.at };
    comment.reactions.push(added);
    return added;
  }

  calls(method: string): ReadonlyArray<string> {
    return this.asked.filter((one) => one.method === method).map(({ path }) => path);
  }

  private repositoryJson(repository: FakeRepository) {
    return {
      id: repository.id,
      name: repository.name,
      full_name: `${repository.owner}/${repository.name}`,
      owner: { login: repository.owner, id: repository.ownerId },
      visibility: "public",
      default_branch: "main",
      html_url: `https://github.com/${repository.owner}/${repository.name}`,
    };
  }

  private fullName(repository: number): string {
    return Option.match(
      Arr.findFirst(this.repositories, ({ id }) => id === repository),
      { onNone: () => "gone/gone", onSome: ({ owner, name }) => `${owner}/${name}` },
    );
  }

  private commentJson(comment: FakeComment) {
    const fullName = this.fullName(comment.repository);
    const isPullRequest = this.pullRequests.some((one) => one.repository === comment.repository && one.number === comment.number);
    return {
      id: comment.id,
      node_id: `IC_${comment.id}`,
      url: `https://api.github.com/repos/${fullName}/issues/comments/${comment.id}`,
      html_url: `https://github.com/${fullName}/${isPullRequest ? "pull" : "issues"}/${comment.number}#issuecomment-${comment.id}`,
      issue_url: `https://api.github.com/repos/${fullName}/issues/${comment.number}`,
      body: comment.body,
      user: Option.map(comment.maybeLogin, (login) => ({ login, id: 42, type: login.endsWith("[bot]") ? "Bot" : "User" })),
      created_at: new Date(comment.createdAt).toISOString().replace(/\.\d{3}Z$/, "Z"),
      updated_at: new Date(comment.updatedAt).toISOString().replace(/\.\d{3}Z$/, "Z"),
      author_association: "MEMBER",
      reactions: { url: "", total_count: comment.reactions.length },
    };
  }

  private reactionJson(reaction: FakeReaction) {
    return {
      id: reaction.id,
      node_id: `REA_${reaction.id}`,
      user: Option.map(reaction.maybeLogin, (login) => ({ login, id: 43, type: login.endsWith("[bot]") ? "Bot" : "User" })),
      content: reaction.content,
      created_at: new Date(reaction.createdAt).toISOString().replace(/\.\d{3}Z$/, "Z"),
    };
  }

  private async answer(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const body = await request.text();
    this.asked.push({ method: request.method, path: url.pathname, query: url.searchParams, body });
    if (Option.isSome(this.maybeEveryCall)) return json({ message: "Server Error" }, this.maybeEveryCall.value);
    const maybeLogin = Option.flatMap(Option.fromNullOr(request.headers.get("authorization")), (sent) =>
      Option.fromUndefinedOr(this.logins.get(sent.replace(/^Bearer /, ""))),
    );
    if (Option.isNone(maybeLogin)) return json({ message: "Bad credentials", status: "401" }, 401);
    const login = maybeLogin.value;
    if (request.method === "POST" && url.pathname === "/graphql") {
      const viewer = Option.getOrElse(Option.fromUndefinedOr(this.viewerLogins.get(login)), () => login);
      return json({ data: { viewer: { login: viewer } } });
    }
    const path = segmentsOf(url.pathname.slice(1));
    if (request.method === "GET" && path.is(0, "user") && path.count === 1) return json({ login, id: 42 });
    if (request.method === "GET" && path.is(0, "users") && path.is(2, "received_events")) return empty(304, { etag: '"feed"' });
    if (path.is(0, "repositories") && path.count >= 2) {
      const maybeRepository = Arr.findFirst(this.repositories, ({ id }) => path.is(1, String(id)));
      return Option.match(maybeRepository, {
        onNone: notFound,
        onSome: (repository) => this.repository({ method: request.method, repository, path: path.after(2), query: url.searchParams, body, login }),
      });
    }
    if (path.is(0, "repos") && path.count >= 3) {
      const named = `${path.at(1)}/${path.at(2)}`.toLowerCase();
      const maybeRenamed = Option.fromUndefinedOr(this.renamed.get(named));
      if (Option.isSome(maybeRenamed)) return empty(301, { location: `${this.address}/repositories/${maybeRenamed.value}` });
      const maybeRepository = Arr.findFirst(this.repositories, ({ owner, name }) => `${owner}/${name}`.toLowerCase() === named);
      return Option.match(maybeRepository, {
        onNone: notFound,
        onSome: (repository) => this.repository({ method: request.method, repository, path: path.after(3), query: url.searchParams, body, login }),
      });
    }
    return notFound();
  }

  private repository(input: {
    readonly method: string;
    readonly repository: FakeRepository;
    readonly path: Segments;
    readonly query: URLSearchParams;
    readonly body: string;
    readonly login: string;
  }): Response {
    const { method, repository, path, query, body, login } = input;
    if (path.count === 0 && method === "GET") return json(this.repositoryJson(repository));
    const own = this.comments.filter((one) => one.repository === repository.id);
    if (path.is(0, "pulls") && path.count === 2 && method === "GET") {
      const maybePullRequest = Arr.findFirst(this.pullRequests, (one) => one.repository === repository.id && path.is(1, String(one.number)));
      return Option.match(maybePullRequest, {
        onNone: notFound,
        onSome: (pullRequest) =>
          json({
            number: pullRequest.number,
            state: pullRequest.state,
            title: pullRequest.title,
            body: pullRequest.maybeBody,
            merged_at: pullRequest.merged ? Option.some("2026-12-31T10:00:00Z") : Option.none(),
            html_url: `https://github.com/${repository.owner}/${repository.name}/pull/${pullRequest.number}`,
            comments: own.filter((one) => one.number === pullRequest.number).length,
            base: { ref: "main", repo: this.repositoryJson(repository) },
          }),
      });
    }
    if (path.is(0, "issues") && path.is(2, "comments") && path.count === 3) {
      const number = Number(path.at(1));
      const exists =
        this.pullRequests.some((one) => one.repository === repository.id && one.number === number) ||
        this.issues.some((one) => one.repository === repository.id && one.number === number);
      if (!exists) return notFound();
      if (method === "POST") {
        const posted = this.comment({ repository: repository.id, number, body: bodyOf(NewComment, body).body, login, at: this.now });
        return json(this.commentJson(posted), 201);
      }
      const page = Number(Option.getOrElse(Option.fromNullOr(query.get("page")), () => "1"));
      const size = Number(Option.getOrElse(Option.fromNullOr(query.get("per_page")), () => "30"));
      const listed = own
        .filter((one) => one.number === number)
        .sort((left, right) => left.id - right.id)
        .slice((page - 1) * size, page * size)
        .map((one) => this.commentJson(one));
      const answer = json(listed);
      this.afterPullRequestCommentsPage(page);
      return answer;
    }
    if (path.is(0, "issues") && path.is(1, "comments") && path.count === 2 && method === "GET") {
      // "Only show results that were last updated after the given time", oldest update first when asked so.
      const since = Date.parse(Option.getOrElse(Option.fromNullOr(query.get("since")), () => "1970-01-01T00:00:00Z"));
      const page = Number(Option.getOrElse(Option.fromNullOr(query.get("page")), () => "1"));
      const size = Number(Option.getOrElse(Option.fromNullOr(query.get("per_page")), () => "30"));
      const byUpdate = query.has("sort", "updated") && query.has("direction", "asc");
      const listed = own
        .filter((one) => Math.floor(one.updatedAt / 1000) * 1000 > since)
        .sort((left, right) => (byUpdate ? left.updatedAt - right.updatedAt || left.id - right.id : left.id - right.id))
        .slice((page - 1) * size, page * size)
        .map((one) => this.commentJson(one));
      const answer = json(listed);
      this.afterRepositoryCommentsPage(page);
      return answer;
    }
    if (path.is(0, "issues") && path.is(1, "comments") && path.count >= 3) {
      const maybeComment = Arr.findFirst(own, (one) => path.is(2, String(one.id)));
      if (Option.isNone(maybeComment)) return notFound();
      const comment = maybeComment.value;
      if (path.count === 3 && method === "GET") return json(this.commentJson(comment));
      if (path.count === 3 && method === "PATCH") {
        comment.body = bodyOf(NewComment, body).body;
        comment.updatedAt = this.now;
        return json(this.commentJson(comment));
      }
      if (path.count === 3 && method === "DELETE") {
        this.comments = this.comments.filter((one) => one.id !== comment.id);
        return empty(204);
      }
      if (path.is(3, "reactions") && path.count === 4 && method === "POST") {
        const { content } = bodyOf(NewReaction, body);
        const maybeGiven = Arr.findFirst(comment.reactions, (one) => one.content === content && Option.contains(one.maybeLogin, login));
        if (Option.isSome(maybeGiven)) return json(this.reactionJson(maybeGiven.value), 200);
        return json(this.reactionJson(this.react(comment, { content, login, at: this.now })), 201);
      }
      if (path.is(3, "reactions") && path.count === 4 && method === "GET") {
        const page = Number(Option.getOrElse(Option.fromNullOr(query.get("page")), () => "1"));
        const size = Number(Option.getOrElse(Option.fromNullOr(query.get("per_page")), () => "30"));
        const maybeContent = Option.fromNullOr(query.get("content"));
        const listed = comment.reactions
          .filter((one) => Option.isNone(maybeContent) || Option.contains(maybeContent, one.content))
          .slice((page - 1) * size, page * size)
          .map((one) => this.reactionJson(one));
        const answer = json(listed);
        this.afterReactionsPage(comment.id);
        return answer;
      }
      if (path.is(3, "reactions") && path.count === 5 && method === "DELETE") {
        comment.reactions = comment.reactions.filter((one) => !path.is(4, String(one.id)));
        return empty(204);
      }
      return notFound();
    }
    if (path.is(0, "collaborators") && path.is(2, "permission") && path.count === 3 && method === "GET") {
      const maybePermission = Option.fromUndefinedOr(this.permissions.get(path.at(1).toLowerCase()));
      return Option.match(maybePermission, {
        onNone: notFound,
        onSome: ({ permission, roleName }) => json({ permission, role_name: roleName, user: { login: path.at(1), id: 44, role_name: roleName } }),
      });
    }
    return notFound();
  }
}
