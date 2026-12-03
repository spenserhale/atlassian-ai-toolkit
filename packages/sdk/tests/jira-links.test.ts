import { afterEach, describe, expect, it } from "bun:test";
import { AtlassianClient } from "../src/client.js";
import { AtlassianFieldError } from "../src/errors.js";
import { buildJiraIssueLinkPayload, resolveJiraLinkRelation, summarizeJiraIssueLink } from "../src/jira-links.js";
import type { JiraIssueLinkType } from "../src/types.js";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

type Call = { method: string; path: string; body: unknown };

/** Answers by `METHOD /path?query`; an unexpected request fails the test with a 500. */
function mockJira(routes: Record<string, unknown>): Call[] {
  const calls: Call[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const call = { method: init?.method ?? "GET", path: `${url.pathname}${url.search}`, body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined };
    calls.push(call);
    const route = `${call.method} ${call.path}`;
    if (!(route in routes)) return Response.json({ errorMessages: [`unexpected ${route}`] }, { status: 500 });
    const reply = routes[route];
    if (reply instanceof Response) return reply;
    return reply === null ? new Response(null, { status: 201 }) : Response.json(reply);
  }) as typeof fetch;
  return calls;
}

const client = () => new AtlassianClient({ siteUrl: "https://example.atlassian.net", email: "user@example.com", apiToken: "test-token" });

const blocks: JiraIssueLinkType = { id: "10000", name: "Blocks", inward: "is blocked by", outward: "blocks" };
const relates: JiraIssueLinkType = { id: "10003", name: "Relates", inward: "relates to", outward: "relates to" };
const duplicate: JiraIssueLinkType = { id: "10002", name: "Duplicate", inward: "is duplicated by", outward: "duplicates" };
const types = [blocks, duplicate, relates];

const linkTypesRoute = { "GET /rest/api/3/issueLinkType": { issueLinkTypes: types } };
const issueLinks = (key: string, links: unknown[]) => ({ [`GET /rest/api/3/issue/${key}?fields=issuelinks`]: { id: "1", key, fields: { issuelinks: links } } });
const summaryOf = (key: string) => ({ [`GET /rest/api/3/issue/${key}?fields=summary`]: { id: "2", key, fields: { summary: "Login fails" } } });

const relatesLink = {
  id: "20001",
  type: relates,
  outwardIssue: { id: "2", key: "DMP-2636", fields: { summary: "Login fails", status: { name: "In Progress" } } },
};

describe("resolveJiraLinkRelation", () => {
  it("reads a type name outward", () => {
    expect(resolveJiraLinkRelation(types, "blocks")).toEqual({ type: blocks, direction: "outward", relation: "blocks" });
    expect(resolveJiraLinkRelation(types, "Duplicate")).toEqual({ type: duplicate, direction: "outward", relation: "duplicates" });
  });

  it("reads an inward phrase inward, ignoring case and spacing", () => {
    expect(resolveJiraLinkRelation(types, "  Is  Blocked by ")).toEqual({ type: blocks, direction: "inward", relation: "is blocked by" });
  });

  it("reads a type whose phrases are the same outward", () => {
    expect(resolveJiraLinkRelation(types, "relates to")).toEqual({ type: relates, direction: "outward", relation: "relates to" });
  });

  it("takes a type id", () => {
    expect(resolveJiraLinkRelation(types, "10002").type).toBe(duplicate);
  });

  it("lists the site's link types when nothing matches", () => {
    try {
      resolveJiraLinkRelation(types, "depends on");
      throw new Error("expected a field error");
    } catch (err) {
      expect(err).toBeInstanceOf(AtlassianFieldError);
      expect(err).toMatchObject({ code: "link_type_not_found", details: { relation: "depends on" } });
      expect((err as AtlassianFieldError & { details: { linkTypes: unknown[] } }).details.linkTypes).toContainEqual({
        id: "10000",
        name: "Blocks",
        outward: "blocks",
        inward: "is blocked by",
      });
    }
  });

  it("refuses a phrase two types share", () => {
    const depends: JiraIssueLinkType = { id: "10010", name: "Dependency", inward: "is blocked by", outward: "depends on" };
    expect(() => resolveJiraLinkRelation([blocks, depends], "is blocked by")).toThrow(expect.objectContaining({ code: "link_type_ambiguous" }));
  });
});

describe("buildJiraIssueLinkPayload", () => {
  it("puts the subject of an outward phrase in inwardIssue, as Jira's body reads", () => {
    expect(buildJiraIssueLinkPayload("10000", "DMP-1", "outward", "DMP-2")).toEqual({
      type: { id: "10000" },
      inwardIssue: { key: "DMP-1" },
      outwardIssue: { key: "DMP-2" },
    });
  });

  it("swaps the two for an inward phrase", () => {
    expect(buildJiraIssueLinkPayload("10000", "DMP-1", "inward", "DMP-2")).toMatchObject({ inwardIssue: { key: "DMP-2" }, outwardIssue: { key: "DMP-1" } });
  });
});

describe("summarizeJiraIssueLink", () => {
  it("reads a link from the issue that holds it", () => {
    expect(summarizeJiraIssueLink({ id: "1", type: blocks, inwardIssue: { key: "DMP-3", fields: { summary: "Outage" } } })).toEqual({
      id: "1",
      type: "Blocks",
      direction: "inward",
      relation: "is blocked by",
      issue: { key: "DMP-3", summary: "Outage" },
    });
  });
});

describe("AtlassianClient issue links", () => {
  it("lists an issue's links with the other issue's summary and status", async () => {
    mockJira(issueLinks("DMP-2700", [relatesLink]));

    expect(await client().listJiraIssueLinks("DMP-2700")).toEqual({
      issue: "DMP-2700",
      total: 1,
      links: [{ id: "20001", type: "Relates", direction: "outward", relation: "relates to", issue: { key: "DMP-2636", summary: "Login fails", status: "In Progress" } }],
    });
  });

  it("checks both issues and the relation on a dry run, and sends nothing", async () => {
    const calls = mockJira({ ...linkTypesRoute, ...issueLinks("DMP-2700", []), ...summaryOf("DMP-2636") });

    const result = await client().addJiraIssueLink({ issue: "DMP-2700", relation: "is blocked by", target: "DMP-2636" }, { dryRun: true });

    expect(result).toEqual({
      status: "dry_run",
      issue: "DMP-2700",
      target: "DMP-2636",
      type: { id: "10000", name: "Blocks", inward: "is blocked by", outward: "blocks" },
      direction: "inward",
      relation: "is blocked by",
      sentence: "DMP-2700 is blocked by DMP-2636",
      payload: { type: { id: "10000" }, inwardIssue: { key: "DMP-2636" }, outwardIssue: { key: "DMP-2700" } },
    });
    expect(calls.some((call) => call.method === "POST")).toBe(false);
  });

  it("creates the link and re-reads the issue for its id", async () => {
    let created = false;
    const calls: Call[] = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      calls.push({ method, path: `${url.pathname}${url.search}`, body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined });
      if (url.pathname === "/rest/api/3/issueLinkType") return Response.json({ issueLinkTypes: types });
      if (method === "POST") {
        created = true;
        return new Response(null, { status: 201 });
      }
      if (url.search === "?fields=issuelinks") return Response.json({ id: "1", key: "DMP-2700", fields: { issuelinks: created ? [relatesLink] : [] } });
      return Response.json({ id: "2", key: "DMP-2636", fields: { summary: "Login fails" } });
    }) as typeof fetch;

    const result = await client().addJiraIssueLink({ issue: "DMP-2700", relation: "relates to", target: "DMP-2636" });

    expect(result).toMatchObject({ status: "created", id: "20001", sentence: "DMP-2700 relates to DMP-2636" });
    expect(calls.find((call) => call.method === "POST")).toEqual({
      method: "POST",
      path: "/rest/api/3/issueLink",
      body: { type: { id: "10003" }, inwardIssue: { key: "DMP-2700" }, outwardIssue: { key: "DMP-2636" } },
    });
  });

  it("reports a link that is already there as exists, and sends nothing", async () => {
    const calls = mockJira({ ...linkTypesRoute, ...issueLinks("DMP-2700", [relatesLink]), ...summaryOf("DMP-2636") });

    const result = await client().addJiraIssueLink({ issue: "dmp-2700", relation: "Relates", target: "dmp-2636" });

    expect(result).toMatchObject({ status: "exists", id: "20001", sentence: "DMP-2700 relates to DMP-2636" });
    expect(calls.some((call) => call.method === "POST")).toBe(false);
  });

  it("warns, and still reports created, when the new link cannot be found afterwards", async () => {
    mockJira({ ...linkTypesRoute, ...issueLinks("DMP-2700", []), ...summaryOf("DMP-2636"), "POST /rest/api/3/issueLink": null });

    const result = await client().addJiraIssueLink({ issue: "DMP-2700", relation: "blocks", target: "DMP-2636" });

    expect(result.status).toBe("created");
    expect(result.id).toBeUndefined();
    expect(result.warnings?.[0]).toContain("its id is unknown");
  });

  it("refuses to link an issue to itself before any request", async () => {
    const calls = mockJira({});

    await expect(client().addJiraIssueLink({ issue: "DMP-1", relation: "blocks", target: "dmp-1" })).rejects.toMatchObject({ code: "invalid_link_target" });
    expect(calls).toEqual([]);
  });

  it("fails with not found when the target does not exist", async () => {
    mockJira({
      ...linkTypesRoute,
      ...issueLinks("DMP-2700", []),
      "GET /rest/api/3/issue/DMP-9999?fields=summary": Response.json({ errorMessages: ["Issue does not exist"] }, { status: 404 }),
    });

    await expect(client().addJiraIssueLink({ issue: "DMP-2700", relation: "blocks", target: "DMP-9999" })).rejects.toMatchObject({
      name: "AtlassianNotFoundError",
      message: "DMP-9999 does not exist, or this account cannot see it",
    });
  });

  it("reads a link before removing it, and only reads it on a dry run", async () => {
    const standalone = { id: "20001", type: blocks, inwardIssue: { key: "DMP-2636" }, outwardIssue: { key: "DMP-2700" } };
    const calls = mockJira({ "GET /rest/api/3/issueLink/20001": standalone, "DELETE /rest/api/3/issueLink/20001": null });

    const described = { id: "20001", type: "Blocks", sentence: "DMP-2636 blocks DMP-2700", inwardIssue: "DMP-2636", outwardIssue: "DMP-2700" };
    expect(await client().deleteJiraIssueLink("20001", { dryRun: true })).toEqual({ status: "dry_run", ...described });
    expect(calls.map((call) => call.method)).toEqual(["GET"]);
    expect(await client().deleteJiraIssueLink("20001")).toEqual({ status: "deleted", ...described });
    expect(calls.at(-1)?.method).toBe("DELETE");
  });

  it("refuses a link id that is not a number", async () => {
    const calls = mockJira({});

    await expect(client().deleteJiraIssueLink("../issue/DMP-1")).rejects.toMatchObject({ code: "invalid_link_id" });
    expect(calls).toEqual([]);
  });
});

describe("the signed-in user", () => {
  const myself = { accountId: "5b10ac8d82e05b22cc7d4ef5", displayName: "Ada Lovelace", emailAddress: "ada@example.com", timeZone: "Europe/London", active: true };

  it("reports who the credentials sign in as, with the site", async () => {
    mockJira({ "GET /rest/api/3/myself": myself });

    expect(await client().whoami()).toEqual({ ...myself, site: "https://example.atlassian.net" });
  });

  it("resolves me, @me, and currentUser() to the signed-in user without a user search, looking it up once", async () => {
    const calls = mockJira({ "GET /rest/api/3/myself": myself });
    const jira = client();

    for (const alias of ["me", "@me", "currentUser()", " ME "]) expect(await jira.resolveJiraAccountId(alias)).toBe(myself.accountId);
    expect(calls.map((call) => call.path)).toEqual(["/rest/api/3/myself"]);
  });

  it("sets assignee=me to the signed-in user's account id", async () => {
    mockJira({
      "GET /rest/api/3/issue/DMP-1/editmeta": { fields: { assignee: { name: "Assignee", schema: { type: "user", system: "assignee" } } } },
      "GET /rest/api/3/myself": myself,
    });

    const result = await client().editJiraIssue("DMP-1", { assignee: "me" }, { dryRun: true });

    expect(result.fields).toEqual({ assignee: { accountId: myself.accountId } });
  });

  it("tries the lookup again after it fails", async () => {
    let attempts = 0;
    globalThis.fetch = (async () => {
      attempts += 1;
      return attempts === 1 ? Response.json({ errorMessages: ["boom"] }, { status: 500 }) : Response.json(myself);
    }) as typeof fetch;
    const jira = client();

    await expect(jira.resolveJiraAccountId("me")).rejects.toThrow("boom");
    expect(await jira.resolveJiraAccountId("me")).toBe(myself.accountId);
  });
});

describe("issuelinks as a field", () => {
  it("is refused with a code that points at the link API, before any write", async () => {
    const calls = mockJira({
      "GET /rest/api/3/issue/DMP-1/editmeta": {
        fields: { issuelinks: { name: "Linked Issues", schema: { type: "array", items: "issuelinks", system: "issuelinks" } } },
      },
    });

    await expect(client().editJiraIssue("DMP-1", { "Linked Issues": "relates to DMP-2636" })).rejects.toMatchObject({
      code: "issue_links_not_settable",
      details: { field: "issuelinks", name: "Linked Issues" },
    });
    expect(calls.map((call) => call.method)).toEqual(["GET"]);
  });
});
