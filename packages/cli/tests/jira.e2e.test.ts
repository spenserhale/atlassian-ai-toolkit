import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { plainTextToAdf } from "@atlassian-ai-toolkit/sdk";

const BIN = resolve(import.meta.dir, "../src/bin.ts");
const cleanups: Array<() => void> = [];

// Each test spawns a fresh Bun process.
setDefaultTimeout(20_000);

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "atlassian-cli-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function tempFile(content: string): string {
  const path = join(tempDir(), "body.txt");
  writeFileSync(path, content);
  return path;
}

interface Recorded {
  readonly method: string;
  readonly path: string;
  readonly body: unknown;
}

interface Jira {
  readonly url: string;
  readonly requests: Recorded[];
}

/** A local stand-in for Jira that records every request and refuses the ones a test did not expect. */
function startJira(routes: Record<string, unknown>): Jira {
  const requests: Recorded[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const text = await request.text();
      const recorded = { method: request.method, path: `${url.pathname}${url.search}`, body: text.length > 0 ? JSON.parse(text) : undefined };
      requests.push(recorded);
      const route = `${recorded.method} ${recorded.path.replace("/rest/api/3/issue", "")}`;
      if (!(route in routes)) return Response.json({ errorMessages: [`unexpected ${route}`], errors: {} }, { status: 500 });
      const reply = routes[route];
      return reply === null ? new Response(null, { status: 204 }) : reply instanceof Response ? reply : Response.json(reply);
    },
  });
  cleanups.push(() => void server.stop(true));
  return { url: `http://127.0.0.1:${server.port}`, requests };
}

/** Spawns the CLI with the keychain lookup off, pointed at the mock when one is given and at nothing otherwise. */
async function runCli(args: string[], opts: { jira?: Jira; stdin?: string } = {}): Promise<{ code: number; stdout: string; stderr: string; json: () => Record<string, never> }> {
  const credentials: Record<string, string> =
    opts.jira === undefined ? {} : { ATLASSIAN_SITE_URL: opts.jira.url, ATLASSIAN_EMAIL: "user@example.com", ATLASSIAN_API_TOKEN: "test-token" };
  const proc = Bun.spawn(["bun", BIN, ...args], {
    cwd: tempDir(),
    env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", ATLASSIAN_KEYCHAIN: "0", ...credentials },
    stdin: opts.stdin === undefined ? "ignore" : new Blob([opts.stdin]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { code, stdout, stderr, json: () => JSON.parse(stdout) };
}

const text = (value: string) => ({ type: "paragraph", content: [{ type: "text", text: value }] });

const comment = {
  id: "10001",
  author: { accountId: "abc", displayName: "Ada Lovelace" },
  body: plainTextToAdf("Root cause found.\n\nFix is live."),
  created: "2026-12-01T08:00:00.000-0800",
  updated: "2026-12-01T08:00:00.000-0800",
};

const writes = (jira: Jira) => jira.requests.filter((request) => request.method !== "GET").map((request) => request.method);

describe("jira comment add", () => {
  it("previews a plain body with no credentials, keeping a === fence as its own literal paragraph", async () => {
    const path = tempFile("line one\n\n===\n\nline two");
    const result = await runCli(["jira", "comment", "add", "DMP-1", "--body-file", path, "--format", "plain", "--dry-run", "--json"]);

    expect(result.code).toBe(0);
    expect(result.json()).toEqual({
      issue: "DMP-1",
      status: "dry_run",
      payload: { body: { type: "doc", version: 1, content: [text("line one"), text("==="), text("line two")] } },
    } as never);
  });

  it("prints the payload of a dry run as text too", async () => {
    const result = await runCli(["jira", "comment", "add", "DMP-1", "--body", "# Hi", "--format", "plain", "--dry-run"]);

    expect(result.stdout).toBe('status: dry_run\nissue: DMP-1\npayload: {"body":{"type":"doc","version":1,"content":[{"type":"paragraph","content":[{"type":"text","text":"# Hi"}]}]}}\n');
  });

  it("posts markdown by default and prints the id, created time, and link", async () => {
    const jira = startJira({ "POST /DMP-1/comment": comment });
    const result = await runCli(["jira", "comment", "add", "DMP-1", "--body", "- one"], { jira });

    expect(result.code).toBe(0);
    expect(jira.requests[0]?.body).toEqual({ body: { type: "doc", version: 1, content: [{ type: "bulletList", content: [{ type: "listItem", content: [text("one")] }] }] } });
    expect(result.stdout).toBe(
      `status: created\nissue: DMP-1\ncomment: 10001\ncreated: 2026-12-01T08:00:00.000-0800\nurl: ${jira.url}/browse/DMP-1?focusedCommentId=10001\n`
    );
  });

  it("prints the same as JSON", async () => {
    const jira = startJira({ "POST /DMP-1/comment": comment });
    const result = await runCli(["jira", "comment", "add", "DMP-1", "--body", "x", "--json"], { jira });

    expect(result.json()).toEqual({
      issue: "DMP-1",
      status: "created",
      id: "10001",
      created: "2026-12-01T08:00:00.000-0800",
      updated: "2026-12-01T08:00:00.000-0800",
      url: `${jira.url}/browse/DMP-1?focusedCommentId=10001`,
    } as never);
  });

  it("reads the body from stdin with --body-file -", async () => {
    const result = await runCli(["jira", "comment", "add", "DMP-1", "--body-file", "-", "--format", "plain", "--dry-run", "--json"], { stdin: "from stdin\n" });

    expect(result.json()).toMatchObject({ payload: { body: { content: [text("from stdin")] } } });
  });

  it("reports bad input as JSON with a non-zero exit, before any request", async () => {
    const add = (...args: string[]) => runCli(["jira", "comment", "add", "DMP-1", "--json", ...args]);

    const missing = await add();
    expect(missing.code).toBe(2);
    expect(missing.json()).toMatchObject({ status: "error", code: "usage_error", message: "Provide the comment with --body or --body-file" });

    const both = await add("--body", "x", "--body-file", "y");
    expect(both.code).toBe(2);
    expect(both.json()).toMatchObject({ status: "error", code: "usage_error", message: "Pass either --body or --body-file, not both" });

    const format = await add("--body", "x", "--format", "html");
    expect(format.code).toBe(2);
    expect(format.json()).toMatchObject({ status: "error", code: "usage_error", valid_values: ["markdown", "plain"] });

    const file = await add("--body-file", "/no/such/file");
    expect(file.code).toBe(2);
    expect(file.json()).toMatchObject({ status: "error", code: "usage_error" });

    const empty = await add("--body", " \n", "--dry-run");
    expect(empty.code).toBe(1);
    expect(empty.json()).toMatchObject({ status: "error", code: "comment_body_required" });
  });

  it("reports a missing issue as JSON", async () => {
    const jira = startJira({
      "POST /DMP-9/comment": Response.json({ errorMessages: ["Issue does not exist or you do not have permission to see it."], errors: {} }, { status: 404 }),
    });
    const result = await runCli(["jira", "comment", "add", "DMP-9", "--body", "x", "--json"], { jira });

    expect(result.code).toBe(1);
    expect(result.json()).toEqual({ status: "error", code: "not_found", message: "Issue does not exist or you do not have permission to see it." } as never);
  });
});

describe("jira comment list", () => {
  const route = "GET /DMP-1/comment?startAt=0&maxResults=100&orderBy=created";

  it("prints id, author, created, and a one-line preview", async () => {
    const jira = startJira({ [route]: { total: 1, comments: [comment] } });
    const result = await runCli(["jira", "comment", "list", "DMP-1"], { jira });

    expect(result.stdout).toBe("issue: DMP-1\ncomments[1]:\n- 10001  Ada Lovelace  2026-12-01T08:00:00.000-0800  Root cause found. Fix is live.\n");
  });

  it("says when there are none", async () => {
    const jira = startJira({ [route]: { total: 0, comments: [] } });

    expect((await runCli(["jira", "comment", "list", "DMP-1"], { jira })).stdout).toBe("issue: DMP-1\ncomments[0]:\n");
  });

  it("returns the full comment objects as JSON", async () => {
    const jira = startJira({ [route]: { total: 1, comments: [comment] } });
    const result = await runCli(["jira", "comment", "list", "DMP-1", "--json"], { jira });

    expect(result.json()).toEqual({ issue: "DMP-1", total: 1, comments: [comment] } as never);
  });
});

describe("jira comment edit", () => {
  const edited = { ...comment, updated: "2026-12-01T09:30:00.000-0800" };

  it("replaces the text and prints the id, updated time, and link", async () => {
    const jira = startJira({ "GET /DMP-1/comment/10001": comment, "PUT /DMP-1/comment/10001": edited });
    const result = await runCli(["jira", "comment", "edit", "DMP-1", "10001", "--body", "===", "--format", "plain"], { jira });

    expect(result.code).toBe(0);
    expect(jira.requests.at(-1)).toMatchObject({ method: "PUT", body: { body: { content: [text("===")] } } });
    expect(result.stdout).toBe(
      `status: updated\nissue: DMP-1\ncomment: 10001\nupdated: 2026-12-01T09:30:00.000-0800\nurl: ${jira.url}/browse/DMP-1?focusedCommentId=10001\n`
    );
  });

  it("writes nothing on a dry run", async () => {
    const jira = startJira({ "GET /DMP-1/comment/10001": comment });
    const result = await runCli(["jira", "comment", "edit", "DMP-1", "10001", "--body", "x", "--dry-run", "--json"], { jira });

    expect(writes(jira)).toEqual([]);
    expect(result.json()).toMatchObject({ issue: "DMP-1", status: "dry_run", id: "10001", payload: { body: { content: [text("x")] } } });
  });

  it("reports a bad comment id as JSON", async () => {
    const jira = startJira({});
    const result = await runCli(["jira", "comment", "edit", "DMP-1", "..", "--body", "x", "--json"], { jira });

    expect(result.code).toBe(1);
    expect(result.json()).toMatchObject({ status: "error", code: "invalid_comment_id" });
    expect(jira.requests).toEqual([]);
  });
});

describe("jira comment delete", () => {
  const label = { id: "10001", author: "Ada Lovelace", created: "2026-12-01T08:00:00.000-0800", preview: "Root cause found. Fix is live." };

  it("previews by default, and with --dry-run even alongside --force", async () => {
    for (const flags of [[], ["--dry-run"], ["--dry-run", "--force"]]) {
      const jira = startJira({ "GET /DMP-1/comment/10001": comment, "DELETE /DMP-1/comment/10001": null });
      const result = await runCli(["jira", "comment", "delete", "DMP-1", "10001", "--json", ...flags], { jira });

      expect(result.code).toBe(0);
      expect(writes(jira)).toEqual([]);
      expect(result.json()).toMatchObject({ status: "dry_run", issue: "DMP-1", wouldDelete: label });
    }
  });

  it("shows what it would delete and how, as text", async () => {
    const jira = startJira({ "GET /DMP-1/comment/10001": comment });
    const result = await runCli(["jira", "comment", "delete", "DMP-1", "10001"], { jira });

    expect(result.stdout).toBe(
      "status: dry_run\nissue: DMP-1\nwould_delete: 10001  Ada Lovelace  2026-12-01T08:00:00.000-0800  Root cause found. Fix is live.\nhint: Pass --force to permanently delete this comment.\n"
    );
  });

  it("deletes with --force", async () => {
    const jira = startJira({ "GET /DMP-1/comment/10001": comment, "DELETE /DMP-1/comment/10001": null });
    const result = await runCli(["jira", "comment", "delete", "DMP-1", "10001", "--force", "--json"], { jira });

    expect(result.code).toBe(0);
    expect(writes(jira)).toEqual(["DELETE"]);
    expect(result.json()).toEqual({ status: "deleted", issue: "DMP-1", comment: label } as never);
  });

  it("reports a missing comment as JSON and deletes nothing", async () => {
    const jira = startJira({ "GET /DMP-1/comment/10001": Response.json({ errorMessages: ["Can not find a comment for the id: 10001."], errors: {} }, { status: 404 }) });
    const result = await runCli(["jira", "comment", "delete", "DMP-1", "10001", "--force", "--json"], { jira });

    expect(result.code).toBe(1);
    expect(result.json()).toMatchObject({ status: "error", code: "not_found" });
    expect(writes(jira)).toEqual([]);
  });
});

const LIST = "GET /DMP-1/transitions?expand=transitions.fields";
const READ = "GET /DMP-1?fields=status%2Cresolution%2Cresolutiondate";
const transitions = {
  transitions: [
    { id: "21", name: "Testing", to: { id: "10004", name: "Testing", statusCategory: { key: "indeterminate", name: "In Progress" } }, hasScreen: false, fields: {} },
    {
      id: "31",
      name: "Done",
      to: { id: "10002", name: "Done", statusCategory: { key: "done", name: "Done" } },
      hasScreen: true,
      fields: {
        resolution: { required: true, name: "Resolution", schema: { type: "resolution", system: "resolution" }, allowedValues: [{ name: "Done" }, { name: "Won't Do" }] },
        customfield_13841: { required: false, name: "Task Category", schema: { type: "option" }, allowedValues: [{ value: "Support" }] },
      },
    },
  ],
};
const closed = { id: "1", key: "DMP-1", fields: { status: { name: "Done", statusCategory: { key: "done", name: "Done" } }, resolution: { name: "Done" }, resolutiondate: "2026-12-01T09:15:00.000-0800" } };

describe("jira transition --list", () => {
  it("lists the target status, category, and screen fields, and the allowed resolutions", async () => {
    const expected =
      "issue: DMP-1\ntransitions:\n- 21  Testing  -> Testing [In Progress]\n- 31  Done  -> Done [Done]\n    fields: customfield_13841 (Task Category), resolution (Resolution)*\n    resolution: Done, Won't Do\n";
    // 0.11.0 listed with no flag at all, so that still works.
    for (const flags of [["--list"], []]) {
      const jira = startJira({ [LIST]: transitions });
      expect((await runCli(["jira", "transition", "DMP-1", ...flags], { jira })).stdout).toBe(expected);
    }
  });

  it("marks each field required or not in JSON", async () => {
    const jira = startJira({ [LIST]: transitions });
    const result = await runCli(["jira", "transition", "DMP-1", "--list", "--json"], { jira });

    expect(result.json()).toMatchObject({
      issue: "DMP-1",
      transitions: [
        { id: "21", to: { name: "Testing", category: "In Progress" }, hasScreen: false, fields: [] },
        {
          id: "31",
          name: "Done",
          to: { name: "Done", category: "Done" },
          fields: [
            { id: "customfield_13841", required: false },
            { id: "resolution", required: true, allowedValues: ["Done", "Won't Do"] },
          ],
        },
      ],
    });
  });

  it("refuses flags that contradict it or that only a move takes", async () => {
    const run = (...args: string[]) => runCli(["jira", "transition", "DMP-1", "--json", ...args]);

    const both = await run("--list", "--to", "Done");
    expect(both.code).toBe(2);
    expect(both.json()).toMatchObject({ code: "usage_error", message: "Pass either --list or --to, not both" });

    const move = await run("--resolution", "Done", "--comment", "x", "--dry-run");
    expect(move.code).toBe(2);
    expect(move.json()).toMatchObject({ code: "usage_error", message: "--resolution, --comment, --dry-run need --to <transition>" });

    const format = await run("--to", "Done", "--format", "plain");
    expect(format.code).toBe(2);
    expect(format.json()).toMatchObject({ code: "usage_error", message: "--format needs --comment or --comment-file" });

    const comments = await run("--to", "Done", "--comment", "x", "--comment-file", "y");
    expect(comments.code).toBe(2);
    expect(comments.json()).toMatchObject({ code: "usage_error", message: "Pass either --comment or --comment-file, not both" });
  });
});

describe("jira transition --to", () => {
  it("prints the transition id and full payload on a dry run, and sends nothing", async () => {
    const jira = startJira({ [LIST]: transitions });
    const path = tempFile("Internal\n\n===\n\nHi Dana");
    const args = ["jira", "transition", "DMP-1", "--to", "done", "--resolution", "done", "--field", "Task Category=support", "--comment-file", path, "--format", "plain", "--dry-run"];
    const payload = {
      transition: { id: "31" },
      fields: { customfield_13841: { value: "Support" }, resolution: { name: "Done" } },
      update: { comment: [{ add: { body: { type: "doc", version: 1, content: [text("Internal"), text("==="), text("Hi Dana")] } } }] },
    };

    const json = await runCli([...args, "--json"], { jira });
    expect(json.code).toBe(0);
    expect(json.json()).toMatchObject({ key: "DMP-1", status: "dry_run", transition: { id: "31" }, payload });

    const plain = await runCli(args, { jira });
    expect(plain.stdout).toContain("status: dry_run\nissue: DMP-1\ntransition: 31 Done -> Done\n");
    expect(plain.stdout).toContain(`payload: ${JSON.stringify(payload)}`);
    expect(writes(jira)).toEqual([]);
  });

  it("moves the issue and prints the status, resolution, and resolution date Jira now holds", async () => {
    const jira = startJira({ [LIST]: transitions, "POST /DMP-1/transitions": null, [READ]: closed });
    const result = await runCli(["jira", "transition", "DMP-1", "--to", "Done", "--resolution", "Done"], { jira });

    expect(result.code).toBe(0);
    expect(jira.requests.find((request) => request.method === "POST")?.body).toEqual({ transition: { id: "31" }, fields: { resolution: { name: "Done" } } });
    expect(result.stdout).toBe(
      'status: transitioned\nissue: DMP-1\ntransition: 31 Done -> Done\n- resolution (Resolution): {"name":"Done"}\nissue_status: Done\nresolution: Done\nresolution_date: 2026-12-01T09:15:00.000-0800\n'
    );
  });

  it("prints an unresolved issue as none", async () => {
    const jira = startJira({ [LIST]: transitions, "POST /DMP-1/transitions": null, [READ]: { id: "1", key: "DMP-1", fields: { status: { name: "Testing" }, resolution: null, resolutiondate: null } } });
    const result = await runCli(["jira", "transition", "DMP-1", "--to", "Testing"], { jira });

    expect(result.stdout).toBe("status: transitioned\nissue: DMP-1\ntransition: 21 Testing -> Testing\nissue_status: Testing\nresolution: none\nresolution_date: none\n");
  });

  it("prints the comment it attached", async () => {
    const jira = startJira({ [LIST]: transitions, "POST /DMP-1/transitions": null, [READ]: closed, "GET /DMP-1/comment?orderBy=-created&maxResults=20": { comments: [{ ...comment, body: plainTextToAdf("Shipped") }] } });
    const result = await runCli(["jira", "transition", "DMP-1", "--to", "Done", "--resolution", "Done", "--comment", "Shipped"], { jira });

    expect(result.code).toBe(0);
    expect(result.stdout).toContain(`comment: 10001\ncomment_url: ${jira.url}/browse/DMP-1?focusedCommentId=10001\n`);
  });

  it("exits non-zero when the issue moved but the comment is missing", async () => {
    const jira = startJira({ [LIST]: transitions, "POST /DMP-1/transitions": null, [READ]: closed, "GET /DMP-1/comment?orderBy=-created&maxResults=20": { comments: [] } });
    const args = ["jira", "transition", "DMP-1", "--to", "Done", "--resolution", "Done", "--comment", "Shipped"];

    const json = await runCli([...args, "--json"], { jira });
    expect(json.code).toBe(1);
    expect(json.json()).toMatchObject({
      status: "transitioned_with_errors",
      issue: { status: "Done" },
      commentError: expect.any(String),
      hint: "Check `jira comment list DMP-1`, then post it with `jira comment add DMP-1`.",
    });

    const plain = await runCli(args, { jira });
    expect(plain.code).toBe(1);
    expect(plain.stdout).toContain("status: transitioned_with_errors\n");
    expect(plain.stdout).toContain("comment_error: ");
    expect(plain.stdout).toContain("hint: Check `jira comment list DMP-1`, then post it with `jira comment add DMP-1`.\n");
  });

  it("prints a warning, and succeeds, when the move could not be confirmed", async () => {
    const jira = startJira({ [LIST]: transitions, "POST /DMP-1/transitions": null });
    const result = await runCli(["jira", "transition", "DMP-1", "--to", "Testing"], { jira });

    expect(result.code).toBe(0);
    expect(result.stdout).toContain("status: transitioned\n");
    expect(result.stdout).toContain("warning: The issue moved but could not be re-read");
  });

  it("reports each refusal as JSON with its code and recovery data, and moves nothing", async () => {
    const jira = startJira({ [LIST]: { transitions: [...transitions.transitions, { id: "99", name: "Close", to: { name: "Testing" }, hasScreen: false, fields: {} }] } });
    const move = async (...args: string[]) => {
      const result = await runCli(["jira", "transition", "DMP-1", "--json", ...args], { jira });
      expect(result.code).toBe(1);
      return result.json();
    };

    expect(await move("--to", "Blocked")).toMatchObject({ status: "error", code: "transition_not_found", details: { available: [{ id: "21" }, { id: "31" }, { id: "99" }] } });
    expect(await move("--to", "testing")).toMatchObject({ status: "error", code: "ambiguous_transition", details: { candidates: [{ id: "21" }, { id: "99" }] } });
    expect(await move("--to", "Done")).toMatchObject({
      status: "error",
      code: "resolution_required",
      details: { allowedValues: ["Done", "Won't Do"] },
      hint: "Pass --resolution with one of the allowed values.",
    });
    expect(await move("--to", "Done", "--resolution", "Fixed")).toMatchObject({ status: "error", code: "field_value_not_allowed", details: { allowedValues: ["Done", "Won't Do"] } });
    expect(await move("--to", "Done", "--resolution", "Done", "--field", "Story Points=3", "--field", "Sprint=42")).toMatchObject({
      status: "error",
      code: "field_not_on_screen",
      details: { fields: ["Story Points", "Sprint"] },
      hint: 'Set with `jira edit DMP-1 --field "Story Points=<value>" --field "Sprint=<value>"` instead.',
    });
    expect(await move("--to", "99", "--comment", "x")).toMatchObject({
      status: "error",
      code: "comment_not_on_screen",
      hint: "Move DMP-1 without a comment, then run `jira comment add DMP-1`.",
    });
    expect(await move("--to", "Done", "--resolution", "Done", "--comment", "")).toMatchObject({ status: "error", code: "comment_body_required" });
    expect(writes(jira)).toEqual([]);
  });
});

describe("error hints", () => {
  it("print on their own line as text", async () => {
    const jira = startJira({ [LIST]: transitions });
    const result = await runCli(["jira", "transition", "DMP-1", "--to", "Done"], { jira });

    expect(result.code).toBe(1);
    expect(result.stderr).toContain("hint: Pass --resolution with one of the allowed values.\n");
  });
});

describe("help", () => {
  const help = async (...args: string[]) => (await runCli([...args, "--help"])).stdout;

  it("lists comment and transition under jira", async () => {
    const stdout = await help("jira");

    expect(stdout).toMatch(/^ {2}comment +\S.*$/m);
    expect(stdout).toMatch(/^ {2}transition +\S.*$/m);
    expect(stdout).toContain("atlassian jira comment add|list|edit|delete ...");
  });

  it("describes every comment command and its arguments", async () => {
    expect(await help("jira", "comment")).toMatch(/add +\S[\s\S]*list +\S[\s\S]*edit +\S[\s\S]*delete +\S/);
    for (const command of ["add", "edit"]) {
      const stdout = await help("jira", "comment", command);
      for (const flag of ["--body", "--body-file", "--format", "--dry-run", "--json"]) expect(stdout).toContain(flag);
      expect(stdout).toContain("plain");
    }
    expect(await help("jira", "comment", "edit")).toContain("<key> <comment-id>");
    expect(await help("jira", "comment", "delete")).toContain("--force");
    expect(await help("jira", "comment", "list")).toContain("<key>");
  });

  it("describes transition's flags", async () => {
    const stdout = await help("jira", "transition");

    for (const flag of ["--list", "--to", "--resolution", "--field", "--comment", "--comment-file", "--format", "--dry-run", "--json"]) expect(stdout).toContain(flag);
  });
});
