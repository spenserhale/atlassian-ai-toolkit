# Jira Comments And Closing Transitions Design

## Problem

Closing a Jira ticket takes four things: setting fields, adding a comment, setting the resolution, and
moving the status. `jira edit` sets fields. 0.11.0 added `jira transition`, which moves an issue but
leaves the rest to the caller: the resolution is one screen field among others, so a ticket can be sent
to Done without one and only fail inside Jira; a comment cannot go with the move; and nothing reports
what the issue looks like afterwards. There is no comment command at all.

All of this has to work from a TypeScript project that has only the SDK. In 0.11.0 the package shipped its
source alone, which Bun runs but Node refuses to load from `node_modules`.

Comments also need text that markdown would change. A support draft wraps the customer-ready reply in
`===` lines and may start lines with `#`, `*`, `-`, or `>`.

## Proposal

SDK, in `packages/sdk`:

- `plainTextToAdf(text)` converts text with no markdown parsing. A block separated by a blank line is a
  paragraph, a single newline inside it is a `hardBreak`, and every other character is literal.
- `adfToPlainText(doc)` gives the text a reader sees, for previews and comparisons.
- `listJiraComments`, `getJiraComment`, `addJiraComment`, `editJiraComment`, and `deleteJiraComment`
  cover `/rest/api/3/issue/<key>/comment`. `buildJiraCommentPayload(input, existing?)` builds the body.
- `transitionJiraIssue(key, { to, resolution, fields, comment }, { dryRun })`:
  1. Matches `to` against transition ids, names, and target status names.
  2. Folds `resolution` into the field edits, and rejects any field that is not on the screen.
  3. Plans the edits with `planJiraIssueFieldEdits`, as `jira edit` does.
  4. Rejects a move into the Done category with no planned resolution, when the screen has one.
  5. Sends `buildJiraTransitionPayload`:
     `{ transition: { id }, fields, update: { comment: [{ add: { body } }] } }`.
  6. Re-reads the issue, and looks the comment up, in parallel.
- `getJiraIssue(key, { fields })` fetches a subset.
- `previewJiraComment(issue, input)` is an add's dry run with no client, so it needs no credentials.
- The package's entry point is its build: ESM plus type declarations in `dist`, with `zod` external. The
  CLI and MCP map the package name to the SDK source in their `tsconfig.json`, so running, testing,
  linting, and compiling them needs no build. This is the layout `cloudflare-ai-toolkit` uses.

CLI:

```text
atlassian jira comment add <KEY> (--body <text> | --body-file <path>) [--format markdown|plain] [--dry-run] [--json]
atlassian jira comment list <KEY> [--json]
atlassian jira comment edit <KEY> <COMMENT_ID> (--body <text> | --body-file <path>) [--format markdown|plain] [--dry-run] [--json]
atlassian jira comment delete <KEY> <COMMENT_ID> [--dry-run] [--force] [--json]
atlassian jira transition <KEY> --list [--json]
atlassian jira transition <KEY> --to <name|id> [--resolution <name>] [--field <id|name>=<value>]...
                                [--comment <text> | --comment-file <path>] [--format markdown|plain] [--dry-run] [--json]
```

MCP: `jira_list_comments`, `jira_add_comment`, `jira_edit_comment`, and `jira_delete_comment`
(`force` + `confirm`). `jira_transition_issue` gains `resolution`, `comment`, and `commentFormat`.
`getJiraComment` has no command or tool of its own: it backs edit and delete, and the list returns full
objects. `jira_delete_comment` and `comment delete` both call `deleteJiraComment`, with `dryRun` until
their gate is met.

## Decisions

- **The 0.11.0 command is changed in place.** The listing without `--to` stays, and so do
  `--field resolution=...` and the result keys. The error codes are renamed to `transition_not_found`,
  `ambiguous_transition`, and `field_not_on_screen`.
- **One match set for `--to`.** A name that fits two transitions is refused even when one fits by name
  and the other by target status. 0.11.0 preferred the name. An id wins outright, because it is what the
  ambiguity error tells the caller to use.
- **The resolution check reads the planned value.** `--field resolution=Done` satisfies it. Clearing the
  field does not.
- **A screen with no resolution is let through.** The workflow may set one itself, so the move is not
  blocked. The result warns when the issue ends up in a Done status with no resolution.
- **Comments need a screen.** Atlassian's reference says a transition applies `fields` and `update` "if
  the transition has a screen", and users report the comment being dropped with a 204 otherwise. A
  comment on a screenless transition fails with `comment_not_on_screen` before the request. The gate
  is `hasScreen`, because `transitions.fields` does not list `comment` even where one is accepted.
- **A comment is confirmed after the move.** The endpoint answers 204 with no body, so the newest
  comments are read and matched by visible text. A missing comment gives `transitioned_with_errors` and
  exit 1, the shape `confluence create` uses for labels that did not stick.
- **A failed re-read is a warning.** The move has already happened, and an error would invite a retry.
- **An edit sends the comment's visibility back.** Atlassian does not document what a PUT without
  `visibility` does to a restricted comment. Replies are the exception: they inherit their parent's, and
  Jira rejects one that sends its own.
- **`comment add --dry-run` makes no request.** The payload depends only on the input. `edit` reads the
  comment first, for its visibility.
- **`comment delete` takes `--force` and no `--confirm`.** The command names both the issue and the
  comment. MCP keeps `confirm`, which every destructive tool requires.
- **SDK messages name no command or tool.** Each has a code and `details`. The CLI adds a `hint` with the
  command to run, such as the `jira edit` call for a field that is not on the screen, and MCP adds one
  with the tool.
- **Comment ids have to be numeric.** `..` in the path would address the issue itself.
- **Converter.** The list-nesting bug seen on 2026-11-17 was fixed in 0.10.0. Two shapes were left: a
  table directly under a list, and a block after a blank line with one stray space before it. Content
  indented two columns or by a tab still belongs to the item, including under an ordered marker, where
  CommonMark asks for three.

## Testing

`packages/sdk/tests` stubs `fetch` and covers both payload builders, the plain converter, the preview
text, transition matching, the resolution check, off-screen fields, comments with a move, and the
re-read. `packages/cli/tests/jira.e2e.test.ts` spawns the CLI against a local HTTP stand-in for Jira and
covers output, exit codes, JSON errors, the delete gate, and help. `packages/mcp/tests/jira.test.ts`
covers the tools and their delete gate. `packages/sdk/tests/package.test.ts` packs the SDK, installs it
in a separate project, type-checks that project under strict settings, and closes an issue from it on
Node and on Bun. No test writes to a real site.
