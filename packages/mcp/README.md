# @atlassian-ai-toolkit/mcp

MCP server for Atlassian Cloud, built with [FastMCP](https://github.com/punkpeye/fastmcp).

## Tools

| Tool | Description |
|------|-------------|
| `atlassian_config_status` | Report whether credentials are configured and where each comes from (env, `.env`, or OS keychain); never returns values |
| `jira_get_issue` | Get a Jira issue by key or ID |
| `jira_search_issues` | Search issues with JQL (auto-paginated), optional `limit` and `fields`; returns `total` / `isLast` / `startAt` |
| `jira_create_issue` | Create one issue or a batch, resolved against the project's create screen; markdown description, `dryRun` |
| `jira_edit_issue` | Set fields on one issue or a batch, coerced from the issue's edit metadata; supports `dryRun` |
| `jira_list_transitions` | List the transitions available from an issue's current status, with target status, screen fields, and allowed resolutions |
| `jira_transition_issue` | Move an issue by transition id, name, or target status; takes `resolution`, transition screen `fields`, and a `comment`; returns the resulting status; supports `dryRun` |
| `jira_list_comments` | List an issue's comments, oldest first, as full objects |
| `jira_add_comment` | Add a comment from markdown or `plain` text; supports `dryRun` |
| `jira_edit_comment` | Replace a comment's text, keeping its visibility; supports `dryRun` |
| `jira_delete_comment` | Preview or permanently delete a comment with `force` + `confirm` |
| `jira_delete_issue` | Preview or delete a Jira issue with `force` + `confirm` |
| `jira_get_sprint` | Get a Jira sprint by ID, with an optional story point rollup (`includePoints`) |
| `jira_list_sprints` | List sprints for a board, optionally filtered by state |
| `jira_list_sprint_issues` | List all issues in a sprint (auto-paginated), optional `fields` |
| `jira_create_sprint` | Create a future sprint on a board |
| `jira_edit_sprint` | Edit sprint metadata or state |
| `jira_close_sprint` | Preview or close a sprint with `force` + `confirm`; can move issues first and report points |
| `jira_rollover_sprint_issues` | Preview or move sprint issues to another sprint or the backlog with `force` + `confirm` |
| `jira_delete_sprint` | Preview or permanently delete a sprint with `force` + `confirm`; open issues move to the backlog |
| `jira_add_attachment` | Upload file attachments to a Jira issue |
| `confluence_get_page` | Read a page as markdown, storage, or ADF, with version, `lossy` report, size guard, `outline`, `sections`, `draft` |
| `confluence_search` | CQL or `text` search with `limit`, `cursor`, `fields`, `excerpt`; returns `isLast` / `nextCursor` |
| `confluence_create_page` | Create a page under a parent or in a space from markdown, storage, or ADF; `draft`, `labels`, `dryRun` |
| `confluence_edit_page` | Replace a section, append, prepend, find/replace, retitle, or replace the body (needs `expectVersion`); `dryRun` |
| `confluence_upload_attachment` | Upload one local file as an attachment to a Confluence page |
| `confluence_delete_page` | Preview, trash, or purge a Confluence page with `force` + `confirm` |

## Setup with Claude Desktop

Store credentials in the OS keychain once with the CLI (`atlassian auth set atlassian`). The server reads them on every tool call, so the host config needs no `env` block and a rotated token applies without a restart.

Add this to your Claude Desktop config (`~/Library/Application Support/Claude/claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "atlassian-ai-toolkit": {
      "command": "bun",
      "args": ["run", "/abs/path/atlassian-ai-toolkit/packages/mcp/src/index.ts"]
    }
  }
}
```

On macOS the first launch from a GUI host may show a keychain access dialog; choose **Always Allow**. The server has no tool that writes or deletes keychain entries.

Where the keychain is unavailable (Linux without a Secret Service daemon, CI), pass credentials through an `env` block instead:

```json
{
  "mcpServers": {
    "atlassian-ai-toolkit": {
      "command": "bun",
      "args": ["run", "/abs/path/atlassian-ai-toolkit/packages/mcp/src/index.ts"],
      "env": {
        "ATLASSIAN_SITE_URL": "https://your-site.atlassian.net",
        "ATLASSIAN_EMAIL": "you@example.com",
        "ATLASSIAN_API_TOKEN": "your-api-token-here"
      }
    }
  }
}
```

See the [configuration guide](../../docs/guides/configuration.md) for precedence and caveats.

## Development

```bash
# Run in stdio mode
bun run dev

# Inspect with FastMCP inspector
bun run inspect
```
