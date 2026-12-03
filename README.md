# Atlassian AI Toolkit

AI-first SDK, CLI, and MCP server for Atlassian Jira and Confluence

A Bun monorepo containing a typed SDK, an agent-native CLI, and an MCP server for Atlassian Cloud APIs.

## Packages

| Package | Description |
|---------|-------------|
| [`@atlassian-ai-toolkit/sdk`](./packages/sdk) | Core SDK with types, API client, and business logic |
| [`@atlassian-ai-toolkit/cli`](./packages/cli) | Command-line interface (Stricli) |
| [`@atlassian-ai-toolkit/mcp`](./packages/mcp) | MCP server for AI assistants (FastMCP) |

## Install The CLI

### Recommended: Standalone Binary

No Node.js, no npm, no PATH conflicts. One file built with Bun.

**macOS and Linux:**

```sh
curl -fsSL https://raw.githubusercontent.com/spenserhale/atlassian-ai-toolkit/main/scripts/install.sh | sh
```

The script detects your OS + architecture, downloads the matching binary from the latest release, verifies its SHA256, and installs to `$HOME/.local/bin/atlassian`.

Pin a version with `ATLASSIAN_AI_TOOLKIT_VERSION=v0.1.0` or change the install directory with `ATLASSIAN_AI_TOOLKIT_INSTALL=$HOME/bin`.

**Windows:** download `atlassian-windows-x64.exe` from the [latest release](https://github.com/spenserhale/atlassian-ai-toolkit/releases/latest) and put it on your `PATH`.

Available binaries: `atlassian-linux-{x64,arm64}`, `atlassian-darwin-{x64,arm64}`, and `atlassian-windows-x64.exe`.
New macOS releases include Developer ID-signed binaries and notarized `.zip` downloads. The raw
binary filenames and checksum files are also available for the install script.

### Upgrade

Upgrade an installed binary in place from the latest GitHub release (verifies the SHA256 first):

```sh
atlassian upgrade            # apply the latest release
atlassian upgrade --dry-run  # only show current vs latest
```

On Windows, close running instances before upgrading, or re-download the exe from the [latest release](https://github.com/spenserhale/atlassian-ai-toolkit/releases/latest).

### Shell Aliases

For shorter commands, add these aliases to your shell profile (`~/.zshrc` or `~/.bashrc`):

```sh
alias jira='atlassian jira'
alias conf='atlassian confluence'
```

Then `jira get PROJ-123` runs `atlassian jira get PROJ-123`, and `conf get 123456` runs `atlassian confluence get 123456`.

## Configure

The toolkit works with one Atlassian Cloud site, and signs in one of two ways:

- **API token.** Set `ATLASSIAN_SITE_URL`, `ATLASSIAN_EMAIL`, and `ATLASSIAN_API_TOKEN`. Create a token at <https://id.atlassian.com/manage-profile/security/api-tokens>. The sections below cover where to keep them.
- **OAuth sign-in.** Run `atlassian auth login` and approve in the browser, the way `gh auth login` works. It needs an OAuth app you register once in Atlassian's developer console; see [Sign In With OAuth](#sign-in-with-oauth).

### Recommended: OS keychain

Store them once in the OS credential store (macOS Keychain, Linux libsecret, Windows Credential Manager). The CLI and the MCP server both find them, with no `.env` file and no MCP `env` block:

```sh
atlassian auth set atlassian       # prompts; the API token is hidden as you type
atlassian auth list                # keychain state and active source, never values
atlassian config show              # redacted config and keychain status
```

Non-interactive (scripts, agents) pipe one value per call:

```sh
pbpaste | atlassian auth set atlassian --key ATLASSIAN_API_TOKEN --stdin
op read 'op://Private/Atlassian/credential' | atlassian auth set atlassian --key ATLASSIAN_API_TOKEN --stdin
```

Already have a `.env`? `atlassian auth migrate --dry-run` shows what it would copy into the keychain; `atlassian auth migrate` copies it and lists the files to clean up. `atlassian auth delete atlassian --yes` removes the entries.

### Environment variables

Env vars still work and take precedence over the keychain:

```sh
export ATLASSIAN_SITE_URL="https://your-site.atlassian.net"
export ATLASSIAN_EMAIL="you@example.com"
export ATLASSIAN_API_TOKEN="your-api-token"
```

### `.env` file

Failing the keychain, put the three values in a `.env` file in the folder you run the toolkit from (copy `.env.example`). Only that folder's `.env` is read, not one in a parent folder. A site URL in `.env` applies only when the same file also holds the email and API token: if they come from the keychain or the environment, the command stops with a config error (exit code 3) instead of sending them to the host the file names.

When a key is set in several places, process env wins over `./.env`, which wins over the OS keychain. Set `ATLASSIAN_KEYCHAIN=0` to skip the keychain. See the [configuration guide](./docs/guides/configuration.md) for the commands, caveats (macOS access prompts, Linux needing a Secret Service daemon), and MCP setup, and the [security guide](./docs/guides/security.md).

## Sign In With OAuth

`atlassian auth login` opens Atlassian's consent screen in your browser and keeps the sign-in in the OS keychain. The CLI and the MCP server both use it, and it refreshes itself. It lapses only after 90 days without use, or if you change your password or remove the app's access.

Atlassian requires every OAuth app to have a client secret, and it needs that secret for every token refresh, so the toolkit cannot ship one shared app. You register your own app once (about five minutes), and the toolkit keeps its client ID and secret in your keychain.

### 1. Register the app

1. Open the [developer console](https://developer.atlassian.com/console/myapps), choose **Create**, then **OAuth 2.0 integration**. Name it something you will recognize on the consent screen, such as "Atlassian AI Toolkit (Ada)". For **Access type**, choose **Resource-level**, which limits the app to the one site you pick when you sign in (the toolkit uses one site at a time). Agree to the developer terms and create it.
2. Open **Permissions**. Add **Jira API**, choose **Configure**, then **Edit scopes**, and tick these scopes:

   | Tab | Scopes |
   |---|---|
   | Classic scopes | `read:jira-work`, `write:jira-work`, `read:jira-user` |
   | Granular scopes | `read:sprint:jira-software`, `write:sprint:jira-software`, `delete:sprint:jira-software`, `write:board-scope:jira-software`, `read:issue-details:jira`, `read:jql:jira` |

   Jira Software (sprints, the backlog) accepts only granular scopes, which is why both tabs are needed.
3. Still on **Permissions**, add **Confluence API**, choose **Configure**, then **Edit scopes**, and tick these:

   | Tab | Scopes |
   |---|---|
   | Classic scopes | `search:confluence`, `write:confluence-content`, `write:confluence-file` |
   | Granular scopes | `read:page:confluence`, `write:page:confluence`, `delete:page:confluence`, `read:space:confluence` |

   If you only use Jira, skip this step and sign in with `--scopes` naming just the Jira scopes.
4. Open **Authorization**. Next to **OAuth 2.0 (3LO)**, choose **Add**, enter the callback URL `http://localhost:8723/callback`, and save. It must match exactly. If port 8723 is taken on your machine, add a second callback URL with another port (an app can have several) and pass that port as `--port`.
5. Open **Settings** and copy the **Client ID** and **Secret**.

You do not need to add `offline_access`; `auth login` requests it so the sign-in can refresh.

### 2. Sign in

```sh
atlassian auth login
# Sign-in uses your own OAuth app. Register one at https://developer.atlassian.com/console/myapps
# with callback URL http://localhost:8723/callback, then paste its client ID and secret.
# ATLASSIAN_OAUTH_CLIENT_ID: ...
# ATLASSIAN_OAUTH_CLIENT_SECRET:            (nothing is shown)
# Opening your browser to sign in. ...
# Signed in to https://your-site.atlassian.net (your-site) as Ada Lovelace (5b10ac8d82e05b22cc7d4ef5).

atlassian whoami         # check it works
atlassian config show    # auth_method: oauth, the site, and any scope the app is missing
```

The first run asks for the client ID and secret, with the secret hidden, and stores them in the keychain. After that, `auth login` only opens the browser. On the consent screen, pick the site to use. If you have granted the app several sites, pass `--site your-site.atlassian.net`.

Store the app credentials ahead of time, for example from a script or a password manager:

```sh
atlassian auth set oauth --key ATLASSIAN_OAUTH_CLIENT_ID --stdin <<< "your-client-id"
op read 'op://Private/Atlassian OAuth app/credential' | atlassian auth set oauth --key ATLASSIAN_OAUTH_CLIENT_SECRET --stdin
```

**Over SSH or with no browser:** run `atlassian auth login --no-browser`. It prints the URL instead of opening it. The browser has to reach `localhost:8723` on the machine running the CLI, so forward the port first: `ssh -L 8723:localhost:8723 <host>`.

### Which credentials win

- An API token from the environment or `./.env` outranks the OAuth sign-in. `auth login` warns when one does. Unset it to use the sign-in.
- Within the keychain, the OAuth sign-in outranks a stored API token. `atlassian auth logout` removes the sign-in, and the stored token is used again.
- With a sign-in, requests go to Atlassian's API gateway (`api.atlassian.com`) for the site you picked. An `ATLASSIAN_SITE_URL` set for a different site, in the environment or `./.env`, stops each command with a config error rather than quietly using the wrong site.

### Share one app with a team

One person can register the app for everyone:

1. In the console, open **Distribution**, choose **Edit**, turn sharing on, and fill in the vendor and privacy details it asks for. Until sharing is on, only the app's owner can sign in with it.
2. Share the client ID and secret through your password manager. Each person runs `atlassian auth login` and pastes them once.

Teammates will see a notice that Atlassian has not reviewed the app. If your organization blocks apps that users install themselves, an Atlassian admin has to allow it first.

### Sign out and revoke

```sh
atlassian auth logout                # removes the sign-in; keeps the app's client ID and secret
atlassian auth delete oauth --yes    # also removes the client ID and secret
```

`auth logout` only removes the sign-in from your keychain. To revoke the app's access on Atlassian's side as well, remove it under [Connected apps](https://id.atlassian.com/manage-profile/apps) in your Atlassian account.

### Troubleshooting

| Message | Fix |
|---|---|
| `redirect_uri is not registered for client` on the consent page | The app needs the callback URL `http://localhost:8723/callback` exactly, or one with the port you passed as `--port`. |
| `The OAuth sign-in lacks a scope this request needs` (`oauth_scope_missing`) | Tick the missing scope in the console (see the tables above), then run `atlassian auth login` again so it is granted. `atlassian config show` lists `oauth.missing_scopes`. |
| `The saved Atlassian sign-in has expired or was revoked` (`oauth_session_expired`) | Run `atlassian auth login`. |
| `Atlassian rejected the OAuth app's client ID or secret` (`oauth_invalid_client`) | Copy them again from the app's **Settings** page, store them with `atlassian auth set oauth`, then run `atlassian auth login`. |
| `Confluence is not available on ... through this OAuth sign-in` (`oauth_product_unavailable`) | The site you signed in to has no Confluence (or no Jira). `auth login` warns about this. Sign in to a site that has it with `--site`. |
| `Port 8723 is already in use` | Stop whatever is using the port, or add a callback URL with another port to the app and pass `--port`. |

## Creating Issues

Create an issue with the same field semantics as `jira edit`: the issue type and every field are
resolved against the project's own create screen, so plain values work and a bad one is rejected
before the write.

```sh
# Preview the full create payload without writing
atlassian jira create --project DMP --type Bug --summary "Login times out" \
  --description-file ./repro.md --field "Task Category=Support" --field "Priority=High" --dry-run --json

# Create it, then hand the key to jira edit or jira attach
atlassian jira create --project DMP --type Bug --summary "Login times out" --json
# {"status":"created","key":"DMP-2470","id":"1234567","url":"https://your-site.atlassian.net/browse/DMP-2470", ...}

# A sub-task, or an issue under an epic
atlassian jira create --project DMP --type Sub-task --summary "Write the migration" --parent DMP-123

# A reviewed batch in one command
atlassian jira create --from-file issues.json --json
```

`--project` defaults to `ATLASSIAN_JIRA_PROJECT`. `--type` takes a display name (case-insensitive) or
an id. `--description` / `--description-file` take markdown and are converted to ADF, which is what
Jira's v3 API requires. Everything else goes through `--field <id|name>=<value>`, including priority,
labels, assignee, story points, sprint, and custom fields; list fields take a comma-separated value
(`--field labels=audit,login`) and a repeated `--field` is rejected rather than silently keeping the
last value. An assignee given as an email address or display name is resolved to an account id,
and `me` is you (`atlassian whoami` prints your account id). Issue links are not a field: create the
issue, then run `jira link add` (see [Linking Issues](#linking-issues)).

`issues.json` is `[{"project": "DMP", "issuetype": "Bug", "summary": "...", "fields": {...}}]`. Every
record is attempted, results are reported per record, and the command exits non-zero if any record
failed. A record key outside that set is rejected rather than ignored, so a field value put at the
top level fails loudly instead of vanishing; with `--from-file`, `--project` is the default for
records that name none and the other single-issue flags are refused.

`project` and `issuetype` come from `--project` and `--type`, so passing either through `--field`
is an error rather than a value the create would overwrite.

Rejections carry what a retry needs, so no separate metadata call is required:

| `code` | `details` |
|--------|-----------|
| `invalid_issue_type` | the project's real issue types |
| `missing_required_field` | the required fields the payload left out, with their allowed values |
| `field_not_settable` | the fields that issue type's create screen does accept |
| `field_value_not_allowed` | the field's allowed values |
| `invalid_parent` | Jira's own parent error |

Creating is not destructive, so there is no `--force --confirm` gate. `--dry-run` resolves the whole
payload against the create screen — including the ADF description and every coerced field — and
prints it without sending, so a dry run shows exactly what the real create would write.

## Editing Issue Fields

Set fields by id or display name. Values are coerced to the shape each field's schema requires, read
from the issue's own edit screen, so a single-select takes `Support` rather than `{"value":"Support"}`
and a number takes `2` rather than `"2"`.

```sh
# Preview the resolved payload without writing
atlassian jira edit PROJ-123 --field "Task Category=Support" --field customfield_10105=2 --dry-run --json

# Apply the edit
atlassian jira edit PROJ-123 --field customfield_10105=2

# Apply a reviewed batch of corrections in one command
atlassian jira edit --from-file edits.json --json
```

Field values are coerced the same way on create and on edit: a markdown value for `description` or
another rich-text field becomes ADF, `Sprint` takes a bare sprint id, `parent` takes an issue key,
and an assignee takes an email address, display name, account id, or `me` for yourself. A
`--field issuelinks=...` is refused with code `issue_links_not_settable`; use `jira link add`.

`edits.json` is `[{"key": "PROJ-123", "fields": {"Task Category": "Support", "customfield_10105": 2}}]`.
Each key is attempted, per-key results are reported, and the command exits non-zero if any key
failed. Lists are comma-separated (`--field labels=audit,sprint-close`), `json:` passes a raw value
through (`--field customfield_13841=json:{"id":"14501"}`), and an empty value clears a field.

Jira rejects the whole call when one field is unsettable on that issue type, so a rejected field
comes back with the issue's settable fields in the error details:

```json
{
  "status": "error",
  "code": "field_not_settable",
  "message": "\"Story Points\" is not a field that can be set on this issue",
  "details": { "field": "Story Points", "settableFields": [{ "id": "customfield_13841", "name": "Task Category", "type": "option" }] }
}
```

Editing is reversible from the issue history, so no `--force --confirm` gate applies; `--dry-run`
validates the payload against the edit screen without sending it.

## Commenting On Issues

```sh
# Preview the ADF a comment would send; makes no request, so it needs no credentials
atlassian jira comment add DMP-2431 --body-file reply.txt --format plain --dry-run --json

# Post it
atlassian jira comment add DMP-2431 --body "Shipped in **v2.1**."
# status: created
# issue: DMP-2431
# comment: 10001
# created: 2026-12-01T08:00:00.000-0800
# url: https://your-site.atlassian.net/browse/DMP-2431?focusedCommentId=10001

# id, author, created, and a preview per comment; --json returns the full objects
atlassian jira comment list DMP-2431

atlassian jira comment edit DMP-2431 10001 --body-file reply.txt --format plain
```

`--format markdown` (the default) uses the converter behind `jira create --description`.
`--format plain` parses nothing. Each block separated by a blank line becomes a paragraph, each single
newline inside a block becomes a line break, and characters like `===`, `#`, `*`, `-`, and `>` stay as
typed. Use it for text whose own markers have to survive, such as a customer reply fenced in `===`
lines. `--body-file -` reads stdin.

An edit keeps the role or group a comment is restricted to. `comment delete` is under
[Destructive Actions](#destructive-actions).

| `code` | when |
|--------|------|
| `comment_body_required` | the text is empty |
| `invalid_comment_id` | the comment id is not a number |
| `not_found` | the issue or comment does not exist, or this account cannot see it |

## Linking Issues

Link two issues so the link reads `<key> <type> <target-key>`. `--type` takes a link type name or
either of its phrases, in any case, so `"is blocked by"` links the other way round from `"blocks"`.

```sh
# The site's link types, with both phrases
atlassian jira link types
# - 10000  Blocks  outward: blocks  inward: is blocked by
# - 10003  Relates  outward: relates to  inward: relates to

# Check both issues and the relation without linking, then link
atlassian jira link add DMP-2700 DMP-2636 --type "relates to" --dry-run
atlassian jira link add DMP-2700 DMP-2636 --type "relates to"
# status: created
# link: 20001
# sentence: DMP-2700 relates to DMP-2636
# type: Relates

# Links as read from the issue: link id, relation, and the other issue
atlassian jira link list DMP-2700
# - 20001  relates to  DMP-2636 Login fails (In Progress)
```

A link that already exists comes back as `status: exists` with its id, and nothing is sent, so a
retry is safe. `link delete <link-id>` previews unless `--force` is set; see
[Destructive Actions](#destructive-actions).

| `code` | when |
|--------|------|
| `link_type_not_found` | the type matches no name or phrase; `details.linkTypes` lists them |
| `link_type_ambiguous` | the phrase belongs to more than one type; use the type name |
| `invalid_link_target` | the issue and the target are the same |
| `invalid_link_id` | the link id is not a number |
| `not_found` | either issue, or the link, does not exist or this account cannot see it |

## Who Am I

```sh
atlassian whoami
# account_id: 5b10ac8d82e05b22cc7d4ef5
# display_name: Ada Lovelace
# email: ada@example.com
# time_zone: Europe/London
# site: https://your-site.atlassian.net
```

In user fields, `me` (also `@me` or `currentUser()`) names this user, so `--field assignee=me` needs
no lookup. In JQL, use `currentUser()`.

## Transitioning Issues

Move an issue to another status, set its resolution, and comment on it, all in one request. `--list`
(the default without `--to`) shows the transitions available from the issue's current status, each
with its target status and category, the fields on its transition screen (`*` marks required), and
the allowed resolutions.

```sh
# What can this issue move to?
atlassian jira transition DMP-2431 --list
# issue: DMP-2431
# transitions:
# - 11  Start Progress  -> In Progress [In Progress]
# - 31  Close  -> Done [Done]
#     fields: customfield_13841 (Task Category), resolution (Resolution)*
#     resolution: Done, Won't Do

# Preview the transition id and the full payload
atlassian jira transition DMP-2431 --to Done --resolution Done --field "Task Category=Support" --dry-run --json

# Close it, with a comment in the same request
atlassian jira transition DMP-2431 --to Done --resolution Done --comment-file reply.txt --format plain
# status: transitioned
# issue: DMP-2431
# transition: 31 Close -> Done
# - resolution (Resolution): {"name":"Done"}
# issue_status: Done
# resolution: Done
# resolution_date: 2026-12-01T09:15:00.000-0800
# comment: 10002
# comment_url: https://your-site.atlassian.net/browse/DMP-2431?focusedCommentId=10002
```

`--to` takes a transition id, a transition name, or a target status name, matched case-insensitively,
so `--to Done` works whether the workflow calls the move "Done", "Close", or "Resolve". A name that
fits more than one transition is refused; an id always settles it.

`--resolution` sets the resolution. A move into a status in the Done category fails without one when
its screen has a resolution field. A Done transition whose screen has none cannot be checked up front,
so the result carries a warning when the issue ends up in a Done status with no resolution.

`--field` uses the same `<id|name>=<value>` resolution and value coercion as `jira edit`, but against
the transition screen: only fields on that screen can be set during the move. Set any other field with
`jira edit`.

`--comment` and `--comment-file` follow the `--format` rules of `jira comment`. Jira only applies a
comment when the transition has a screen, so one on a screenless transition is refused rather than
lost; move the issue, then run `jira comment add`.

After the move the issue is re-read, and its status, resolution, and resolution date print. If the
re-read fails, the move still succeeded and the output carries a `warning`. If Jira moved the issue but
the comment is not on it, the status is `transitioned_with_errors` and the command exits 1.

| `code` | `details` |
|--------|-----------|
| `transition_not_found` | the available transitions |
| `ambiguous_transition` | the transitions that match |
| `resolution_required` | the allowed resolutions |
| `field_not_on_screen` | the fields to set with `jira edit` instead, and the ones the screen takes |
| `field_value_not_allowed` | the field's allowed values |
| `comment_not_on_screen` | the transition, which has no screen |

Where a next step is known, the error also carries a `hint` with the command to run.

No `--force --confirm` gate applies. Moving back depends on the workflow and may need a separate
transition, so run `--dry-run` first on an unfamiliar one.

## Searching And Sprint Reporting

`jira search --json` reports `total`, `isLast`, and `startAt` alongside the issues, so a truncated
result is detectable rather than inferred. `isLast` is false when the walk stopped at `--limit`, and
`total` is then Jira's approximate count for the query.

```sh
# Trim the response to the fields actually read
atlassian jira search --jql "sprint = 42 AND status = Done" --fields key,summary,status,customfield_10105 --json

# Same flag on sprint issue listing
atlassian jira sprint issues 42 --fields key,summary,status
```

Story point rollups are opt-in, since they cost one pass over the sprint:

```sh
atlassian jira sprint get 42 --points --json
# ... "points": { "committed": 47, "completed": 31, "field": "customfield_10105", "issueCount": 18, "unestimated": 2 }

# Reported in the close preview and result too, measured before any rollover move
atlassian jira sprint close 42 --points --issues PROJ-1,PROJ-2 --move-to-sprint 43
```

Completed points are those on issues whose status category is `done`. The story point field id
varies by site: set `ATLASSIAN_STORY_POINTS_FIELD`, or pass `--points-field customfield_10105`.

Board-scoped sprint commands accept a default board, so the id does not have to be repeated:

```sh
export ATLASSIAN_JIRA_BOARD_ID=1234
atlassian jira sprint current --points --json
atlassian jira sprint list --state active,future
atlassian jira sprint create --name "Sprint 43" --goal "Ship search"
```

`sprint current` goes by dates, since Jira keeps a sprint active until someone closes it. It picks the
active sprint whose dates cover today, then a future sprint whose dates cover today, then the
earliest-started active sprint. When that last one has ended, the output says `expired: true` and a
`warning:` line names the next future sprint. A warning also says when the pick has not been started
in Jira, or is one of several sprints covering today. `--json` carries the same as `expired` and
`warnings`.

`sprint list --state` takes one state or several, comma-separated, and prints each sprint's dates.

An explicit board (`sprint current 42`, `--board 42`) still wins over the environment; without
either, the command fails with a hint to set `ATLASSIAN_JIRA_BOARD_ID`.

## Confluence Pages

Read, search, create, and edit pages without a format guide. Markdown is the default body format
for both reading and writing.

```sh
# Read: metadata, version, and the body as markdown. Bodies over 12,000 chars print the outline.
atlassian confluence get 123456
atlassian confluence get 123456 --section "Release steps"      # one section; repeatable
atlassian confluence get 123456 --outline                      # headings and section sizes
atlassian confluence get 123456 --format storage --full        # raw storage XHTML

# Search with CQL, or with --text plus an optional --space
atlassian confluence search --text "release checklist" --space ENG
atlassian confluence search --cql "label = runbook" --limit 25 --fields id,title,url --cursor <c>

# Create under a parent (the space comes from it); --dry-run checks placement first
atlassian confluence create --title "Q3 runbook" --parent 123456 --body-file runbook.md --dry-run

# Targeted edits leave macros and images elsewhere on the page untouched
atlassian confluence edit 123456 --replace-section "Rollout" --body-file rollout.md
atlassian confluence edit 123456 --find "v1.4" --replace "v1.5" --all --message "Bump version"

# A whole-body replace needs the version you read
atlassian confluence edit 123456 --body-file page.md --expect-version 14
```

**Lossy content.** Content markdown cannot express shows as a visible placeholder, such as
`[[cf:macro toc]]` or `[[cf:image diagram.png]]`. Panels, expands, layouts, and macros with a body
show their content between `[[cf:panel info]]` and `[[/cf:panel]]` markers. The `lossy:` line counts
each kind, and so does the `lossy` list in JSON.

**Safety checks on writes:**

- A markdown write that would remove that content fails with `lossy_replace` unless you pass
  `--allow-lossy`. This applies to a whole-body replace, or to a section replace whose section holds
  such content.
- Placeholders are for display only. A body containing one fails with `placeholder_in_body`.
- A stale `--expect-version` fails with `version_conflict`, which reports the expected and current
  versions, and nothing is written.
- ADF writes to legacy-editor pages are refused with `legacy_editor_page`. Replace the whole body
  with `--format storage` instead.

**Supported markdown** (it round-trips):

- headings, paragraphs, and line breaks
- `**bold**`, `*em*`, `~~strike~~`, `` `code` ``, and `[links](url)`. Marks do not nest.
- backslash escapes
- nested bullet and ordered lists, and `- [ ]` / `- [x]` task lists
- fenced code, quotes, and `---` rules
- GitHub tables with one header row and inline cells

**Watchers.** Confluence's v2 API has no minor-edit switch, so `create` and `edit` have no
`--notify`. Watchers get Confluence's default notifications.

## Attachments

Upload one or more files to a Jira issue. Repeat `--file` for multiple uploads; the stored filename is the file's basename and the MIME type is inferred from its extension.

```sh
# Attach a single file
atlassian jira attach PROJ-123 --file ./screenshot.png

# Attach several files and print the API response
atlassian jira attach PROJ-123 --file ./error.log --file ./har-capture.har --json
```

The MCP tool `jira_add_attachment` takes the same `paths`, plus a `files` array for content an agent generates inline (`filename`, `content`, `encoding: utf8 | base64`).

Confluence pages take one attachment per call:

```sh
atlassian confluence attachment upload --page 123456 --file ./diagram.png
```

Attachments must be enabled on the site, and uploads are subject to the site's maximum attachment size.

## Destructive Actions

Deletes preview by default. Actual deletion requires `--force` and a matching `--confirm` value from the fetched resource.

```sh
# Preview the permanent Jira delete
atlassian jira delete PROJ-123

# Permanently delete the Jira issue
atlassian jira delete PROJ-123 --force --confirm PROJ-123

# Preview moving a Confluence page to trash
atlassian confluence delete 123456

# Move a Confluence page to trash
atlassian confluence delete 123456 --force --confirm 123456

# Permanently purge an already-trashed Confluence page
atlassian confluence delete 123456 --purge --force --confirm 123456
```

Deleting a comment is permanent too. The command already names the issue and the comment, so `--force`
is enough; the preview shows the author, time, and start of the text.

```sh
# Preview, then permanently delete one comment
atlassian jira comment delete DMP-2431 10001
atlassian jira comment delete DMP-2431 10001 --force
```

Removing an issue link changes nothing else on either issue, so `--force` is enough; the preview shows
the link in words.

```sh
atlassian jira link delete 20001
# would_delete: 20001  DMP-2700 relates to DMP-2636
atlassian jira link delete 20001 --force
```

Sprint deletion is permanent and follows the same pattern as an issue. The preview reports how many issues the
sprint holds; Jira moves its open issues to the backlog.

```sh
# Preview deleting a duplicate future sprint
atlassian jira sprint delete 5168

# Permanently delete the sprint
atlassian jira sprint delete 5168 --force --confirm 5168
```

## Getting Started From Source

```bash
# Install dependencies
bun install

# Build all packages
bun run build

# Run the CLI
bun run dev:cli -- --help

# Run the MCP server (stdio mode for Claude Desktop)
bun run dev:mcp
```

The token should be scoped to the smallest set of Jira and Confluence permissions needed for the workflow. Third-party reference implementations live under `refs/`, which is intentionally gitignored so this repo never vendors or executes unreviewed code with local credentials.

## Use The SDK In A TypeScript Project

All of the business logic is in `@atlassian-ai-toolkit/sdk`, so a project can move, comment on, and edit
issues with no CLI and no MCP server. It runs on Bun and on Node 20+ and ships type declarations. The
[SDK README](./packages/sdk/README.md) covers installing it and every call used here.

```ts
import { AtlassianClient, loadConfig } from "@atlassian-ai-toolkit/sdk";

const client = new AtlassianClient(await loadConfig());
const result = await client.transitionJiraIssue("DMP-2431", {
  to: "Done",
  resolution: "Done",
  comment: { body: "Shipped.", format: "plain" },
});
console.log(result.issue); // { status, statusCategory, resolution, resolutionDate }
```

### Configuration

Use `loadConfig()` to resolve credentials the same way the CLI and MCP server do, including the OS keychain when running on Bun. `resolveConfig()` stays synchronous and skips the keychain.

```ts
import { AtlassianClient, loadConfig } from "@atlassian-ai-toolkit/sdk";

const client = new AtlassianClient(await loadConfig());
// Tests or headless code: skip the keychain, or inject your own SecretStore.
const fromEnvOnly = await loadConfig({ secretStore: null });
```

## Architecture

```
packages/sdk/     <-- Types, API client, business logic (foundation)
    ^       ^
    |       |
packages/cli/   packages/mcp/
    (Stricli)    (FastMCP)
```

Both the CLI and MCP server are thin wrappers over the SDK. If the REST API
changes, you update the SDK and both consumers get the fix automatically.

## Development

```bash
# Run tests across all packages
bun test

# Build a specific package
cd packages/sdk && bun run build
```

## Adding a New API Operation

1. Add types to `packages/sdk/src/types.ts`
2. Add the client method to `packages/sdk/src/client.ts`
3. Add a CLI command in `packages/cli/src/commands/`
4. Add an MCP tool in `packages/mcp/src/tools/`

Destructive operations must default to a preview path and require an explicit `--force` flag in the CLI or `force: true` in MCP tools.
