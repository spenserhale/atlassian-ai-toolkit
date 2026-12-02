# @atlassian-ai-toolkit/sdk

Typed SDK for Jira and Confluence Cloud. It holds all of the toolkit's business logic; the CLI and the
MCP server only parse input, gate destructive calls, and format output. A TypeScript project can use it
on its own, with neither installed.

Runs on Bun and on Node 20+. Ships ESM with type declarations; `zod` is its only dependency.

## Install

The package is not on npm. Add it from a checkout:

```bash
git clone https://github.com/spenserhale/atlassian-ai-toolkit && cd atlassian-ai-toolkit
bun install && bun run build

# in your project, linked to the checkout
npm install ../atlassian-ai-toolkit/packages/sdk

# or as a tarball you can keep or commit; packing builds first
cd ../atlassian-ai-toolkit/packages/sdk && bun pm pack
cd - && npm install ../atlassian-ai-toolkit/packages/sdk/atlassian-ai-toolkit-sdk-0.12.0.tgz
```

## Connect

```ts
import { AtlassianClient, loadConfig } from "@atlassian-ai-toolkit/sdk";

// Credentials you hold yourself
const jira = new AtlassianClient({
  siteUrl: "https://your-site.atlassian.net",
  email: "you@example.com",
  apiToken: process.env.ATLASSIAN_API_TOKEN ?? "",
});

// Or from ATLASSIAN_SITE_URL, ATLASSIAN_EMAIL, and ATLASSIAN_API_TOKEN: env, then ./.env, then, on Bun, the OS keychain.
// A site URL from ./.env is refused (AtlassianConfigError) unless that file also supplies both credentials.
const fromEnv = new AtlassianClient(await loadConfig());
```

## Move an issue

```ts
import { AtlassianFieldError } from "@atlassian-ai-toolkit/sdk";

// What can it move to, and what does each move take?
const transitions = await jira.listJiraIssueTransitions("PROJ-123");

// Check the move without making it
const preview = await jira.transitionJiraIssue("PROJ-123", { to: "Done", resolution: "Done" }, { dryRun: true });
preview.payload; // the exact request body

// Close it, with a comment in the same request
const result = await jira.transitionJiraIssue("PROJ-123", {
  to: "Done", // transition id, transition name, or target status
  resolution: "Done",
  fields: { "Task Category": "Support" },
  comment: { body: "Shipped in **v2.1**." }, // or { body, format: "plain" } to parse nothing
});

result.status; // "transitioned", or "transitioned_with_errors" if the comment did not stick
result.issue; // { status, statusCategory, resolution, resolutionDate }, re-read after the move
result.comment; // { id, created, url }
result.warnings; // anything that could not be confirmed

try {
  await jira.transitionJiraIssue("PROJ-123", { to: "Done" });
} catch (err) {
  if (err instanceof AtlassianFieldError && err.code === "resolution_required") {
    console.log(err.details); // { field, transition, allowedValues }
  }
}
```

Refusals are `AtlassianFieldError`s with a `code` and recovery data in `details`, raised before anything
is written: `transition_not_found`, `ambiguous_transition`, `resolution_required`,
`field_not_on_screen`, `field_value_not_allowed`, `comment_not_on_screen`, and `comment_body_required`.

## Comment on an issue

```ts
import { previewJiraComment } from "@atlassian-ai-toolkit/sdk";

const added = await jira.addJiraComment("PROJ-123", { body: "===\n\nHi Dana\n\n===", format: "plain" });
added.url; // opens the issue at the comment

const { comments } = await jira.listJiraComments("PROJ-123");
await jira.editJiraComment("PROJ-123", "10001", { body: "Updated." }); // keeps who can see it
await jira.deleteJiraComment("PROJ-123", "10001", { dryRun: true }); // drop dryRun to delete for good

previewJiraComment("PROJ-123", { body: "# Hi" }); // the payload, with no client and no request
```

## Errors

Every error extends `AtlassianError` (`code`, `statusCode`, `details`): `AtlassianFieldError`,
`AtlassianAuthError`, `AtlassianNotFoundError`, `AtlassianRateLimitError`, and `AtlassianConfigError`.
`loadConfig()` throws `AtlassianMissingCredentialsError` (a config error with `missing`, the env var
names) when a credential is missing, and `AtlassianConfigError` when a site URL from `./.env` would
send credentials that came from somewhere else.
