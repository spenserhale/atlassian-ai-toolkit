import { UserError } from "fastmcp";
import type { FastMCP } from "fastmcp";
import { AtlassianError } from "@atlassian-ai-toolkit/sdk";

/** What to call next, by SDK error code. The SDK is also used without this server, so its own messages name no tool. */
const CODE_HINTS: Record<string, string> = {
  resolution_required: "Call again with resolution set to one of the allowed values.",
  field_not_on_screen: "Set those fields with jira_edit_issue instead.",
  comment_not_on_screen: "Move the issue without a comment, then use jira_add_comment.",
};

/**
 * Rethrows an SDK error as a FastMCP UserError. FastMCP returns a UserError's extras as
 * `structuredContent`, so the client gets the error code and details (valid transitions, settable
 * fields, a page's current version) as data, not only as prose in the message.
 */
export function toToolError(err: unknown): unknown {
  if (!(err instanceof AtlassianError)) return err;
  const extras: Record<string, unknown> = { status: "error", code: err.code };
  if (err.details !== undefined) extras.details = err.details;
  const hint = CODE_HINTS[err.code];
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
