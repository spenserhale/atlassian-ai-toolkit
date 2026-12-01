import { buildCommand } from "@stricli/core";
import { AtlassianClient, loadConfig } from "@atlassian-ai-toolkit/sdk";
import type { JiraCommentInput, JiraIssueTransitionResult, JiraTransitionSummary } from "@atlassian-ai-toolkit/sdk";
import { COMMENT_FORMATS, parseCommentFormat, readText } from "../body.js";
import { UsageError, handleError } from "../errors.js";
import { formatResolved, parseFieldFlags } from "../fields.js";

interface TransitionFlags {
  readonly list: boolean;
  readonly to?: string;
  readonly resolution?: string;
  readonly field: readonly string[];
  readonly comment?: string;
  readonly "comment-file"?: string;
  readonly format?: string;
  readonly "dry-run": boolean;
  readonly json: boolean;
}

function formatTransition(transition: JiraTransitionSummary): string[] {
  const lines = [`- ${transition.id}  ${transition.name}  -> ${transition.to.name}${transition.to.category ? ` [${transition.to.category}]` : ""}`];
  if (transition.fields.length > 0) {
    lines.push(`    fields: ${transition.fields.map((field) => `${field.id}${field.name ? ` (${field.name})` : ""}${field.required ? "*" : ""}`).join(", ")}`);
  }
  for (const field of transition.fields) {
    if (field.allowedValues !== undefined) lines.push(`    ${field.id}: ${field.allowedValues.join(", ")}`);
  }
  return lines;
}

function missingCommentHint(issue: string): string {
  return `Check \`jira comment list ${issue}\`, then post it with \`jira comment add ${issue}\`.`;
}

function formatMove(result: JiraIssueTransitionResult): string[] {
  const lines = [
    `status: ${result.status}`,
    `issue: ${result.key}`,
    `transition: ${result.transition.id} ${result.transition.name} -> ${result.transition.to.name}`,
    ...formatResolved(result.resolved),
  ];
  if (result.issue !== undefined) {
    lines.push(
      `issue_status: ${result.issue.status ?? "unknown"}`,
      `resolution: ${result.issue.resolution ?? "none"}`,
      `resolution_date: ${result.issue.resolutionDate ?? "none"}`
    );
  }
  if (result.comment !== undefined) lines.push(`comment: ${result.comment.id}`, `comment_url: ${result.comment.url}`);
  if (result.commentError !== undefined) lines.push(`comment_error: ${result.commentError}`, `hint: ${missingCommentHint(result.key)}`);
  for (const warning of result.warnings ?? []) lines.push(`warning: ${warning}`);
  // A dry run has to show everything the real move would send, so the payload prints too.
  if (result.payload !== undefined) lines.push(`payload: ${JSON.stringify(result.payload)}`);
  return lines;
}

/** Rejects flag combinations that would otherwise drop what the caller asked for. */
function checkFlags(flags: TransitionFlags): void {
  if (flags.list && flags.to !== undefined) throw new UsageError("Pass either --list or --to, not both");
  if (flags.to === undefined) {
    const moveOnly = [
      ["--resolution", flags.resolution !== undefined],
      ["--field", flags.field.length > 0],
      ["--comment", flags.comment !== undefined],
      ["--comment-file", flags["comment-file"] !== undefined],
      ["--format", flags.format !== undefined],
      ["--dry-run", flags["dry-run"]],
    ] as const;
    const given = moveOnly.filter(([, isSet]) => isSet).map(([name]) => name);
    if (given.length > 0) throw new UsageError(`${given.join(", ")} ${given.length > 1 ? "need" : "needs"} --to <transition>`);
    return;
  }
  if (flags.format !== undefined && flags.comment === undefined && flags["comment-file"] === undefined) {
    throw new UsageError("--format needs --comment or --comment-file");
  }
}

async function readComment(flags: TransitionFlags): Promise<JiraCommentInput | undefined> {
  const format = parseCommentFormat(flags.format);
  const body = await readText(flags.comment, flags["comment-file"], ["--comment", "--comment-file"]);
  return body === undefined ? undefined : { body, format };
}

export const jiraTransitionCommand = buildCommand({
  docs: {
    brief: "List an issue's available transitions, or move it with --to; --dry-run previews",
    fullDescription: [
      "--list (the default without --to) shows the transitions available from the issue's current status:",
      "id, name, target status and category, the fields on each transition screen (* marks required),",
      "and the allowed resolutions.",
      "",
      "--to moves the issue. It takes a transition id, transition name, or target status name",
      "(case-insensitive). A move into a Done status needs --resolution when its screen takes one.",
      "--field fills other screen fields, with the same id/name resolution and value coercion as",
      "`jira edit`; a field that is not on the screen is refused, and `jira edit` sets it instead.",
      "--comment goes in the same request and needs a transition with a screen.",
      "After the move the issue is re-read, and its status, resolution, and resolution date print.",
      "",
      COMMENT_FORMATS,
      "",
      "Examples:",
      "  atlassian jira transition PROJ-123 --list",
      "  atlassian jira transition PROJ-123 --to Done --resolution Done --dry-run",
      "  atlassian jira transition PROJ-123 --to Done --resolution Done --comment-file reply.txt --format plain",
    ].join("\n"),
  },
  parameters: {
    flags: {
      list: { kind: "boolean", brief: "List the available transitions", default: false },
      to: { kind: "parsed", parse: String, brief: "Transition id, transition name, or target status to move the issue to", optional: true },
      resolution: { kind: "parsed", parse: String, brief: "Resolution name, for example Done", optional: true },
      field: { kind: "parsed", parse: String, brief: "Transition screen field as <id|name>=<value>; repeatable", variadic: true, default: [] },
      comment: { kind: "parsed", parse: String, brief: "Comment to post with the move", optional: true },
      "comment-file": { kind: "parsed", parse: String, brief: "File holding the comment (- for stdin)", optional: true },
      format: { kind: "parsed", parse: String, brief: "Comment format: markdown (default) or plain", optional: true },
      "dry-run": { kind: "boolean", brief: "Print the transition and full payload without moving the issue", default: false },
      json: { kind: "boolean", brief: "Output as JSON", default: false },
    },
    positional: {
      kind: "tuple",
      parameters: [{ brief: "Issue key or ID", parse: String, placeholder: "key" }],
    },
  },
  async func(this: void, flags: TransitionFlags, issueIdOrKey: string) {
    try {
      checkFlags(flags);
      const fields = parseFieldFlags(flags.field);
      const comment = await readComment(flags);
      const client = new AtlassianClient(await loadConfig());

      if (flags.to === undefined) {
        const transitions = await client.listJiraIssueTransitions(issueIdOrKey);
        if (flags.json) {
          console.log(JSON.stringify({ issue: issueIdOrKey, transitions }, null, 2));
          return;
        }
        const lines = transitions.length > 0 ? transitions.flatMap(formatTransition) : ["(no transitions available)"];
        console.log([`issue: ${issueIdOrKey}`, "transitions:", ...lines].join("\n"));
        return;
      }

      const result = await client.transitionJiraIssue(
        issueIdOrKey,
        { to: flags.to, resolution: flags.resolution, fields, comment },
        { dryRun: flags["dry-run"] }
      );
      const failed = result.status === "transitioned_with_errors";
      const json = failed ? { ...result, hint: missingCommentHint(result.key) } : result;
      console.log(flags.json ? JSON.stringify(json, null, 2) : formatMove(result).join("\n"));
      // The issue moved but the comment did not stick; exit non-zero without inviting a second move.
      if (failed) process.exit(1);
    } catch (err) {
      handleError(err, flags.json);
    }
  },
});
