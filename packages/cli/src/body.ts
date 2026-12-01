import { readFile } from "node:fs/promises";
import type { ConfluenceBodyFormat, JiraCommentFormat } from "@atlassian-ai-toolkit/sdk";
import { UsageError } from "./errors.js";

/** The markdown constructs that round-trip, listed in each body-taking command's help. */
export const SUPPORTED_MARKDOWN =
  "Markdown: # headings, paragraphs, **bold** *em* ~~strike~~ `code` [link](url), \\ escapes, - / 1. lists (nested),\n" +
  "- [ ] / - [x] tasks, ``` fenced code ```, > quotes, ---, | GitHub | tables | (one header row, inline cells).\n" +
  "Marks do not nest. [[cf:...]] placeholders from a read cannot be written back.";

/** What each comment format does, listed in the help of every command that takes one. */
export const COMMENT_FORMATS =
  "--format markdown (default) converts headings, lists, tables, code, and inline marks, as `jira create` does.\n" +
  "--format plain parses nothing: a blank line ends a paragraph, a newline is a line break, and characters\n" +
  "such as ===, #, *, -, and > stay as typed.";

export function parseCommentFormat(value: string | undefined): JiraCommentFormat {
  if (value === undefined) return "markdown";
  if (value === "markdown" || value === "plain") return value;
  throw new UsageError(`--format must be markdown or plain (got: "${value}")`, undefined, ["markdown", "plain"]);
}

export function parseBodyFormat(value: string | undefined, fallback: ConfluenceBodyFormat = "markdown"): ConfluenceBodyFormat {
  if (value === undefined) return fallback;
  if (value === "markdown" || value === "storage" || value === "adf") return value;
  throw new UsageError(`--format must be markdown, storage, or adf (got: "${value}")`, undefined, ["markdown", "storage", "adf"]);
}

/** Reads text given inline or as a file path (`-` reads stdin). Returns undefined when neither is given. */
export async function readText(text: string | undefined, path: string | undefined, [textFlag, fileFlag]: readonly [string, string]): Promise<string | undefined> {
  if (text !== undefined && path !== undefined) throw new UsageError(`Pass either ${textFlag} or ${fileFlag}, not both`);
  if (path === undefined) return text;
  if (path === "-") return await Bun.stdin.text();
  try {
    return await readFile(path, "utf8");
  } catch (err) {
    throw new UsageError(`${fileFlag} could not be read: ${path} (${err instanceof Error ? err.message : String(err)})`);
  }
}

/** Reads `--body` or `--body-file` (`-` reads stdin). Returns undefined when neither is given. */
export function readBody(flags: { readonly body?: string; readonly "body-file"?: string }): Promise<string | undefined> {
  return readText(flags.body, flags["body-file"], ["--body", "--body-file"]);
}

export function parsePositiveInt(value: string | undefined, flag: string): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) throw new UsageError(`${flag} must be a positive integer (got: "${value}")`);
  return parsed;
}
