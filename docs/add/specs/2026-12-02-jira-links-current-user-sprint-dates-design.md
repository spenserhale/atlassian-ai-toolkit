# Jira Links, The Current User, And Sprint Dates Design

## Problem

A user ran a ticket workflow through the CLI with `--dry-run` and reported four gaps:

1. **No issue links.** There is no link command, and `--field issuelinks=...` sends the raw text,
   which Jira's edit API does not turn into a link. A follow-up ticket could not be linked to the
   ticket it came from.
2. **No current user.** There is no `whoami`, and `--field assignee=me` searches for users named
   "me" (it matched four people).
3. **`sprint current` ignores dates.** It returned a sprint that had ended three weeks earlier,
   because Jira keeps a sprint active until someone closes it and the command took the
   earliest-started active sprint.
4. **`sprint list --state` takes one state.** `active,future` was rejected by the CLI, although
   Jira's agile API takes a comma-separated list.

## Proposal

SDK, in `packages/sdk`:

- `listJiraIssueLinkTypes()`, `listJiraIssueLinks(key)`, `addJiraIssueLink({ issue, relation, target }, { dryRun })`,
  and `deleteJiraIssueLink(linkId, { dryRun })`, over `/rest/api/3/issueLinkType`, the issue's
  `issuelinks` field, and `/rest/api/3/issueLink`. Pure helpers live in `jira-links.ts`:
  `resolveJiraLinkRelation`, `buildJiraIssueLinkPayload`, `summarizeJiraIssueLink`.
- `getCurrentJiraUser()` (`/rest/api/3/myself`, looked up once per client) and `whoami()`, which adds
  the site. `resolveJiraAccountId` maps `me`, `@me`, and `currentUser()` to the signed-in user, so
  every user field on edit, create, and transition takes them.
- `planJiraIssueFieldEdits` refuses the `issuelinks` field with code `issue_links_not_settable`.
- `getCurrentJiraSprint(board, { now })` fetches active and future sprints in one request and picks
  with `selectCurrentJiraSprint` (in `jira-sprints.ts`). It returns `JiraCurrentSprint`, a
  `JiraSprint` plus `expired` and optional `warnings`.
- `JiraSprintListOptions.state` takes one state or an array.

CLI:

```text
atlassian jira link add <KEY> <TARGET-KEY> --type <name|phrase> [--dry-run] [--json]
atlassian jira link list <KEY> [--json]
atlassian jira link delete <LINK-ID> [--dry-run] [--force] [--json]
atlassian jira link types [--json]
atlassian whoami [--json]
atlassian jira sprint list [--board <id>] [--state <state>[,<state>...]] [--json]
```

MCP: `jira_add_issue_link`, `jira_list_issue_links`, `jira_delete_issue_link` (`force` + `confirm`),
`jira_list_issue_link_types`, and `atlassian_get_current_user`. `jira_list_sprints` takes a state or
an array of states. `jira_get_current_sprint` returns `expired` and `warnings`.

## Decisions

- **A link reads as a sentence: `<issue> <relation> <target>`.** Jira's body is named the other way
  round from how people read it: `inwardIssue` is the subject of the outward phrase, so "A blocks B"
  is `{ inwardIssue: A, outwardIssue: B }`. Atlassian's own MCP connector documents the same. The
  caller never sees the two names; the result prints the sentence and the payload.
- **The relation is a type name or either phrase.** A name or id reads outward. A phrase reads in its
  own direction, so `"is blocked by"` swaps the issues. A type whose phrases are the same, such as
  Relates, reads outward. A phrase that two types share is refused as ambiguous.
- **`--type` is required.** There is no default relation, so a link is never created as "relates to"
  by accident. An unknown relation returns the site's link types in `details.linkTypes`.
- **An existing link is `exists`, not an error.** Jira answers a duplicate create with success and no
  body, so the issue's links are read first and the same type, direction, and target is reported
  with its id. A retry after a lost response is then safe.
- **Both issues are read before the create.** A missing target fails with its own not found, rather
  than inside Jira's create. A dry run makes the same reads.
- **The new link's id comes from a re-read.** The create answers with no body. When the re-read fails
  or does not find the link, the result is still `created`, with a warning, so it does not invite a
  retry.
- **Link deletion needs `--force`, not `--confirm`.** Removing a link changes nothing else on either
  issue and can be redone with `link add`. This matches comment deletion. The MCP tool keeps the
  `force` + `confirm` pair every MCP destructive tool uses.
- **`whoami` is top-level.** The account id is the same across Jira and Confluence. The Jira
  `/myself` endpoint backs it because that is where user fields are resolved.
- **`me` is matched before a user search.** A user whose display name is literally "me" has to be
  named by email or account id.
- **The current sprint is judged by dates, then state.** The active sprint covering today wins; then a
  future sprint covering today, with a warning that it has not been started; then the
  earliest-started active sprint, marked `expired` when its end date has passed, with a warning naming
  the next future sprint. The command still succeeds on an expired pick: a stale sprint is a fact
  about the board, and failing would block reads that only want the sprint id. The warning tells an
  agent not to file new work there without checking.
- **Several sprints covering today is a warning.** The earliest-started one is picked, as before, and
  the others are named.
- **`getCurrentJiraSprint` keeps its name and widens its result.** `JiraCurrentSprint` extends
  `JiraSprint`, so existing SDK callers still compile.
