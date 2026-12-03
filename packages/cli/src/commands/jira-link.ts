import { buildCommand, buildRouteMap } from "@stricli/core";
import { AtlassianClient, loadConfig } from "@atlassian-ai-toolkit/sdk";
import type { JiraIssueLinkSummary, JiraIssueLinkWriteResult } from "@atlassian-ai-toolkit/sdk";
import { handleError } from "../errors.js";

interface JsonFlag {
  readonly json: boolean;
}

interface AddFlags extends JsonFlag {
  readonly type: string;
  readonly "dry-run": boolean;
}

interface DeleteFlags extends JsonFlag {
  readonly "dry-run": boolean;
  readonly force: boolean;
}

const jsonFlag = { kind: "boolean", brief: "Output as JSON", default: false } as const;
const keyParameter = { brief: "Issue key or ID", parse: String, placeholder: "key" } as const;

async function getClient(): Promise<AtlassianClient> {
  return new AtlassianClient(await loadConfig());
}

function print(value: unknown, json: boolean, lines: readonly string[]): void {
  console.log(json ? JSON.stringify(value, null, 2) : lines.join("\n"));
}

function formatLink(link: JiraIssueLinkSummary): string {
  const other = [link.issue.key, link.issue.summary ?? "", link.issue.status ? `(${link.issue.status})` : ""].filter((part) => part.length > 0).join(" ");
  return `${link.id}  ${link.relation}  ${other}`;
}

function printAdd(result: JiraIssueLinkWriteResult, json: boolean): void {
  const lines = [`status: ${result.status}`];
  if (result.id !== undefined) lines.push(`link: ${result.id}`);
  lines.push(`sentence: ${result.sentence}`, `type: ${result.type.name}`);
  if (result.status === "dry_run" && result.payload !== undefined) lines.push(`payload: ${JSON.stringify(result.payload)}`);
  for (const warning of result.warnings ?? []) lines.push(`warning: ${warning}`);
  print(result, json, lines);
}

const addCommand = buildCommand({
  docs: {
    brief: "Link two issues so it reads <key> <type> <target-key>; --dry-run checks without linking",
    fullDescription: [
      "--type takes a link type name or either of its phrases, any case: \"relates to\", \"blocks\", \"is blocked by\",",
      "\"Duplicate\". A phrase links in its own direction, so \"is blocked by\" links the other way round from \"blocks\".",
      "`jira link types` lists the site's types. A link that already exists is reported as status exists, and",
      "nothing is sent, so a retry is safe.",
      "",
      "Examples:",
      '  atlassian jira link add DMP-2700 DMP-2636 --type "relates to"',
      '  atlassian jira link add DMP-2700 DMP-2636 --type "is blocked by" --dry-run --json',
    ].join("\n"),
  },
  parameters: {
    flags: {
      type: { kind: "parsed", parse: String, brief: "Link type or phrase, for example \"relates to\" or \"blocks\"" },
      "dry-run": { kind: "boolean", brief: "Resolve and check the link without creating it", default: false },
      json: jsonFlag,
    },
    positional: {
      kind: "tuple",
      parameters: [keyParameter, { brief: "The issue to link to", parse: String, placeholder: "target-key" }],
    },
  },
  async func(this: void, flags: AddFlags, issue: string, target: string) {
    try {
      const result = await (await getClient()).addJiraIssueLink({ issue, relation: flags.type, target }, { dryRun: flags["dry-run"] });
      printAdd(result, flags.json);
    } catch (err) {
      handleError(err, flags.json);
    }
  },
});

const listCommand = buildCommand({
  docs: {
    brief: "List an issue's links: link id, relation, and the other issue",
    fullDescription: "Each link reads from this issue, for example `10231  is blocked by  DMP-2636 Fix login (In Progress)`.",
  },
  parameters: {
    flags: { json: jsonFlag },
    positional: { kind: "tuple", parameters: [keyParameter] },
  },
  async func(this: void, flags: JsonFlag, issueIdOrKey: string) {
    try {
      const result = await (await getClient()).listJiraIssueLinks(issueIdOrKey);
      print(result, flags.json, [`issue: ${result.issue}`, `links[${result.total}]:`, ...result.links.map((link) => `- ${formatLink(link)}`)]);
    } catch (err) {
      handleError(err, flags.json);
    }
  },
});

const deleteCommand = buildCommand({
  docs: {
    brief: "Remove a link between two issues; previews unless --force is set",
    fullDescription: "Shows the link that would be removed. Removing it needs --force; --dry-run previews even with it. The issues are not changed otherwise.",
  },
  parameters: {
    flags: {
      "dry-run": { kind: "boolean", brief: "Show what would be removed without removing it", default: false },
      force: { kind: "boolean", brief: "Required to remove the link", default: false },
      json: jsonFlag,
    },
    positional: { kind: "tuple", parameters: [{ brief: "Link ID, as `jira link list` prints it", parse: String, placeholder: "link-id" }] },
  },
  async func(this: void, flags: DeleteFlags, linkId: string) {
    try {
      const result = await (await getClient()).deleteJiraIssueLink(linkId, { dryRun: flags["dry-run"] || !flags.force });
      if (result.status === "deleted") {
        print(result, flags.json, ["status: deleted", `link: ${result.id}`, `sentence: ${result.sentence}`]);
        return;
      }
      const hint = "Pass --force to remove this link.";
      const { status, ...wouldDelete } = result;
      print({ status, wouldDelete, hint }, flags.json, ["status: dry_run", `would_delete: ${result.id}  ${result.sentence}`, `hint: ${hint}`]);
    } catch (err) {
      handleError(err, flags.json);
    }
  },
});

const typesCommand = buildCommand({
  docs: {
    brief: "List the site's link types with their outward and inward phrases",
    fullDescription: "Any name or phrase listed here works as `jira link add --type`.",
  },
  parameters: { flags: { json: jsonFlag } },
  async func(this: void, flags: JsonFlag) {
    try {
      const types = await (await getClient()).listJiraIssueLinkTypes();
      print({ total: types.length, linkTypes: types }, flags.json, [
        `link_types[${types.length}]:`,
        ...types.map((type) => `- ${type.id}  ${type.name}  outward: ${type.outward}  inward: ${type.inward}`),
      ]);
    } catch (err) {
      handleError(err, flags.json);
    }
  },
});

export const jiraLinkRoutes = buildRouteMap({
  routes: {
    add: addCommand,
    list: listCommand,
    delete: deleteCommand,
    types: typesCommand,
  },
  docs: {
    brief: "Link issues to each other, list their links, or remove one",
  },
});
