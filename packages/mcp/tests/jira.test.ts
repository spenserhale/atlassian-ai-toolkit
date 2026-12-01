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
