import { UserError } from "fastmcp";
import type { FastMCP } from "fastmcp";
import { AtlassianConfigError, AtlassianError, AtlassianMissingCredentialsError } from "@atlassian-ai-toolkit/sdk";

/** What to call next, by SDK error code. The SDK is also used without this server, so its own messages name no tool. */
const CODE_HINTS: Record<string, string> = {
  resolution_required: "Call again with resolution set to one of the allowed values.",
  field_not_on_screen: "Set those fields with jira_edit_issue instead.",
  comment_not_on_screen: "Move the issue without a comment, then use jira_add_comment.",
  issue_links_not_settable: "Link issues with jira_add_issue_link; jira_list_issue_link_types lists the link types.",
  link_type_not_found: "Pass a name or phrase from details.linkTypes.",
  user_ambiguous: "Pass the account id from details.candidates, or \"me\" for yourself (atlassian_get_current_user returns your account id).",
  oauth_session_expired: "The OAuth sign-in lapsed. Ask the user to run `atlassian auth login` in a terminal.",
  oauth_signed_out: "The user signed out. Ask them to run `atlassian auth login` in a terminal.",
  oauth_session_changed: "The user signed in to another site. Restart this MCP server to use it.",
  oauth_invalid_client: "The OAuth app's client ID or secret is wrong. Ask the user to fix it with `atlassian auth set oauth`, then `atlassian auth login`.",
  oauth_scope_missing: "The user's OAuth app lacks a scope this call needs. Ask them to add it in the developer console (the README lists every scope) and run `atlassian auth login` again.",
  oauth_product_unavailable:
    "The signed-in site does not offer this product (details.product), so its tools cannot work. If the user has it on another site, they can run `atlassian auth login --site <that site>`.",
};

/** The keychain comes first: it is the preferred place for credentials. This server has no tool that writes them. */
const MISSING_CREDENTIALS_HINT =
  "Store them in the OS keychain with `atlassian auth set atlassian` (preferred), put them in a .env file in the server's working folder, or set them in the MCP client's env block.";

/** The sign-in needs its app's secret to refresh. */
const MISSING_OAUTH_SECRET_HINT =
  "Store the OAuth app's secret with `atlassian auth set oauth --key ATLASSIAN_OAUTH_CLIENT_SECRET`, or run `atlassian auth logout` to use an API token.";

function hintFor(err: AtlassianError): string | undefined {
  if (err instanceof AtlassianMissingCredentialsError) {
    return err.missing.includes("ATLASSIAN_OAUTH_CLIENT_SECRET") ? MISSING_OAUTH_SECRET_HINT : MISSING_CREDENTIALS_HINT;
  }
  if (err instanceof AtlassianConfigError) return err.hint;
  return CODE_HINTS[err.code];
}

/**
 * Rethrows an SDK error as a FastMCP UserError. FastMCP returns a UserError's extras as
 * `structuredContent`, so the client gets the error code and details (valid transitions, settable
 * fields, a page's current version) as data, not only as prose in the message.
 */
export function toToolError(err: unknown): unknown {
  if (!(err instanceof AtlassianError)) return err;
  const extras: Record<string, unknown> = { status: "error", code: err.code };
  if (err.details !== undefined) extras.details = err.details;
  const hint = hintFor(err);
  if (hint !== undefined) extras.hint = hint;
  return new UserError(err.message, extras);
}

/** Makes every tool registered on `server` report SDK errors with their code and details. */
export function withStructuredErrors(server: FastMCP): FastMCP {
  const addTool = server.addTool.bind(server);
  server.addTool = ((tool) =>
    addTool({
      ...tool,
      execute: async (args, context) => {
        try {
          return await tool.execute(args, context);
        } catch (err) {
          throw toToolError(err);
        }
      },
    })) as FastMCP["addTool"];
  return server;
}
