# jive-connector-github

Connect one GitHub account to [Jive](https://jive.sh) to use its organizations, repositories, and GitHub Pages sites.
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

The [git-host provider](https://github.com/jive-sh/jive-abstract-resource-provider-git-host) defines the organization
and repository functions. The [static-site-host provider](https://github.com/jive-sh/jive-abstract-resource-provider-static-site-host)
defines the site functions. [jive-abstract-connector](https://github.com/jive-sh/jive-abstract-connector) seals
credentials and checks each call's grant.

## Install it

Import `githubIdentity` from the package root for the system, display name, and available connect hosts. The browser extension uses the OAuth redirect. The app uses device authorization.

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
[GitHub OAuth scopes](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/scopes-for-oauth-apps).
An owner can separately opt in to [organization SSH keys](#organization-ssh-keys) during device sign-in.
The connector ends any token whose granted scopes differ from the request.

| Provider | Resource type | GitHub scope |
| --- | --- | --- |
| `git-host` | `organization` | `read:org` reads organization and team memberships and organization projects. |
| `git-host` | `repository` | `repo` covers reading, provisioning and modifying public and private repositories. |
| `static-site-host` | `site` | `repo` covers managing Pages settings and writing to the repository's publishing branch. |

Use `connection.request({ requested, replacing })` to preview the warning. Each entry in `requested` names a
`provider` and `resourceType`. Pass the existing connection ID and organization in `replacing` to see which
enabled resource types the replacement sign-in will drop. For example, selecting only sites drops repository
operations even though both use `repo`.

A workflow that reads a repository and publishes its Pages site declares two named resources, a `repository`
with `read` and a `site` with `publish`. The workflow's Jive organization binds each name to the corresponding
instance on its own GitHub connector. A member's grant controls what that person can do. For CI, the organization
verifies the calling job and checks what its repository may do on the target resource.

| | What it does at GitHub | Permission |
| --- | --- | --- |
| `repositories.create` | Creates the repository, names its default branch, and protects that branch | `provision` |
| `repositories.get` | Reads one repository and its default branch protection under a name grant or an exact [pinned read grant](#pinned-repository-reads) | `read` |
| `repositories.list` | Lists repositories and their default branch protection within the connection's reach | `read` on every repository |
| `repositories.archiveLink` | Answers the address a ref's source downloads from, good for five minutes when the repository is private. For an immutable read grant, pass `pin: { repositoryImmutableId, ownerImmutableId }` and a full commit SHA in `ref`. | `read` |
| `repositories.checkRuns` | Answers every check run GitHub [lists for a branch, tag or whole commit hash](https://docs.github.com/en/rest/checks/runs#list-check-runs-for-a-git-reference), with GitHub's default filter, `latest`: each run's `name`, `status`, `conclusion`, and its output's `title` and `summary`. A ref GitHub has no commit for is missing. For an immutable read grant, pass `pin: { repositoryImmutableId, ownerImmutableId }`. | `read` |
| `repositories.commitSource` | Appends one commit of whole files to the default branch, only while that branch's head is still `expectedHead` (`conflict` otherwise) and only for the repository and owner GitHub ids the grant pins | `write-source`, pinned |
| `repositories.update` | Renames it, changes its visibility, protects its default branch | `administer` |
| `repositories.remove` | Nothing: answers `personNeeded` with its settings page. Deleting needs a scope no connection asks for | `administer` |
| `organizations.get`, `list` | Reads the organizations the account belongs to | `read` |
| `organizations.create`, `remove` | Nothing: answers `personNeeded` with GitHub's page. GitHub creates organizations only in a browser | `administer` |
| `sites.provision` | Ensures the bound Pages site exists, preserving existing settings and files | `administer` |
| `sites.create`, `update`, `remove` | Sets up a Pages site from `gh-pages`, changes its domain, or removes the site | `administer` |
| `sites.list` | Lists Pages sites for a GitHub owner | `administer` |
| `sites.get`, `publish`, `publication` | Reads the site, publishes a gzipped tar archive to `gh-pages`, or checks the build status | `publish` |
| `connection.issue` | Refuses. GitHub can't make a narrower token from this sign-in, and the connection's own token is given to nobody | |

**A protected default branch** refuses force pushes and deletion to everyone, administrators included. It is a
repository ruleset with nobody on its bypass list, which adds to the rules a repository already has. GitHub's free
organization plan doesn't protect a private repository, so creating one there is refused before anything is created.

**Provisioning** takes only the connection, caller and site ID. For a missing site the connector requests
GitHub Actions as the publishing source without selecting a branch or starting a deployment. It refuses
redirects and never falls back to branch publishing. `ready` means the site exists. The connector reports
a revision only for a site served from the root of `gh-pages`.

**A Pages publication** requires the site to serve the root of `gh-pages` and writes one commit to that branch. The archive must contain
`index.html` and `.nojekyll` at its root. A site's custom domain must match the archive's `CNAME`. The connector
accepts at most 20 MiB compressed, 100 MiB unpacked, 8 MiB per file, and 5,000 files. If the branch moves during
publication, its newer contents are preserved.

**An id is `owner/name`, and GitHub ignores its case.** Each repository result includes GitHub's numeric repository
ID as `immutableId`. `repositories.get` returns `missing` for a 404, which can mean the [connected account can't see a
private repository](https://docs.github.com/en/rest/using-the-rest-api/troubleshooting-the-rest-api#404-not-found-for-an-existing-resource).
For a lookup by name, it also returns `missing` for an old name when GitHub sends a 301 to the exact
`/repositories/{numeric_id}` URL on the configured GitHub API. It never follows redirects. Any other 3xx response produces `refused` without a code.
When choosing among connections, treat that result as an incomplete lookup.

Operations that rely on a name alone require a name grant. The verified Pages deploy route uses a separate exact repository grant
for `sites.publish` and `sites.publication`. Before each request, those calls check that GitHub's repository ID,
owner ID and names still match the signed deploy. Each request then addresses Pages and Git Data by that owner and
name, never by the numeric ID, and redirects aren't followed. A repository moved to another owner therefore makes the
call fail, because GitHub answers its old address with a redirect, while a numeric ID would follow it to the new
owner. The ordinary Pages administration
and read operations still use name grants.

**Check runs are read page by page at the repository's owner and name.** GitHub answers at most 100 runs a page. Its
`Link` header names the next page by the repository's numeric ID, so the connector asks for each page at the owner and
name instead. GitHub counts the runs again for each page, so runs that start while the pages are read make them repeat
or skip runs. The connector refuses such a listing rather than answer part of the runs, and refuses a ref with more
than 5,000. Under a name grant, a renamed repository's old name is missing. Under a grant pinned to the
repository's ID, the call first checks that GitHub's repository ID, owner ID, owner and name still match the pin and the
id. When they don't, it answers missing, as `repositories.archiveLink` does. It also answers missing when the repository
moves before its pages are read, because GitHub then answers the old owner and name with a redirect, which isn't
followed.

### Pinned repository reads

Call `repositories.get` with the usual `connection`, `caller` and `id: "acme/site"`. If the caller's only matching
`read` grant pins `acme/site` to GitHub repository ID `1000`, the connector reads `/repositories/1000` and checks
branch protection under that same ID. It checks the connected account, grant and reach, and verifies GitHub's
read permission, repository ID, owner and name before and after reading protection. A successful call returns
the usual `found` result, including `immutableId`, `ownerImmutableId` and `protected`.

If another repository takes the name, the old grant returns `missing`. The connector returns `refused` for a
redirect from the numbered lookup, ambiguous pins or an unavailable live grant check. It never tries the name as a
fallback. A separate matching unpinned grant still permits lookup by name. A pin alone cannot list repositories
or authorize changes by name.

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

Where GitHub gives an expiring token, it lasts eight hours, and the component renews it with a refresh token that
works once and ends after six months without use.

### Organization SSH keys

In an app with the proposed Git host integration, a current Jive organization owner can select **Repositories**
and **Allow Jive to read and add SSH authentication and signing keys on my GitHub account**. Check which account
GitHub shows before approving the device code. GitHub calls the OAuth app **GitHub CLI**. This choice adds
`write:public_key` and `write:ssh_signing_key` to the request. Leaving the choice unchecked, selecting every
resource, or importing an existing connection never asks for those permissions on its own.

When the owner opts in, the connector checks the same Jive organization public key separately for
[SSH authentication and commit signing](https://docs.github.com/en/authentication/connecting-to-github-with-ssh/adding-a-new-ssh-key-to-your-github-account#adding-a-new-ssh-key-to-your-account).
Each new entry uses the title `Jive - <org>`, where `<org>` is the Jive organization name on the authorized
connection. For example, both entries for `acme` are titled `Jive - acme`, whatever the GitHub login or repository
owner. The connector adds only missing entries and keeps existing titles. It never moves a key between accounts.

An account can connect even if GitHub refuses a key. A conflict or incomplete registration leaves that connection
unavailable for Git over SSH and Git signing. Check the account and reconnect with consent to retry. Jive checks
both key lists on the selected account at each use. Registration grants no repository or signing permission.

For installers, the package root exports `githubGitHost` for the consent choice and `gitHubConnectionHooks` for
the provider implementation. Use the mounted component's protected `connection.commitIdentity` to get the connected
account's public GitHub name and email under a current repository read grant. If either is unavailable, the
connector withholds the author. The organization supplies the authenticated caller, repository and owner IDs,
and its own key lookup. Keep these hooks outside public resource dispatch.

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
- `bun run jive:cicd:build` builds the package and checks it implements the contract; `bun run jive:cicd:audit` pushes
  `example/convex` to a local backend and runs the tests, which use a fake GitHub and no account.
- A push to `main` publishes the version in `package.json`.
