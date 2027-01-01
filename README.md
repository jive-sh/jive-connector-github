# jive-connector-github

Connect one GitHub account to [Jive](https://jive.sh) to use its organizations, repositories, pull requests, and GitHub
Pages sites.
The [Convex component](https://docs.convex.dev/components) seals the account's authorization and checks each job's
grant before calling GitHub. A job can fetch repository source or publish site files through the same connection,
with no GitHub token to distribute to the job.

```ts
// An installing app's function: the source of one repository at one commit, for a job allowed to read it.
const link = await ctx.runAction(components.github.repositories.archiveLink, {
  connection, // from connection.connect
  caller: { holder: "repository:1234", organization }, // who asks and for which organization, as the app verified both
  id: "acme/site",
  ref: "refs/heads/main",
});
// { status: "issued", url: "https://codeload.github.com/acme/site/legacy.tar.gz/...", expiresAt: 1796067600000 }
// { status: "refused", reason: "repository:1234 has no grant of \"read\" on the repository \"acme/site\"" }
```

The [git-host provider](https://github.com/jive-sh/jive-resource-provider-git-host) defines the organization,
repository and pull request functions. The [static-site-host provider](https://github.com/jive-sh/jive-resource-provider-static-site-host)
defines the site functions. [jive-abstract-connector](https://github.com/jive-sh/jive-abstract-connector) seals
credentials and checks each call's grant.

## Install it

Import `githubIdentity` from the package root for the system, display name, and available connect hosts. The browser extension uses the OAuth redirect. The app uses device authorization.
Its `reach: "repositoryOwner"` tells the organization's server to limit a sign-in to the owner of the organization's repositories. A GitHub name is always inside one owner's account.

`githubIdentity.pipelineIdentity` declares the GitHub Actions OIDC issuer, public signing-key URL and signed claim
names. A repository read returns the repository's GitHub ID as `immutableId` and its current owner's GitHub ID as
`ownerImmutableId`. An organization can bind both IDs when selecting its infrastructure repository.

```ts
// convex/convex.config.ts
import { defineApp } from "convex/server";
import { v } from "convex/values";
import github from "jive-connector-github/convex.config.js";

const app = defineApp({ env: { CONNECTION_KEY: v.optional(v.string()) } });
app.use(github, { env: { CONNECTION_KEY: app.env.CONNECTION_KEY } });
export default app;
```

`CONNECTION_KEY` is `<version>:<base64 of 32 random bytes>`. Without a usable one nothing connects.

An app can set the component environment variable `REQUIRE_ACCOUNT_ACTIVATION` to `"true"` to stage a migration
from one account per organization. A same-account reconnect keeps its connection ID. Before enabling additional
accounts with `connection.activateAdditionalAccounts`, pin existing bindings to their connection IDs. Use
`connection.forOrganization` to list connections and pass a selected connection ID to resource calls.

## What a connection can do

Select the resource types to enable for a new sign-in. The connector requests the union of their
[GitHub OAuth scopes](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/scopes-for-oauth-apps) and ends
any token whose granted scopes differ from the request.

| Provider | Resource type | GitHub scope |
| --- | --- | --- |
| `git-host` | `organization` | `read:org` reads organization and team memberships and organization projects. |
| `git-host` | `repository` | `repo` covers reading, provisioning and modifying public and private repositories. |
| `git-host` | `pullRequest` | `repo` covers opening, reading, commenting on, merging and closing pull requests in public and private repositories. |
| `static-site-host` | `site` | `repo` covers managing Pages settings and writing to the repository's publishing branch. |

Use `connection.request({ requested, replacing })` to preview the warning. Each entry in `requested` names a
`provider` and `resourceType`. Pass the existing connection ID and organization in `replacing` to see which
enabled resource types the replacement sign-in will drop. For example, selecting only sites drops repository
operations even though both use `repo`.

A workflow that reads a repository and publishes its Pages site declares two named resources, a `repository`
with `read` and a `site` with `publish`. The workflow's Jive organization binds each name to the corresponding
instance on its own GitHub connector. A member's grant controls what that person can do. For CI, the organization
verifies the calling job and checks what its repository may do on the target resource. During organization deploy,
`connection.schema` advertises `static-site-host`'s `site.setup` contract so the organization server can wire a
declared site to its GitHub repository via `sites.setup` without GitHub-specific deploy code.

| | What it does at GitHub | Permission |
| --- | --- | --- |
| `repositories.create` | Creates the repository, names its default branch, and protects that branch | `provision` |
| `repositories.get`, `list` | Reads a repository or lists an organization’s or personal account’s repositories (including private repositories for the authenticated account), and whether each default branch is protected | `read` |
| `repositories.archiveLink` | Answers the address a ref's source downloads from, good for five minutes when the repository is private. For an immutable read grant, pass `pin: { repositoryImmutableId, ownerImmutableId }` and a full commit SHA in `ref`. | `read` |
| `repositories.checkRuns` | Answers every check run GitHub [lists for a branch, tag or whole commit hash](https://docs.github.com/en/rest/checks/runs#list-check-runs-for-a-git-reference), with GitHub's default filter, `latest`: each run's `name`, `status`, `conclusion`, and its output's `title` and `summary`. A ref GitHub has no commit for is missing. For an immutable read grant, pass `pin: { repositoryImmutableId, ownerImmutableId }`. | `read` |
| `repositories.defaultBranchHead` | Answers the default branch's name and the commit at its head, `{ status: "found", branch, headCommit }`, resolved by [GraphQL](https://docs.github.com/en/graphql/reference/git#object-ref) exactly as `commitSource` checks `expectedHead`. A repository with no commit, or a renamed repository's old name, is missing. For an immutable read grant, pass `pin: { repositoryImmutableId, ownerImmutableId }`; a repository whose GitHub ids no longer match it is missing. | `read` |
| `repositories.commitSource` | Appends one commit to the default branch with [`createCommitOnBranch`](https://docs.github.com/en/graphql/reference/commits#mutation-createcommitonbranch), only while that branch's head is still `expectedHead` (`conflict` otherwise) and only for the repository and owner GitHub ids the grant pins. It adds or replaces each of `files` (whole files, base64) and deletes each of `deletions` (`{ path }`, which may be left out), together or either alone: 1 to 32 changes, at most 1,000,000 base64 characters, paths of at most 512 characters, and no path twice across both lists. A deletion of a path the branch doesn't have at `expectedHead` is refused and nothing is committed, as GitHub [aborts such a commit](https://docs.github.com/en/graphql/reference/git#input-object-filechanges). | `write-source`, pinned |
| `repositories.pullRequestConversation` | Reads one of the repository's pull requests and every [conversation comment](https://docs.github.com/en/rest/issues/comments#list-issue-comments) on it, oldest first, each with who reacted how, the account the connection acts as, and the reply key of each of the connection's replies. More than 4,000 comments are refused, never answered in part. See [Pull request conversations](#pull-request-conversations). | `read` |
| `repositories.replyToPullRequest` | Posts a comment on one of the repository's pull requests once per `key` | `comment` |
| `repositories.editPullRequestComment` | Replaces the text of one of the connection's replies, keeping its key; any other comment is `notOwn` | `comment` |
| `repositories.reactToPullRequestComment` | Puts the connection's reaction on a pull request comment, or takes it off | `comment` |
| `repositories.accountPermission` | An account's role on the repository now: `administer`, `write`, `read` or `none` | `read` |
| `pullRequests.create` | Opens a pull request between two branches of the repository or returns the one already open between them. | A `pullRequest` grant with `write-source` on the repository ID (`acme/site`) |
| `pullRequests.get` | Reads one by its id, `owner/name/number`, open, closed or merged, including `author` and `labels` | `read` |
| `pullRequests.list` | Reads the repository's open pull requests, including `author` and `labels`. When `head` is given, it filters to that branch of the repository. | `read` on `*` |
| `pullRequests.files` | Reads every file changed by the pull request and the `headCommit` they belong to, refusing listings truncated by GitHub's 3,000-file cap or mutated mid-read | `read` |
| `pullRequests.comment` | Posts a conversation comment on an existing pull request (never on a plain GitHub issue) | `comment` |
| `pullRequests.merge` | Merges the pull request under repository policy via `PUT .../merge` only while its head matches `expectedHeadCommit` (`conflict` on SHA mismatch/409, `notMergeable` on 405/422 branch protection, required checks, merge conflicts, draft or closed state) | `merge` |
| `pullRequests.update` | Changes its title or description, closes it or reopens it. It never merges. GitHub refuses to reopen a merged one. | `write-source` |
| `pullRequests.remove` | Nothing: answers `refused`. GitHub deletes no pull request; close it with `update` | `write-source` |
| `repositories.update` | Renames it, changes its visibility, protects its default branch | `administer` |
| `repositories.remove` | Nothing: answers `personNeeded` with its settings page. Deleting needs a scope no connection asks for | `administer` |
| `organizations.get`, `list` | Reads the organizations the account belongs to | `read` |
| `organizations.create`, `remove` | Nothing: answers `personNeeded` with GitHub's page. GitHub creates organizations only in a browser | `administer` |
| `sites.create`, `update`, `remove` | Sets up a Pages site from `gh-pages` (`build_type: "legacy"`, `source: { branch: "gh-pages", path: "/" }`), turns on Enforce HTTPS once the certificate exists, changes its domain, or removes the site | `administer` |
| `sites.setup` | Idempotently ensures the `gh-pages` branch exists, configures GitHub Pages from `gh-pages` at `/` for its linked GitHub `repository` (refusing mismatched or non-GitHub references), turns on Enforce HTTPS once the certificate exists, and sets or clears its optional `domain` (omitting `domain` leaves it unchanged) | `administer` |
| `sites.list` | Lists Pages sites for a GitHub owner | `administer` |
| `sites.get` | Reads the site | `publish` |
| `sites.publishedFiles` | Idempotently enables GitHub Pages (`gh-pages` at `/`, without touching custom domains) when missing, corrects a wrong Pages source and turns on Enforce HTTPS once the certificate exists when the caller also holds `administer` (refusing with the missing grant otherwise), then answers `gh-pages`'s head (`null` before the first publish) and each of its files' paths and blob SHAs | `publish` (+ `administer` to repair source or enable HTTPS), not a `ci-job:` |
| `sites.stageFiles` | Validates the staged files, idempotently enables GitHub Pages (`gh-pages` at `/`, without touching custom domains) when missing, repairs a wrong Pages source or enables Enforce HTTPS once the certificate exists with `administer` (refusing with the missing grant otherwise), and creates the blobs of up to 100 files, 2 MiB of contents in all, in the repository: text in one tree request, anything else one blob each. Answers each file's blob SHA, checked against what GitHub stored | `publish` (+ `administer` to repair source or enable HTTPS), not a `ci-job:` |
| `sites.publish` | Validates the manifest, `expectedHeadSha`, and root/domain rules, idempotently enables GitHub Pages (`gh-pages` at `/`, without touching custom domains) when missing, repairs a wrong Pages source or enables Enforce HTTPS once the certificate exists with `administer` (refusing with the missing grant otherwise), and makes `gh-pages` hold exactly the manifest's files (`[{ path, sha }]`), in one commit on its head, only while the head is still `expectedHeadSha` when given (`null`: no branch yet) | `publish` (+ `administer` to repair source or enable HTTPS), not a `ci-job:` |
| `sites.publication` | Whether GitHub Pages has built and serves a revision | `publish` |
| `connection.issue` | On a GitHub App connection (`jive-app` or `custom-app`), issues the job a fresh [installation access token](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-an-installation-access-token-for-a-github-app) as `GITHUB_TOKEN`, good for one hour. On an OAuth connection (`individual-account`), answers `refused` (`NO_NARROWER_CREDENTIAL`). | `administer` on an `organization`, `read` or `write-source` on a `repository` |

**`connection.issue` never returns the connection's own token.** With `organization` `administer`, the job's token
covers every repository the installation can access in its own organization. With `repository` `read` or `write-source`,
it covers only the named repository under the installation's owner. The `read` grant gives the job read access to
`contents`, `metadata` and `checks`. Both `write-source` and `administer` give it write access to `contents`,
`pull_requests` and `issues` and read access to `metadata`.

Before issuing a token for a pinned repository grant, the connector checks that GitHub still has the pinned
immutable ID at `owner/name`, without following a redirect. It refuses pinned organization grants and any grant
outside the three above, `site` `publish` included. Without the App's private key, `connection.issue` answers `unavailable`.

**A protected default branch** refuses force pushes and deletion to everyone, administrators included. It is a
repository ruleset with nobody on its bypass list, which adds to the rules a repository already has. GitHub's free
organization plan doesn't protect a private repository, so creating one there is refused before anything is created.

**A Pages publication** commits to the repository's `gh-pages` branch, which GitHub Pages serves (`build_type: "legacy"`,
`source: { branch: "gh-pages", path: "/" }`), with the connection's own sign-in, through GitHub's Git Data API. The deploy
job needs no GitHub credential to publish and nothing goes through Convex storage. When the repository does not yet have
GitHub Pages enabled, `publishedFiles`, `stageFiles`, and `publish` idempotently create `gh-pages` (if missing) and enable
Pages from `gh-pages` at `/` without requiring `administer` permission and without ever modifying custom domains or `CNAME`.
When an existing Pages site has a source other than `gh-pages` at `/` or reports `https_enforced: false` after its TLS
certificate exists (`https_certificate.state === "approved"` for a custom domain, or the built-in certificate for a default
`*.github.io` site), callers that also hold an `administer` grant on `static-site-host.site` have the source corrected
(creating `gh-pages` if needed) and `https_enforced: true` turned on automatically while preserving any custom domain
`cname`; callers without that `administer` grant are refused with zero writes and told which grant is missing. While a
custom domain's certificate does not yet exist, HTTPS enforcement is skipped cleanly until GitHub approves the certificate.
Custom domain changes remain strictly `administer` operations on `create`, `update`, and `setup` (which also turn on
`https_enforced: true` once the certificate exists). Concurrent first deploys that race on enabling Pages (`HTTP 409`) or
creating `gh-pages` recover idempotently. Invalid manifests, stale `expectedHeadSha`, and invalid or mismatched immutable-ID
pins are refused before mutating external state. Read and lifecycle operations (`get`, `list`, `update`, `remove`,
`publication`) never create sites. The job runs `jive org <owner> on static-site-host.site <action>` (as
`jive-abstract-app-github-pages` does):

1. `publishedFiles` reads what `gh-pages` holds;
2. `stageFiles` gives GitHub only the files whose blob it doesn't hold, in calls within the provider's `siteFileLimits`;
3. `publish` names every file the site is to serve with `expectedHeadSha` set to the head it read. The connector then
   reads everything that could refuse the site before it writes anything: the manifest's paths (relative, each once, none
   `..`, `.git` or under `.github`, none both a file and a folder) and blobs (40 lowercase hex digits, at most 5,000
   files), `index.html` and `.nojekyll` at the root, and the Pages source. It reads the `CNAME` blob's bytes from GitHub:
   they must name the domain the site is served at now, and a site served at a domain must keep its `CNAME`, because
   changing the domain takes `administer`. A blob GitHub doesn't have is refused when the tree is made. The connector
   moves `gh-pages`, never another branch, only as a fast-forward from the head it read, so a branch that moved
   meanwhile (another deploy publishing first) makes the publish fail with nothing overwritten;
4. `publication` says when GitHub Pages serves the new commit.

A job that deploys nothing (holder `ci-job:<repository id>`, a pull request's or a build's) is refused
`publishedFiles`, `stageFiles` and `publish` whatever it was granted, before GitHub is asked. Versions before 0.11.0
published a gzipped tar from `archiveUrl`, or issued an SSH deploy key through `connection.issue`. GitHub refuses deploy
keys in an organization that disables them (`deploy_keys_enabled_for_repositories: false`), and a key put a writing
credential in the job, so both are gone. 0.11.0 drops the `deployKeys` table: Convex keeps the rows of a table that
leaves the schema, unvalidated, and a `deployKeys:revoke` job scheduled before the upgrade fails when it runs, because
its function is gone. Any deploy key a 0.9 or 0.10 connector registered stays on GitHub, titled `jive-pages-deploy:<expiry>`,
until someone deletes it in the repository's settings.

**An id is `owner/name`, and GitHub ignores its case.** A renamed repository's old name is missing, although GitHub
itself would redirect it. Each repository result includes GitHub's numeric repository ID as `immutableId`.
Operations using names require a name grant. A site grant may instead pin the repository's ID (`immutableId`), as
an organization grants a repository's deploy job `publish` on its own site. `sites.publishedFiles`, `stageFiles`,
`publish` and `publication` then first check that GitHub has that ID at the site's owner and name, without following a
redirect. Before each further request they check that GitHub's repository ID, owner ID and names are still the ones
read then. Each request addresses Pages and Git Data by that owner and name, never by the numeric ID, and redirects
aren't followed. A repository moved to another owner therefore makes the call fail, because GitHub answers its old
address with a redirect, while a numeric ID would follow it to the new owner. The other Pages operations take name
grants only.

Use `repositories.checkRuns` to read check runs attached to the pull request's `headCommit` with a repository `read`
grant. GitHub can also run checks on its merge commit. Enable pull requests during sign-in to use these actions.

**Check runs are read page by page at the repository's owner and name.** GitHub answers at most 100 runs a page. Its
`Link` header names the next page by the repository's numeric ID, so the connector asks for each page at the owner and
name instead. GitHub counts the runs again for each page, so runs that start while the pages are read make them repeat
or skip runs. The connector refuses such a listing rather than answer part of the runs, and refuses a ref with more
than 5,000. Under a name grant, a renamed repository's old name is missing. Under a grant pinned to the
repository's ID, the call first checks that GitHub's repository ID, owner ID, owner and name still match the pin and the
id. When they don't, it answers missing, as `repositories.archiveLink` does. It also answers missing when the repository
moves before its pages are read, because GitHub then answers the old owner and name with a redirect, which isn't
followed.

## Pull request conversations

A workflow that answers comments on every pull request of a repository binds the repository, with `read` and `comment`.
Every call is made on the repository by GitHub's lasting number for it (`/repositories/{id}/…`), read once from the id
the call names, so nothing an argument or a comment's text says reaches another repository. A comment is GitHub's issue
comment, whose address also reaches a plain issue's comments: an edit of or a reaction to one of those answers
`missing` and changes nothing, as does a comment of another repository.

- **The reply key** is kept in the comment, since the connector keeps nothing: the body's first line is
  `<!-- jive-key: <the key's UTF-8 bytes in hex> -->`, which [GitHub shows nobody](https://docs.github.com/en/get-started/writing-on-github/getting-started-with-writing-and-formatting-on-github/basic-writing-and-formatting-syntax#hiding-content-with-comments).
  A key is 1 to 200 characters. Written in hex, it can't end the marker early, and the marker is read only at the very
  start of a body, so a marker in the text a caller passes is text. It is read only from comments the connected account
  wrote; in anyone else's comment a marker is text, and the comment has no key. GitHub writes an App's bot as `name[bot]`
  in REST and as `name` in some GraphQL answers, so the connected account is compared without `[bot]`, and by its type:
  an App's connection owns only what a `Bot` wrote, a person's only what no bot wrote. A person whose login is the App's
  name is never the App.
- **`replyToPullRequest`** looks for the connection's own comment under the key first, and answers it, `alreadyPosted`,
  when there is one. Two calls with one key at the same moment can both find none and both post. So after posting, a
  call reads the conversation again: of the connection's comments under the key the earliest is the reply, and a call
  whose comment isn't the earliest deletes its own and answers the earliest, `alreadyPosted`. One reply remains, and both
  calls answer it. Its watchers may have been notified of the one deleted.
- **`editPullRequestComment`** changes only a comment the connected account wrote that carries a key. The connected
  account can be a person's own, whose own comments it wrote too, so a comment without a key is `notOwn` and stays as it
  is, as is every other account's.
- **`accountPermission`** reads [GitHub's repository permission for the account](https://docs.github.com/en/rest/collaborators/collaborators#get-repository-permissions-for-a-user),
  its highest role from every grant: the repository's, a team's, the organization's or the enterprise's. GitHub answers it
  as a base role, which maps to the contract's words:

  | GitHub's role | Answered as | Why |
  | --- | --- | --- |
  | [Admin](https://docs.github.com/en/organizations/managing-user-access-to-your-organizations-repositories/managing-repository-roles/repository-roles-for-an-organization#permissions-for-each-role) | `administer` | |
  | [Maintain](https://docs.github.com/en/organizations/managing-user-access-to-your-organizations-repositories/managing-repository-roles/repository-roles-for-an-organization#permissions-for-each-role) | `write` | It may push; GitHub answers it `write` |
  | [Write](https://docs.github.com/en/organizations/managing-user-access-to-your-organizations-repositories/managing-repository-roles/repository-roles-for-an-organization#permissions-for-each-role) | `write` | |
  | [Triage](https://docs.github.com/en/organizations/managing-user-access-to-your-organizations-repositories/managing-repository-roles/repository-roles-for-an-organization#permissions-for-each-role) | `read` | It manages issues and pull requests but can't push; GitHub answers it `read` |
  | [Read](https://docs.github.com/en/organizations/managing-user-access-to-your-organizations-repositories/managing-repository-roles/repository-roles-for-an-organization#permissions-for-each-role) | `read` | |
  | [A custom role](https://docs.github.com/en/organizations/managing-user-access-to-your-organizations-repositories/managing-repository-roles/about-custom-repository-roles) | its base role's | GitHub answers the role it inherits, so it is `write` only where that role may push |
  | None, or an account GitHub doesn't know | `none` | A login no person can have, such as a bot's, is `none` without asking |

On a GitHub App connection these need two repository permissions more than before, which a `repository` now asks for:
**Pull requests: Read** (reading a pull request) and **Issues: Read and write** (reading and posting comments, and
[reacting to them, which only Issues covers](https://docs.github.com/en/rest/authentication/permissions-required-for-github-apps)).
The App must ask for them first (`clanker-jive`'s settings, or an organization's own App's), and then each organization
that installed it approves them on GitHub. Until then, the conversation calls fail with GitHub's refusal, the other
repository calls work as before, and a new App sign-in that checks `repository` is refused for the missing permissions.
An OAuth sign-in's `repo` covers them.

## Events a connection delivers

A connection turns what happens on GitHub into typed `git-host.repository` events, which an organization delivers to the
workflows that start from them. Two functions do it:

- **`events.receive`** takes a webhook delivery. It checks `X-Hub-Signature-256` with the connection's sealed webhook
  secret, or `GITHUB_WEBHOOK_SECRET`, and refuses a delivery that doesn't match. The event's ID is the delivery's
  `X-GitHub-Delivery`.
- **`events.poll`** reads GitHub's Events API with the ETag of its last read, which costs no rate limit when nothing changed.
  The event's ID is `gh-event:<id>`. GitHub says that API can lag 30 seconds to 6 hours.

| Event | From a webhook | From a poll |
| --- | --- | --- |
| `pull_request.opened`, `pull_request.synchronize` | `pull_request` with action `opened` or `synchronize` | `PullRequestEvent` with those actions |
| `push` (0.20.0) | `push` to a branch | `PushEvent` to a branch |
| `pull_request.comment.created` | `issue_comment` with action `created`, on a pull request | — |
| `pull_request.comment.reacted` | — (GitHub sends no webhook for a reaction) | The reactions on the connection's keyed comments |

**`pull_request.comment.created`** comes only from a signed [`issue_comment`](https://docs.github.com/en/webhooks/webhook-events-and-payloads#issue_comment)
delivery with action `created` whose issue is a pull request. A comment on a plain issue, an edit and a deletion emit
nothing. It carries `{ repository, prNumber, commentId, author, url }`, and its ID is `pull_request.comment.created:<comment id>`,
so the same comment delivered twice is one event. The App, or the repository's webhook, must subscribe to **Issue comment**
events.

**`pull_request.comment.reacted`** comes from `events.poll`. It reads the repositories the cursor names, as
`{ "repositories": { "<owner>/<name>": { "since": "<time>" | null } } }` beside the Events API's fields: a repository whose
`since` is null starts now. For each, it lists the comments updated in the last 14 days (`sort=updated`, each next page
asked for from the last update read, so a comment edited or deleted meanwhile moves no other past the read), keeps the
connection's own keyed comments posted in those 14 days on a pull request, reads every page of their reactions, and emits
each reaction given at or after `since`, `{ repository, prNumber, commentId, reaction, by }`, with the ID
`pull_request.comment.reacted:<comment id>:<reaction id>`. The next `since` is the newest reaction read, never later than
five minutes before the poll began, so a reaction given while the poll read is read by the next one, at the cost of some
events delivered twice, which their IDs make one. A poll that finds nothing answers the cursor it was given; one that
fails is refused whole. **Cost:** per poll, one GraphQL call for who the connection is; per repository, one call for the
repository, one per page of 100 recent comments, one per pull request a keyed comment with reactions is on, and one per such comment's
page of 100 reactions. When `events.poll` is given the repositories to ask about (`instances`), they replace the cursor's
list, and the cursor keeps only each one's `since`.

A `push` event carries the branch, the repository's default branch, the commits before and after it, and whether it was
forced or deleted the branch. A webhook delivery says all of that. The Events API keeps only the ref and the two commits,
so a poll reads each repository's default branch once, and compares the two commits of each push that has both: the push
is forced when the new commit doesn't contain the old one, or when GitHub can't compare them because the old commit is
gone. A push of a tag moves no branch and delivers nothing; `ping` and every other event are ignored. A GitHub App
connection receives `push` deliveries only when the App subscribes to push events.

A poll leaves out a push to a repository GitHub no longer answers for, deleted, renamed or no longer this connection's
to read (a 403 that names no rate limit), with a warning in the log, so it never holds back the events after it. A rate
limit or a 5xx fails the poll instead: its cursor stays where it was, and the next poll delivers what this one could not.

## Connecting an account

`src/connect` runs in the Jive extension, which needs one permission for it: `http://127.0.0.1:51739/*`, where GitHub
sends the browser back and where nothing listens. It opens GitHub's own sign-in page, and the person makes the one decision
there. It brings back GitHub's one-time code and never a token: the component exchanges the code, so the token first
exists sealed inside the component. The code is useless without the PKCE verifier sent with it.

One sign-in serves the eligible Jive organizations the account owns. Each organization has its own reach and grants.
Disconnecting an organization removes its access and grants. The shared credential remains sealed for the account.

The sign-in is the GitHub CLI's OAuth app, so **GitHub's page says "GitHub CLI", not Jive**, and:

- An account that already authorized the GitHub CLI isn't asked again. The sign-in always asks for GitHub's account
  picker, so choosing the account is the click.
- An organization's restriction on third-party OAuth apps doesn't apply to it, because it is GitHub's own app.
- Ending the GitHub CLI's authorization on GitHub's settings page ends this connection and every `gh` sign-in of that
  person. `connection.disconnect` detaches the requesting organization when the sign-in is shared.
- GitHub keeps ten tokens for each account, app and set of scopes. The connection's is in a set of its own, because
  `gh` also asks for `gist`.

Connect with it only an account whose owner knows it is Jive signing in.

Where GitHub gives an expiring OAuth access token, it lasts eight hours, and the component renews it with a refresh
token that works once and ends after six months without use.

## Account status and SSH key setup

`connection.forOrganization` answers each account's `status`: `SetupIncomplete` (with `missing: ["sshKey"]`), `Connected`, or `SignInExpired`.

For an individual GitHub account, the `sshKey` step registers the organization's SSH public key for authentication and commit signing. GitHub App installations skip personal SSH key setup.

When `connection.forOrganization` reports `canAutomate: true`, call `connection.startSetupStep({ connection, organization, step: "sshKey", sshPublicKey })`. If both entries already exist, setup completes immediately. Otherwise, show the owner the verification URL and user code in the returned `step`. Ask them to approve with the connected GitHub account.

While the result is `waiting`, wait at least `step.pollAfterMs` and call `connection.pollSetupStep` with the original arguments and the returned `requestId`. If the code expires or the owner declines, start a new request to try again.

The connector requests only `write:public_key` and `write:ssh_signing_key` for this approval. It checks the approving account ID, adds each missing entry under `Jive - <org>`, and verifies both entries with the standing sign-in. It requests revocation of the temporary token even if setup fails and never saves that token. The standing sign-in keeps its existing scopes.

For manual setup, follow these steps.

- Add the organization's SSH public key to the connected GitHub account at `https://github.com/settings/ssh/new` **twice**, titled `Jive - <org>` — once with Key type **Authentication Key** and once with Key type **Signing Key**.
- Calling `connection.completeSetupStep({ connection, organization, step: "sshKey", sshPublicKey })` verifies the live authenticated GitHub account (`GET /user`) and checks both `GET /users/{login}/keys` (Authentication Keys) and `GET /users/{login}/ssh_signing_keys` (Signing Keys). Using GitHub's public user-key endpoints preserves the existing `repo` and `read:org` OAuth scopes with no additional scopes required.
- If either key entry is missing, `completeSetupStep` refuses with a message naming which key type(s) are missing, the required title `Jive - <org>`, and `https://github.com/settings/ssh/new`, leaving the account `SetupIncomplete` until both are present.

A sign-in expires when GitHub answers a call with HTTP 401 ([GitHub's troubleshooting](https://docs.github.com/en/rest/using-the-rest-api/troubleshooting-the-rest-api)), or a renewal with `bad_refresh_token` ([refreshing tokens](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/refreshing-user-access-tokens)). `SignInExpired` outranks `SetupIncomplete`; the person signs in again to clear it. A missing permission (403 or 404), a rate limit (403 or 429), an outage or a timeout changes nothing. The status changes when a call finds out: nothing asks GitHub on a schedule.

## Migrate an existing connection

Both `jive-connector-git-host-github` and `jive-connector-static-site-host-github-pages` requested `repo` and
`read:org`. Either credential covers all three resource types. An organization server can import the sealed
credential through `connection.importSealed` with the same `CONNECTION_KEY`, the old system name (`github` or
`github-pages`), and the resource types to enable. Existing GitHub authorization can carry over without a new
sign-in. Bindings and grants move through the organization server's migration.

## Open questions

- Whether ending an access token also ends the refresh token it came with. GitHub's documentation doesn't say;
  `connection.disconnect` deletes both from the component.
- What GitHub shows after the account picker to an account that authorized the GitHub CLI for more scopes. Its
  documentation says no consent page; nobody has run it yet.

## Work on it

- `bun run codegen` regenerates `src/component/_generated` against a local Convex backend. Commit the result.
- `bun run jive:cicd:build` builds the package and checks it implements the contract; `bun run jive:cicd:audit` type-checks,
  tests, lints and format-checks it, checks the generated code, and pushes `example/convex` to a local backend.
- The tests use a fake GitHub and no account. `test/this-machine-only.ts` refuses any `fetch` that would leave the machine.
- [What may be absent is an `Option`](https://github.com/jive-sh/jive-abstract-connector#what-may-be-absent). What GitHub, a
  caller or a sealed credential has as null is read and written by the schema beside it, and `test/absence.test.ts` pins the
  exact text of each.
- A push to `main` publishes the version in `package.json`.
