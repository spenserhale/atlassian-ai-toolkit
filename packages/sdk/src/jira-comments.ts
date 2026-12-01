/** Jira comments: the request payload, and the short form commands print. */
import { isAdfDocument, markdownToAdf, plainTextToAdf } from "./adf.js";
import { adfToPlainText } from "./adf-markdown.js";
import { cutExcerpt } from "./confluence-support.js";
import { AtlassianFieldError } from "./errors.js";
import type { JiraComment, JiraCommentInput, JiraCommentPayload, JiraCommentSummary, JiraCommentWriteResult } from "./types.js";

/** Length of a comment preview. */
const PREVIEW_CHARS = 100;

/**
 * Builds the body for a comment write. An edit passes the `existing` comment so its visibility goes
 * back with the new text: Jira does not document what a write without one does to a restricted
 * comment, and losing the restriction would show it to everyone who can see the issue. A reply takes
 * its parent's visibility, and Jira rejects one that sends its own.
 */
export function buildJiraCommentPayload(input: JiraCommentInput, existing?: JiraComment): JiraCommentPayload {
  if (input.body.trim().length === 0) throw new AtlassianFieldError("The comment body is empty", "comment_body_required");
  const isReply = existing?.parentId !== undefined && existing.parentId !== null;
  const visibility = isReply ? undefined : existing?.visibility;
  return {
    body: input.format === "plain" ? plainTextToAdf(input.body) : markdownToAdf(input.body),
    ...(visibility ? { visibility } : {}),
  };
}

/** What adding a comment would send. It takes no client, so a caller needs no credentials to preview one. */
export function previewJiraComment(issue: string, input: JiraCommentInput): JiraCommentWriteResult {
  return { issue, status: "dry_run", payload: buildJiraCommentPayload(input) };
}

/** A comment body's visible text on one line; empty when it is not a document. */
export function jiraCommentText(body: unknown): string {
  if (!isAdfDocument(body) || !Array.isArray(body.content)) return "";
  return adfToPlainText(body).replace(/\s+/g, " ").trim();
}

export function summarizeJiraComment(comment: JiraComment): JiraCommentSummary {
  return {
    id: comment.id,
    author: comment.author?.displayName ?? comment.author?.accountId ?? "unknown",
    created: comment.created,
    preview: cutExcerpt(jiraCommentText(comment.body), PREVIEW_CHARS),
  };
}
