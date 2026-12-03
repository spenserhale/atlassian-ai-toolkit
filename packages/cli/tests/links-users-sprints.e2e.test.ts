import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const BIN = resolve(import.meta.dir, "../src/bin.ts");
const cleanups: Array<() => void> = [];

// Each test spawns a fresh Bun process.
setDefaultTimeout(20_000);

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

interface Recorded {
  readonly method: string;
  readonly path: string;
  readonly body: unknown;
}

interface Jira {
  readonly url: string;
  readonly requests: Recorded[];
}

/** A local stand-in for Jira, keyed by `METHOD /full/path?query`, that refuses requests a test did not expect. */
function startJira(routes: Record<string, unknown>): Jira {
  const requests: Recorded[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const text = await request.text();
      const recorded = { method: request.method, path: `${url.pathname}${url.search}`, body: text.length > 0 ? JSON.parse(text) : undefined };
      requests.push(recorded);
      const route = `${recorded.method} ${recorded.path}`;
      if (!(route in routes)) return Response.json({ errorMessages: [`unexpected ${route}`], errors: {} }, { status: 500 });
      const reply = routes[route];
      return reply === null ? new Response(null, { status: 204 }) : reply instanceof Response ? reply : Response.json(reply);
    },
  });
  cleanups.push(() => void server.stop(true));
  return { url: `http://127.0.0.1:${server.port}`, requests };
}

async function runCli(args: string[], jira?: Jira): Promise<{ code: number; stdout: string; stderr: string; json: () => Record<string, never> }> {
  const dir = mkdtempSync(join(tmpdir(), "atlassian-cli-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const credentials: Record<string, string> =
    jira === undefined ? {} : { ATLASSIAN_SITE_URL: jira.url, ATLASSIAN_EMAIL: "user@example.com", ATLASSIAN_API_TOKEN: "test-token" };
  const proc = Bun.spawn(["bun", BIN, ...args], {
    cwd: dir,
    env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", ATLASSIAN_KEYCHAIN: "0", ...credentials },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { code, stdout, stderr, json: () => JSON.parse(stdout) };
}

const relates = { id: "10003", name: "Relates", inward: "relates to", outward: "relates to" };
const blocks = { id: "10000", name: "Blocks", inward: "is blocked by", outward: "blocks" };
const linkTypes = { "GET /rest/api/3/issueLinkType": { issueLinkTypes: [blocks, relates] } };
const relatesLink = { id: "20001", type: relates, outwardIssue: { key: "DMP-2636", fields: { summary: "Login fails", status: { name: "In Progress" } } } };
const links = (entries: unknown[]) => ({ "GET /rest/api/3/issue/DMP-2700?fields=issuelinks": { id: "1", key: "DMP-2700", fields: { issuelinks: entries } } });
const target = { "GET /rest/api/3/issue/DMP-2636?fields=summary": { id: "2", key: "DMP-2636", fields: { summary: "Login fails" } } };

describe("jira link add", () => {
  it("checks the link on a dry run and prints the sentence and payload, sending nothing", async () => {
    const jira = startJira({ ...linkTypes, ...links([]), ...target });

    const result = await runCli(["jira", "link", "add", "DMP-2700", "DMP-2636", "--type", "is blocked by", "--dry-run"], jira);

    expect(result.code).toBe(0);
    expect(result.stdout).toContain("status: dry_run\n");
    expect(result.stdout).toContain("sentence: DMP-2700 is blocked by DMP-2636\n");
    expect(result.stdout).toContain('payload: {"type":{"id":"10000"},"inwardIssue":{"key":"DMP-2636"},"outwardIssue":{"key":"DMP-2700"}}');
    expect(jira.requests.some((request) => request.method === "POST")).toBe(false);
  });

  it("reports an existing link as exists, with its id", async () => {
    const jira = startJira({ ...linkTypes, ...links([relatesLink]), ...target });

    const result = await runCli(["jira", "link", "add", "DMP-2700", "DMP-2636", "--type", "relates to", "--json"], jira);

    expect(result.code).toBe(0);
    expect(result.json()).toMatchObject({ status: "exists", id: "20001", sentence: "DMP-2700 relates to DMP-2636" });
  });

  it("lists the link types when the relation is unknown", async () => {
    const jira = startJira({ ...linkTypes, ...links([]), ...target });

    const result = await runCli(["jira", "link", "add", "DMP-2700", "DMP-2636", "--type", "depends on", "--json"], jira);

    expect(result.code).toBe(1);
    expect(result.json()).toMatchObject({ status: "error", code: "link_type_not_found", details: { linkTypes: [{ name: "Blocks" }, { name: "Relates" }] } });
    expect(result.json().hint).toContain("jira link types");
  });
});

describe("jira link list, types, and delete", () => {
  it("lists links as read from the issue", async () => {
    const result = await runCli(["jira", "link", "list", "DMP-2700"], startJira(links([relatesLink])));

    expect(result.stdout).toBe("issue: DMP-2700\nlinks[1]:\n- 20001  relates to  DMP-2636 Login fails (In Progress)\n");
  });

  it("lists the site's link types with both phrases", async () => {
    const result = await runCli(["jira", "link", "types"], startJira(linkTypes));

    expect(result.stdout).toContain("- 10000  Blocks  outward: blocks  inward: is blocked by\n");
  });

  it("previews a delete unless --force is set", async () => {
    const standalone = { id: "20001", type: blocks, inwardIssue: { key: "DMP-2636" }, outwardIssue: { key: "DMP-2700" } };
    const jira = startJira({ "GET /rest/api/3/issueLink/20001": standalone, "DELETE /rest/api/3/issueLink/20001": null });

    const preview = await runCli(["jira", "link", "delete", "20001"], jira);
    expect(preview.stdout).toBe("status: dry_run\nwould_delete: 20001  DMP-2636 blocks DMP-2700\nhint: Pass --force to remove this link.\n");
    expect(jira.requests.some((request) => request.method === "DELETE")).toBe(false);

    const deleted = await runCli(["jira", "link", "delete", "20001", "--force", "--json"], jira);
    expect(deleted.json()).toMatchObject({ status: "deleted", id: "20001", sentence: "DMP-2636 blocks DMP-2700" });
    expect(jira.requests.at(-1)).toMatchObject({ method: "DELETE", path: "/rest/api/3/issueLink/20001" });
  });
});

describe("issuelinks through jira edit", () => {
  it("is refused with a hint to use jira link add", async () => {
    const jira = startJira({
      "GET /rest/api/3/issue/DMP-2700/editmeta": { fields: { issuelinks: { name: "Linked Issues", schema: { type: "array", items: "issuelinks", system: "issuelinks" } } } },
    });

    const result = await runCli(["jira", "edit", "DMP-2700", "--field", "issuelinks=DMP-2636", "--dry-run", "--json"], jira);

    expect(result.code).toBe(1);
    expect(result.json()).toMatchObject({ code: "issue_links_not_settable" });
    expect(result.json().hint).toContain("jira link add");
  });
});

describe("the signed-in user", () => {
  const myself = { accountId: "5b10ac8d82e05b22cc7d4ef5", displayName: "Ada Lovelace", emailAddress: "ada@example.com", timeZone: "Europe/London" };

  it("whoami prints the account id, name, email, time zone, and site", async () => {
    const jira = startJira({ "GET /rest/api/3/myself": myself });

    const result = await runCli(["whoami"], jira);

    expect(result.stdout).toBe(
      `account_id: ${myself.accountId}\ndisplay_name: Ada Lovelace\nemail: ada@example.com\ntime_zone: Europe/London\nsite: ${jira.url}\n`
    );
  });

  it("assignee=me resolves to the signed-in user, not a user search", async () => {
    const jira = startJira({
      "GET /rest/api/3/issue/DMP-2700/editmeta": { fields: { assignee: { name: "Assignee", schema: { type: "user", system: "assignee" } } } },
      "GET /rest/api/3/myself": myself,
    });

    const result = await runCli(["jira", "edit", "DMP-2700", "--field", "assignee=me", "--dry-run", "--json"], jira);

    expect(result.json()).toMatchObject({ status: "dry_run", fields: { assignee: { accountId: myself.accountId } } });
    expect(jira.requests.some((request) => request.path.startsWith("/rest/api/3/user/search"))).toBe(false);
  });

  it("an ambiguous name suggests me", async () => {
    const people = [1, 2].map((n) => ({ accountId: `${n}`.repeat(24), displayName: `Sam ${n}`, active: true }));
    const jira = startJira({
      "GET /rest/api/3/issue/DMP-2700/editmeta": { fields: { assignee: { name: "Assignee", schema: { type: "user", system: "assignee" } } } },
      "GET /rest/api/3/user/search?query=Sam&maxResults=50": people,
    });

    const result = await runCli(["jira", "edit", "DMP-2700", "--field", "assignee=Sam", "--dry-run", "--json"], jira);

    expect(result.json()).toMatchObject({ code: "user_ambiguous" });
    expect(result.json().hint).toContain("`me` for yourself");
  });
});

describe("sprints by date and state", () => {
  const s113 = { id: 5169, name: "S113", state: "active", startDate: "2026-10-27T15:00:00.000Z", endDate: "2026-11-10T15:00:00.000Z" };
  const s114 = { id: 5170, name: "S114", state: "future", startDate: "2099-01-01T15:00:00.000Z", endDate: "2099-01-15T15:00:00.000Z" };

  it("sprint current flags an expired sprint and names the next one", async () => {
    const jira = startJira({ "GET /rest/agile/1.0/board/42/sprint?state=active%2Cfuture&startAt=0&maxResults=50": { values: [s113, s114], isLast: true } });

    const result = await runCli(["jira", "sprint", "current", "42"], jira);

    expect(result.code).toBe(0);
    expect(result.stdout).toContain("end: 2026-11-10T15:00:00.000Z\n");
    expect(result.stdout).toContain("expired: true\n");
    expect(result.stdout).toContain(
      "warning: S113 (5169) ended 2026-11-10 but is still active; no sprint on board 42 covers today; the next future sprint is S114 (5170), starting 2099-01-01"
    );
  });

  it("sprint current --json carries expired and warnings", async () => {
    const jira = startJira({ "GET /rest/agile/1.0/board/42/sprint?state=active%2Cfuture&startAt=0&maxResults=50": { values: [s113], isLast: true } });

    const result = await runCli(["jira", "sprint", "current", "42", "--json"], jira);

    expect(result.json()).toMatchObject({ id: 5169, expired: true, warnings: [expect.stringContaining("still active")] });
  });

  it("sprint list takes several states and prints each sprint's dates", async () => {
    const jira = startJira({ "GET /rest/agile/1.0/board/42/sprint?state=active%2Cfuture&startAt=0&maxResults=50": { values: [s113, s114], isLast: true } });

    const result = await runCli(["jira", "sprint", "list", "--board", "42", "--state", "active,future"], jira);

    expect(result.code).toBe(0);
    expect(result.stdout).toBe("sprints[2]:\n- 5169: S113 (active, 2026-10-27 to 2026-11-10)\n- 5170: S114 (future, 2099-01-01 to 2099-01-15)\n");
  });

  it("sprint list rejects an unknown state in the list before any request", async () => {
    const jira = startJira({});

    const result = await runCli(["jira", "sprint", "list", "--board", "42", "--state", "active,done", "--json"], jira);

    expect(result.code).toBe(1);
    expect(result.json()).toMatchObject({ status: "error", message: expect.stringContaining('(got: "done")') });
    expect(jira.requests).toEqual([]);
  });
});

describe("help", () => {
  it("lists link under jira and whoami at the top", async () => {
    expect((await runCli(["jira", "--help"])).stdout).toMatch(/^ {2}link +\S.*$/m);
    expect((await runCli(["--help"])).stdout).toMatch(/^ {2}whoami +\S.*$/m);
    expect((await runCli(["jira", "link", "--help"])).stdout).toMatch(/add +\S[\s\S]*list +\S[\s\S]*delete +\S[\s\S]*types +\S/);
    expect((await runCli(["jira", "link", "add", "--help"])).stdout).toContain("<key> <target-key>");
  });
});
