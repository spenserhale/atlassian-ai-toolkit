import { buildCommand, buildRouteMap } from "@stricli/core";
import { AtlassianClient, loadConfig, previewJiraComment, summarizeJiraComment } from "@atlassian-ai-toolkit/sdk";
import type { JiraCommentInput, JiraCommentSummary, JiraCommentWriteResult } from "@atlassian-ai-toolkit/sdk";
import { COMMENT_FORMATS, parseCommentFormat, readBody } from "../body.js";
import { UsageError, handleError } from "../errors.js";

interface JsonFlag {
  readonly json: boolean;
}

interface WriteFlags extends JsonFlag {
  readonly body?: string;
  readonly "body-file"?: string;
  readonly format?: string;
  readonly "dry-run": boolean;
}

interface DeleteFlags extends JsonFlag {
  readonly "dry-run": boolean;
  readonly force: boolean;
}

const jsonFlag = { kind: "boolean", brief: "Output as JSON", default: false } as const;

const writeFlags = {
  body: { kind: "parsed", parse: String, brief: "Comment text", optional: true },
  "body-file": { kind: "parsed", parse: String, brief: "File holding the comment text (- for stdin)", optional: true },
  format: { kind: "parsed", parse: String, brief: "Text format: markdown (default) or plain", optional: true },
  "dry-run": { kind: "boolean", brief: "Print the ADF payload without sending it", default: false },
  json: jsonFlag,
} as const;

const keyParameter = { brief: "Issue key or ID", parse: String, placeholder: "key" } as const;
const commentParameter = { brief: "Comment ID, as `jira comment list` prints it", parse: String, placeholder: "comment-id" } as const;

async function getClient(): Promise<AtlassianClient> {
  return new AtlassianClient(await loadConfig());
}

async function readComment(flags: WriteFlags): Promise<JiraCommentInput> {
  const format = parseCommentFormat(flags.format);
  const body = await readBody(flags);
  if (body === undefined) throw new UsageError("Provide the comment with --body or --body-file");
  return { body, format };
}

function print(value: unknown, json: boolean, lines: readonly string[]): void {
  console.log(json ? JSON.stringify(value, null, 2) : lines.join("\n"));
}

function printWrite(result: JiraCommentWriteResult, json: boolean): void {
  const lines = [`status: ${result.status}`, `issue: ${result.issue}`];
  if (result.id !== undefined) lines.push(`comment: ${result.id}`);
  if (result.status === "created" && result.created !== undefined) lines.push(`created: ${result.created}`);
  if (result.status === "updated" && result.updated !== undefined) lines.push(`updated: ${result.updated}`);
  if (result.url !== undefined) lines.push(`url: ${result.url}`);
  if (result.payload !== undefined) lines.push(`payload: ${JSON.stringify(result.payload)}`);
  print(result, json, lines);
}

function formatSummary(comment: JiraCommentSummary): string {
  return [comment.id, comment.author, comment.created ?? "", comment.preview].filter((part) => part.length > 0).join("  ");
}

const addCommand = buildCommand({
  docs: {
    brief: "Add a comment to a Jira issue; --dry-run prints the ADF payload",
    fullDescription: [
      "Prints the new comment's id, created time, and link. --dry-run makes no request.",
      COMMENT_FORMATS,
      "",
      "Examples:",
      '  atlassian jira comment add PROJ-123 --body "Shipped in **v2.1**."',
      "  atlassian jira comment add PROJ-123 --body-file reply.txt --format plain --dry-run --json",
    ].join("\n"),
  },
  parameters: {
    flags: writeFlags,
    positional: { kind: "tuple", parameters: [keyParameter] },
  },
  async func(this: void, flags: WriteFlags, issueIdOrKey: string) {
    try {
      const input = await readComment(flags);
      // A preview needs no credentials, so none are loaded for one.
      printWrite(flags["dry-run"] ? previewJiraComment(issueIdOrKey, input) : await (await getClient()).addJiraComment(issueIdOrKey, input), flags.json);
    } catch (err) {
      handleError(err, flags.json);
    }
  },
});

const listCommand = buildCommand({
  docs: {
    brief: "List an issue's comments, oldest first: id, author, created, and a preview",
    fullDescription: "Prints one line per comment. --json returns the full comment objects, with each body as ADF.",
  },
  parameters: {
    flags: { json: jsonFlag },
    positional: { kind: "tuple", parameters: [keyParameter] },
  },
  async func(this: void, flags: JsonFlag, issueIdOrKey: string) {
    try {
      const { total, comments } = await (await getClient()).listJiraComments(issueIdOrKey);
      const lines = comments.map((comment) => `- ${formatSummary(summarizeJiraComment(comment))}`);
      print({ issue: issueIdOrKey, total, comments }, flags.json, [`issue: ${issueIdOrKey}`, `comments[${total}]:`, ...lines]);
    } catch (err) {
      handleError(err, flags.json);
    }
  },
});

const editCommand = buildCommand({
  docs: {
    brief: "Replace a comment's text; --dry-run prints the ADF payload",
    fullDescription: [
      "Prints the comment's id, updated time, and link. A comment restricted to a role or group stays so.",
      COMMENT_FORMATS,
      "",
      "Example:",
      "  atlassian jira comment edit PROJ-123 10001 --body-file reply.txt --format plain",
    ].join("\n"),
  },
  parameters: {
    flags: writeFlags,
    positional: { kind: "tuple", parameters: [keyParameter, commentParameter] },
  },
  async func(this: void, flags: WriteFlags, issueIdOrKey: string, commentId: string) {
    try {
      const input = await readComment(flags);
      printWrite(await (await getClient()).editJiraComment(issueIdOrKey, commentId, input, { dryRun: flags["dry-run"] }), flags.json);
    } catch (err) {
      handleError(err, flags.json);
    }
  },
});

const deleteCommand = buildCommand({
  docs: {
    brief: "Permanently delete a comment; previews unless --force is set",
    fullDescription: "Shows the comment that would be deleted. Deleting is permanent and needs --force; --dry-run previews even with it.",
  },
  parameters: {
    flags: {
      "dry-run": { kind: "boolean", brief: "Show what would be deleted without deleting it", default: false },
      force: { kind: "boolean", brief: "Required to perform the delete", default: false },
      json: jsonFlag,
    },
    positional: { kind: "tuple", parameters: [keyParameter, commentParameter] },
  },
  async func(this: void, flags: DeleteFlags, issueIdOrKey: string, commentId: string) {
    try {
      const result = await (await getClient()).deleteJiraComment(issueIdOrKey, commentId, { dryRun: flags["dry-run"] || !flags.force });
      if (result.status === "deleted") {
        print(result, flags.json, ["status: deleted", `issue: ${result.issue}`, `comment: ${result.comment.id}`]);
        return;
      }
      const hint = "Pass --force to permanently delete this comment.";
      print({ status: result.status, issue: result.issue, wouldDelete: result.comment, hint }, flags.json, [
        "status: dry_run",
        `issue: ${result.issue}`,
        `would_delete: ${formatSummary(result.comment)}`,
        `hint: ${hint}`,
      ]);
    } catch (err) {
      handleError(err, flags.json);
    }
  },
});

export const jiraCommentRoutes = buildRouteMap({
  routes: {
    add: addCommand,
    list: listCommand,
    edit: editCommand,
    delete: deleteCommand,
  },
  docs: {
    brief: "Add, list, edit, or delete a Jira issue's comments",
  },
});
