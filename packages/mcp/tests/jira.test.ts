import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { FastMCP } from "fastmcp";
import { plainTextToAdf } from "@atlassian-ai-toolkit/sdk";
import { registerResourceTools } from "../src/tools/resources.js";

type Tool = { name: string; description?: string; parameters: { parse: (args: unknown) => unknown }; execute: (args: unknown) => Promise<string> };
type Call = { url: string; method: string; body: unknown };

const originalFetch = globalThis.fetch;
const credentials = {
  ATLASSIAN_SITE_URL: "https://example.atlassian.net",
  ATLASSIAN_EMAIL: "user@example.com",
  ATLASSIAN_API_TOKEN: "test-token",
  ATLASSIAN_KEYCHAIN: "0",
};
const originalEnv = Object.fromEntries(Object.keys(credentials).map((key) => [key, process.env[key]]));

beforeEach(() => {
  Object.assign(process.env, credentials);
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

const tools = new Map<string, Tool>();
const server = new FastMCP({ name: "s", version: "0.0.0" });
server.addTool = ((tool: Tool) => {
  tools.set(tool.name, tool);
}) as unknown as FastMCP["addTool"];
registerResourceTools(server);

/** Runs a tool the way the server does: defaults filled in from its parameters, output parsed as JSON. */
async function callTool(name: string, args: unknown): Promise<Record<string, unknown>> {
  const tool = tools.get(name);
  if (tool === undefined) throw new Error(`no tool named ${name}`);
  return JSON.parse(await tool.execute(tool.parameters.parse(args)));
}

function mockFetch(route: (call: Call) => unknown): Call[] {
  const calls: Call[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const call = { url: String(input), method: init?.method ?? "GET", body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined };
    calls.push(call);
    const body = route(call);
    return body === null ? new Response(null, { status: 204 }) : Response.json(body);
  }) as typeof fetch;
  return calls;
}

const comment = {
  id: "10001",
  author: { displayName: "Ada Lovelace" },
  body: plainTextToAdf("Root cause found."),
  created: "2026-12-01T08:00:00.000-0800",
  updated: "2026-12-01T08:00:00.000-0800",
};
const label = { id: "10001", author: "Ada Lovelace", created: "2026-12-01T08:00:00.000-0800", preview: "Root cause found." };

describe("jira comment tools", () => {
  it("adds a comment", async () => {
    const calls = mockFetch(() => comment);

    expect(await callTool("jira_add_comment", { issueIdOrKey: "DMP-1", body: "===", format: "plain" })).toMatchObject({ status: "created", issue: "DMP-1", id: "10001" });
    expect(calls).toEqual([{ url: "https://example.atlassian.net/rest/api/3/issue/DMP-1/comment", method: "POST", body: { body: plainTextToAdf("===") } }]);
  });

  it("previews an add without any request", async () => {
    const calls = mockFetch(() => comment);

    expect(await callTool("jira_add_comment", { issueIdOrKey: "DMP-1", body: "# Hi", dryRun: true })).toMatchObject({ status: "dry_run", payload: { body: { content: [{ type: "heading" }] } } });
    expect(calls).toEqual([]);
  });

  it("lists full comment objects", async () => {
    mockFetch(() => ({ total: 1, comments: [comment] }));

    expect(await callTool("jira_list_comments", { issueIdOrKey: "DMP-1" })).toEqual({ issue: "DMP-1", total: 1, comments: [comment] });
  });

  it("edits a comment, and writes nothing on a dry run", async () => {
    const calls = mockFetch(() => comment);

    expect(await callTool("jira_edit_comment", { issueIdOrKey: "DMP-1", commentId: "10001", body: "x", dryRun: true })).toMatchObject({ status: "dry_run" });
    expect(calls.map((call) => call.method)).toEqual(["GET"]);
    expect(await callTool("jira_edit_comment", { issueIdOrKey: "DMP-1", commentId: "10001", body: "x" })).toMatchObject({ status: "updated", id: "10001" });
    expect(calls.at(-1)?.method).toBe("PUT");
  });

  it("deletes a comment only with force and a matching confirm", async () => {
    const calls = mockFetch(({ method }) => (method === "DELETE" ? null : comment));
    const args = { issueIdOrKey: "DMP-1", commentId: "10001" };

    expect(await callTool("jira_delete_comment", args)).toMatchObject({ status: "dry_run", issue: "DMP-1", wouldDelete: label });
    expect(await callTool("jira_delete_comment", { ...args, force: true })).toMatchObject({ status: "confirmation_required", comment: label });
    expect(await callTool("jira_delete_comment", { ...args, force: true, confirm: "DMP-1" })).toMatchObject({ status: "confirmation_required" });
    expect(await callTool("jira_delete_comment", { ...args, confirm: "10001" })).toMatchObject({ status: "dry_run" });
    expect(calls.some((call) => call.method === "DELETE")).toBe(false);

    expect(await callTool("jira_delete_comment", { ...args, force: true, confirm: "10001" })).toEqual({ status: "deleted", issue: "DMP-1", comment: label });
    expect(calls.at(-1)).toMatchObject({ method: "DELETE", url: "https://example.atlassian.net/rest/api/3/issue/DMP-1/comment/10001" });
  });
});

describe("jira_transition_issue", () => {
  it("takes a resolution and a comment", async () => {
    const calls = mockFetch(() => ({
      transitions: [
        {
          id: "31",
          name: "Done",
          to: { name: "Done", statusCategory: { key: "done", name: "Done" } },
          hasScreen: true,
          fields: { resolution: { required: true, name: "Resolution", schema: { type: "resolution", system: "resolution" }, allowedValues: [{ name: "Done" }] } },
        },
      ],
    }));

    const result = await callTool("jira_transition_issue", { issueIdOrKey: "DMP-1", to: "Done", resolution: "Done", comment: "# Hi", commentFormat: "plain", dryRun: true });

    expect(result.payload).toEqual({
      transition: { id: "31" },
      fields: { resolution: { name: "Done" } },
      update: { comment: [{ add: { body: plainTextToAdf("# Hi") } }] },
    });
    expect(calls.map((call) => call.method)).toEqual(["GET"]);
  });
});

describe("jira issue link tools", () => {
  const relates = { id: "10003", name: "Relates", inward: "relates to", outward: "relates to" };
  const blocks = { id: "10000", name: "Blocks", inward: "is blocked by", outward: "blocks" };

  it("adds a link in the direction its phrase reads, and checks it on a dry run without writing", async () => {
    const calls = mockFetch(({ url }) => {
      if (url.endsWith("/issueLinkType")) return { issueLinkTypes: [blocks, relates] };
      if (url.endsWith("?fields=issuelinks")) return { id: "1", key: "DMP-2700", fields: { issuelinks: [] } };
      return { id: "2", key: "DMP-2636", fields: { summary: "Login fails" } };
    });

    const result = await callTool("jira_add_issue_link", { issue: "DMP-2700", relation: "is blocked by", target: "DMP-2636", dryRun: true });

    expect(result).toMatchObject({
      status: "dry_run",
      sentence: "DMP-2700 is blocked by DMP-2636",
      payload: { type: { id: "10000" }, inwardIssue: { key: "DMP-2636" }, outwardIssue: { key: "DMP-2700" } },
    });
    expect(calls.every((call) => call.method === "GET")).toBe(true);
  });

  it("lists an issue's links and the site's link types", async () => {
    mockFetch(({ url }) =>
      url.endsWith("/issueLinkType")
        ? { issueLinkTypes: [relates] }
        : { id: "1", key: "DMP-2700", fields: { issuelinks: [{ id: "20001", type: relates, outwardIssue: { key: "DMP-2636" } }] } }
    );

    expect(await callTool("jira_list_issue_links", { issueIdOrKey: "DMP-2700" })).toEqual({
      issue: "DMP-2700",
      total: 1,
      links: [{ id: "20001", type: "Relates", direction: "outward", relation: "relates to", issue: { key: "DMP-2636" } }],
    });
    expect(await callTool("jira_list_issue_link_types", {})).toEqual({ total: 1, linkTypes: [relates] });
  });

  it("removes a link only with force and a matching confirm", async () => {
    const standalone = { id: "20001", type: blocks, inwardIssue: { key: "DMP-2636" }, outwardIssue: { key: "DMP-2700" } };
    const calls = mockFetch(({ method }) => (method === "DELETE" ? null : standalone));
    const link = { id: "20001", type: "Blocks", sentence: "DMP-2636 blocks DMP-2700", inwardIssue: "DMP-2636", outwardIssue: "DMP-2700" };

    expect(await callTool("jira_delete_issue_link", { linkId: "20001" })).toMatchObject({ status: "dry_run", wouldDelete: link });
    expect(await callTool("jira_delete_issue_link", { linkId: "20001", force: true })).toMatchObject({ status: "confirmation_required", link });
    expect(calls.some((call) => call.method === "DELETE")).toBe(false);

    expect(await callTool("jira_delete_issue_link", { linkId: "20001", force: true, confirm: "20001" })).toEqual({ status: "deleted", ...link });
    expect(calls.at(-1)).toMatchObject({ method: "DELETE", url: "https://example.atlassian.net/rest/api/3/issueLink/20001" });
  });
});

describe("atlassian_get_current_user", () => {
  it("returns the signed-in user's account id and site", async () => {
    mockFetch(() => ({ accountId: "5b10ac8d82e05b22cc7d4ef5", displayName: "Ada Lovelace" }));

    expect(await callTool("atlassian_get_current_user", {})).toEqual({
      accountId: "5b10ac8d82e05b22cc7d4ef5",
      displayName: "Ada Lovelace",
      site: "https://example.atlassian.net",
    });
  });
});

describe("jira_list_sprints", () => {
  it("takes one state or several", async () => {
    const calls = mockFetch(() => ({ values: [], isLast: true }));

    await callTool("jira_list_sprints", { boardId: 42, state: ["active", "future"] });
    await callTool("jira_list_sprints", { boardId: 42, state: "closed" });

    expect(calls.map((call) => new URL(call.url).searchParams.get("state"))).toEqual(["active,future", "closed"]);
  });
});
