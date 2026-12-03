# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html). Releases before 0.9.0 are described in their GitHub releases and commit history.

## [Unreleased]

## [0.15.0] - 2026-12-03

### Added

- `atlassian auth login` signs in through the browser with an OAuth 2.0 (3LO) app you register in Atlassian's developer console, and `atlassian auth logout` removes the sign-in. The sign-in lives in the OS keychain, refreshes itself, and is shared by the CLI and the MCP server. Requests then go through `api.atlassian.com`. The README's new "Sign In With OAuth" section covers registering the app, its scopes, team sharing, SSH (`--no-browser`), and revoking access.
- The `oauth` credential resource (`ATLASSIAN_OAUTH_CLIENT_ID`, `ATLASSIAN_OAUTH_CLIENT_SECRET`) for `auth set`, `auth list`, and `auth delete`.
- `config show` and the MCP tool `atlassian_config_status` report `auth_method`, and the sign-in's site, token expiry, and scopes the app is missing.
- OAuth failures carry their own error codes with a next step: `oauth_session_expired`, `oauth_scope_missing`, `oauth_invalid_client`, `oauth_signed_out`, and others. On a site without Confluence (or Jira), calls fail with `oauth_product_unavailable`, and `auth login` warns about it up front (`missing_products`).
- SDK: `AtlassianClient` takes `{ siteUrl, oauth: { cloudId, tokens } }` as well as an email and API token, and the OAuth helpers are exported (`buildAuthorizeUrl`, `exchangeAtlassianOAuthCode`, `AtlassianOAuthSessionManager`, and more).

### Fixed

- An error from Atlassian's API gateway, which sends a numeric `code`, now reports the gateway's message instead of `HTTP 401`.

## [0.14.1] - 2026-12-03

### Changed

- The Apple silicon and Intel macOS binaries are now Developer ID signed and notarized. Existing standalone installs can update with `atlassian upgrade`.

## [0.14.0] - 2026-12-02

### Added

- `jira link add|list|delete|types` and the MCP tools `jira_add_issue_link`, `jira_list_issue_links`, `jira_delete_issue_link`, and `jira_list_issue_link_types`. `--type` takes a link type name or either of its phrases (`"relates to"`, `"blocks"`, `"is blocked by"`), and a phrase links in its own direction. A link that already exists is reported as `exists` and nothing is sent. Deleting previews unless `--force` is set (MCP: `force` plus a matching `confirm`).
- `atlassian whoami` and the MCP tool `atlassian_get_current_user` return the signed-in user's account id, name, email, time zone, and site.
- `me` (also `@me` and `currentUser()`) in a user field, such as `--field assignee=me`, is the signed-in user. Before, it searched for users named "me".
- `jira sprint list --state` and the MCP `state` parameter take several states, such as `active,future`.

### Changed

- `jira sprint current` picks the sprint whose dates cover today. Before, it took the earliest-started active sprint, which could be one that ended weeks ago but was never closed. It now picks the active sprint covering today, then a future sprint covering today, then the earliest-started active sprint. The result carries `expired`, and `warnings` say when the pick has ended, has not been started, or is one of several. `getCurrentJiraSprint` returns `JiraCurrentSprint`, which extends `JiraSprint`.
- Sprint output prints start and end dates.
- `--field issuelinks=...` (and the same field in MCP and SDK edits, creates, and transitions) is refused with code `issue_links_not_settable` and a hint to use `jira link add`. Before, the raw text was sent and Jira did not create a link.
- An ambiguous user name hints at `me` and at passing an account id.

### Fixed

- An empty field value (`--field assignee=`) clears the field, as the README says. Before, a user field sent `{"accountId": ""}`, which Jira rejects, and a number field was set to 0.

## [0.13.0] - 2026-12-02

### Security

- Standalone binaries no longer load `bunfig.toml` from the directory they run in. A `preload` entry there could run code.
- **A `.env` file can no longer send credentials it did not supply to another host.** `ATLASSIAN_SITE_URL` from `.env` is used only when the same file also supplies `ATLASSIAN_EMAIL` and `ATLASSIAN_API_TOKEN`. When either comes from the OS keychain, the environment, or an explicit SDK argument, the CLI and MCP server stop with a config error (exit code 3) before any request, naming the file, the host, and where each credential came from. Under `bun run`, the host is left out when Bun rewrote the value while loading the file, since `$VAR` there can copy an exported secret into it. Before, a `.env` in the working folder or any parent folder could point a keychain token at its own server.
- Standalone binaries no longer let Bun load `.env` files into the process environment, so a `.env` cannot set `HTTPS_PROXY`, `NODE_TLS_REJECT_UNAUTHORIZED`, or similar runtime settings for them. Export those instead.
- Only the toolkit's own `ATLASSIAN_*` keys are taken from `.env`.
- Under `bun run`, a site URL that one of the working folder's dotenv files sets counts as that file's even when it is also exported, since Bun has already loaded the file into the environment and may read its quoting or `$VAR` references differently. Start Bun with `--no-env-file` to use an exported one there. The standalone binary and Node always treat an exported value as exported.

### Changed

- **Breaking: a `.env` in a parent folder is no longer read.** Only `.env` in the current working directory is. Run from the folder that holds it, export the variables, or move the credentials to the OS keychain with `atlassian auth set atlassian`.
- A missing credential is now a config error that names every missing key, exits 3 instead of 1, and recommends the OS keychain first. In the SDK it is `AtlassianMissingCredentialsError`, a subclass of `AtlassianConfigError`, in place of a validation error.
- `jira get`, `jira search`, `jira delete`, `jira attach`, `jira sprint`, `confluence delete`, and `confluence attachment` exit 3 on a config error, and print its hint, like the other commands. They exited 1.
- `config show` and the MCP `atlassian_config_status` tool report a refused `.env` site URL as `configured: false`, with the reason in `error` and `hint`.
- `.env` values may be wrapped in backticks, and lines may be separated by a bare carriage return, as Bun's own parser allows.
- The `Binaries` workflow pins Bun 1.3.14, like the `Release` workflow, and both run `scripts/check-binary-isolation.sh` on the Linux x64 binary.

## [0.12.0] - 2026-12-01

### Added

- **`atlassian jira comment add|list|edit|delete`:**
  - `add` and `edit` take `--body` or `--body-file` (`-` reads stdin), and print the comment's id, created or updated time, and link. `--dry-run` prints the ADF payload; for `add` it makes no request.
  - `--format plain` skips markdown parsing. A blank line ends a paragraph, a newline is a line break, and characters such as `===`, `#`, `*`, `-`, and `>` stay as typed.
  - `list` prints the id, author, created time, and a preview. `--json` returns the full objects.
  - `edit` keeps the role or group a comment is restricted to.
  - `delete` previews by default and needs `--force`.
  - Errors: `comment_body_required` and `invalid_comment_id`.
- **`atlassian jira transition`:**
  - `--resolution` sets the resolution. A move into a Done status fails with `resolution_required`, and lists the allowed values, when the screen has a resolution and none is given.
  - `--comment` and `--comment-file` post a comment in the same request, with the same `--format`. A transition without a screen fails with `comment_not_on_screen`, since Jira would drop the comment. If Jira moves the issue but the comment is not on it, the status is `transitioned_with_errors` and the exit code is 1.
  - After a move, the issue is re-read and its status, resolution, and resolution date are reported, with a warning for a Done status that has no resolution.
  - `--list`, which is still the default without `--to`. Each screen field now says whether it is required, and a resolution lists its allowed values.
  - `--dry-run` reports the full payload.
- MCP tools `jira_list_comments`, `jira_add_comment`, `jira_edit_comment`, and `jira_delete_comment`. `jira_transition_issue` gains `resolution`, `comment`, and `commentFormat`.
- **The SDK installs into other TypeScript projects**, with no CLI or MCP server. It ships built ESM with type declarations and runs on Bun and Node 20+. Before, it shipped only its source, which Node refuses to load from `node_modules`. See `packages/sdk/README.md`.
- SDK:
  - `listJiraComments()`, `getJiraComment()`, `addJiraComment()`, `editJiraComment()`, and `deleteJiraComment()`;
  - `plainTextToAdf()`, `adfToPlainText()`, `previewJiraComment()`, `buildJiraCommentPayload()`, `buildJiraTransitionPayload()`, `jiraCommentText()`, and `summarizeJiraComment()`;
  - `getJiraIssue()` takes `fields`.
- CLI and MCP errors for `resolution_required`, `field_not_on_screen`, and `comment_not_on_screen` carry a `hint` naming the command or tool to use next.

### Changed

- **`jira transition` error codes, which breaks callers that match on the 0.11.0 ones:** `transition_not_available` is now `transition_not_found`, `transition_ambiguous` is now `ambiguous_transition`, and a field off the transition screen fails with `field_not_on_screen` instead of `field_not_settable`. That error names every such field at once.
- **`jira transition --to`** refuses a name that is one transition's name and another's target status. 0.11.0 picked the transition with the name. An id still settles it.
- `jira transition` exits 2, not 1, when flags contradict each other or need `--to`.

### Fixed

- A table directly under a list is no longer put inside the list's last item in markdown written to Jira or Confluence. Neither is a block that follows a blank line with a single stray space before it.
- An error whose reason is only in Jira's field error map now carries it as the message, instead of an empty one.

## [0.11.0] - 2026-11-23

### Added

- `atlassian jira transition <KEY>` lists the transitions available from an issue's current status, with each one's target status and transition screen fields. `--to <id|name|status>` moves the issue; `--field <id|name>=<value>` fills transition screen fields (for example `resolution=Done`) with the same resolution and coercion as `jira edit`. Supports `--dry-run` and `--json`. A `--to` that matches no available transition fails with `transition_not_available` and lists the valid ones.
- MCP tools `jira_list_transitions` and `jira_transition_issue`.
- MCP tool errors from the SDK now carry the error `code` and `details` as `structuredContent`, so clients get the valid transitions, settable fields, and similar recovery data as data rather than prose.
- SDK: `listJiraIssueTransitions()`, `transitionJiraIssue()`, `resolveJiraTransition()`, and `summarizeJiraTransition()`.
- **`atlassian confluence get` returns the page body.** Markdown is the default, with `--format storage|adf` as alternatives. Every read includes the version number.
  - **Size guard:** bodies over 12,000 characters print the outline with section sizes, plus a hint. `--full` turns it off.
  - **Section reads:** `--outline` and `--section` (by heading, `Parent > Child` path, or path with `[n]`) return part of a page. `--meta` returns no body, and `--draft` reads the unpublished draft.
  - **Lossy content:** content markdown cannot express shows as a visible `[[cf:...]]` placeholder and is counted in `lossy`.
- **`atlassian confluence search`:**
  - `--cql`, or `--text` with `--space` and `--type`.
  - `--limit` (default 10) and cursor paging, with an `isLast` / `nextCursor` envelope.
  - `--fields` (`id`, `title`, `space`, `type`, `modified`, `excerpt`, `url`, `version`, `ancestors`, `status`).
  - `--excerpt none|short|full`. `short` is 90 characters with highlight markers removed.
- **`atlassian confluence create`:**
  - `--parent` (the space comes from the parent) or `--space`.
  - A markdown, storage, or ADF body, plus `--draft` and `--label`.
  - `--dry-run` shows the space, the ancestor path, and the body size.
  - Errors: `title_exists`, `parent_not_found`, `space_not_found`, `permission_denied`, and `body_too_large`.
- **`atlassian confluence edit`:**
  - **Targeted edits** leave the rest of the stored page untouched, macros and images included: `--replace-section`, `--append`, `--prepend`, `--find` / `--replace` (with `--all`), and `--title`.
  - **Whole-body replace** requires `--expect-version`.
  - **Errors:**
    - `version_conflict`, `approval_required`, and `write_outcome_unknown`;
    - `lossy_replace` (unless `--allow-lossy`), `placeholder_in_body`, and `legacy_editor_page`;
    - `section_not_found`, `section_ambiguous`, `no_match`, and `multiple_matches`.
  - **Retry:** a targeted edit other than a section replace retries once when the page changed during the write.
  - **Drafts:** the output warns when an unpublished draft exists.
- MCP tools `confluence_search`, `confluence_create_page`, and `confluence_edit_page`. `confluence_get_page` gains the read options.
- SDK:
  - page methods: `getConfluencePageContent()`, `searchConfluence()`, `createConfluencePage()`, `editConfluencePage()`;
  - `adfToMarkdown()` with `lossy` reporting, plus section helpers;
  - pure edit operations on ADF.
- `markdownToAdf` gains backslash escapes, task lists, and GitHub tables, so `jira create` and `jira edit` gain them too.

### Changed

- **Errors:** CLI errors share one serializer, so `--json` errors carry `details` and `hint` together. Config errors still exit 3.
- **Backslash escapes:** in markdown written to Jira, a backslash before punctuation is now an escape, as CommonMark specifies.
- **Code fences:** a fenced code block closes only on a fence at least as long as the opening one.
- **`confluence get`:** it no longer prints only id, title, and status. It prints the full header and the body.

## [0.10.0] - 2026-11-17

### Fixed

- `markdownToAdf` no longer nests a paragraph that follows a list, after a blank line, inside the list's last item. Later paragraphs, including bold label lines, were swallowed the same way until a heading, rule, code fence, quote, or different list type. This affected every rich-text field written from markdown: `jira create`/`jira edit` (including `--from-file`) and the `jira_create_issue`/`jira_edit_issue` MCP tools.

## [0.9.0] - 2026-11-09

### Added

- OS keychain credential storage via `Bun.secrets` (macOS Keychain, Linux libsecret, Windows Credential Manager) under service `atlassian-ai-toolkit`, one entry per env var (`ATLASSIAN_SITE_URL`, `ATLASSIAN_EMAIL`, `ATLASSIAN_API_TOKEN`). Precedence is process env > nearest `.env` > keychain. The keychain is only read for credentials no other source supplied, and `ATLASSIAN_KEYCHAIN=0` turns the lookup off.
- `atlassian auth set|list|delete|migrate`:
  - `set` stores credentials from a prompt (the token is hidden) or `--stdin`.
  - `list` shows keychain state and the active source, never values.
  - `delete` requires `--yes`.
  - `migrate` copies `.env` credentials into the keychain without editing files.
  - Every command that changes the keychain supports `--dry-run`.
  - Exit codes are 2 for usage errors and 3 for an unreachable keychain.
- `atlassian config show` prints redacted credential state, sources, `.env` files found, and `keychain.status`.
- MCP tool `atlassian_config_status`: a read-only, redacted credential report. The MCP server reads keychain credentials on every tool call, so host configs no longer need an `env` block. No MCP tool writes or deletes secrets.
- SDK exports: `loadConfig()` and `loadCredentials()` (async and keychain-aware), `resolveCredentials()`, `redactedConfig()`, `SecretStore`, `bunSecretStore()`, `readKeychainValues()`, and `AtlassianConfigError`.
- Configuration and security guides, and decision record 0001.

### Changed

- Every CLI command and MCP tool now resolves configuration with `await loadConfig()` instead of `resolveConfig()`. `resolveConfig()` stays synchronous and gains `keychainValues`/`keychain` options; its result now also carries `credentialSources`, `keychain`, and `envFiles`.
- The resolver reads `.env` files itself, walking up from the current directory with the nearest file winning. Before, only the current directory's `.env` applied, loaded implicitly by Bun.
- `handleError` exits 3 for configuration errors.
