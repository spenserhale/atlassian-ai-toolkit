import { afterEach, describe, expect, it } from "bun:test";
import { markdownToAdf, plainTextToAdf } from "../src/adf.js";
import { AtlassianClient } from "../src/client.js";
import { AtlassianError, AtlassianFieldError, AtlassianNotFoundError } from "../src/errors.js";
import { buildJiraCommentPayload, previewJiraComment, summarizeJiraComment } from "../src/jira-comments.js";
import type { JiraComment } from "../src/types.js";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function createClient(): AtlassianClient {
  return new AtlassianClient({ siteUrl: "https://example.atlassian.net", email: "user@example.com", apiToken: "test-token" });
}

function comment(id: string, extra: Partial<JiraComment> = {}): JiraComment {
  return {
    id,
    author: { accountId: "5b10a2844c20165700ede21g", displayName: "Ada Lovelace" },
    body: plainTextToAdf(`Comment ${id}`),
    created: "2026-12-01T08:00:00.000-0800",
    updated: "2026-12-01T08:00:00.000-0800",
    ...extra,
  };
}

type Call = { url: string; method: string; body: unknown };
type Route = { body?: unknown; status?: number };

function mockFetch(route: (call: Call) => Route): Call[] {
  const calls: Call[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const call = { url: String(input), method: init?.method ?? "GET", body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined };
    calls.push(call);
    const response = route(call);
    if (response.status === 204) return new Response(null, { status: 204 });
    return new Response(JSON.stringify(response.body ?? {}), { status: response.status ?? 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  return calls;
}

async function failure(run: () => unknown): Promise<unknown> {
  try {
    await run();
  } catch (err) {
    return err;
  }
  throw new Error("expected a throw");
}

const COMMENTS = "https://example.atlassian.net/rest/api/3/issue/DMP-1/comment";

describe("buildJiraCommentPayload", () => {
  it("converts markdown by default, with the converter issue descriptions use", () => {
    const body = "## Done\n\n- one\n- two\n\nShipped in **v2**.";

    expect(buildJiraCommentPayload({ body })).toEqual({ body: markdownToAdf(body) });
    expect(buildJiraCommentPayload({ body, format: "markdown" }).body.content.map((node) => node.type)).toEqual(["heading", "bulletList", "paragraph"]);
  });

  it("skips markdown parsing for the plain format", () => {
    const body = "Internal note\n\n===\n\n# Hi Dana, *thanks* for the report\n\n===";

    expect(buildJiraCommentPayload({ body, format: "plain" })).toEqual({ body: plainTextToAdf(body) });
    expect(buildJiraCommentPayload({ body, format: "plain" }).body.content.every((node) => node.type === "paragraph")).toBe(true);
  });

  it("rejects an empty body before Jira would", async () => {
    for (const body of ["", " \n\t\n"]) {
      const err = await failure(() => buildJiraCommentPayload({ body, format: "plain" }));
      expect(err).toBeInstanceOf(AtlassianFieldError);
      expect((err as AtlassianFieldError).code).toBe("comment_body_required");
    }
  });

  it("carries the visibility of the comment being edited, so an edit cannot widen who sees it", () => {
    const visibility = { type: "role", value: "Administrators", identifier: "Administrators" };

    expect(buildJiraCommentPayload({ body: "x" }, comment("1", { visibility }))).toEqual({ body: markdownToAdf("x"), visibility });
    expect(buildJiraCommentPayload({ body: "x" }, comment("1"))).toEqual({ body: markdownToAdf("x") });
    expect(buildJiraCommentPayload({ body: "x" }, comment("1", { visibility: null }))).toEqual({ body: markdownToAdf("x") });
  });

  it("leaves visibility off a reply, which inherits its parent's and rejects its own", () => {
    const reply = comment("2", { visibility: { type: "role", value: "Administrators" }, parentId: 1 });

    expect(buildJiraCommentPayload({ body: "x" }, reply)).toEqual({ body: markdownToAdf("x") });
  });
});

describe("summarizeJiraComment", () => {
  it("reports the id, author, created time, and a one-line plain-text preview", () => {
    const summary = summarizeJiraComment(comment("7", { body: markdownToAdf("## Root cause\n\nThe **cache** was stale.\n\n- one") }));

    expect(summary).toEqual({ id: "7", author: "Ada Lovelace", created: "2026-12-01T08:00:00.000-0800", preview: "Root cause The cache was stale. one" });
  });

  it("cuts a long preview at a word", () => {
    const { preview } = summarizeJiraComment(comment("7", { body: plainTextToAdf("word ".repeat(60)) }));

    expect(preview.length).toBeLessThanOrEqual(100);
    expect(preview.endsWith("word…")).toBe(true);
  });

  it("falls back to the account id, then to a placeholder, when the author has no display name", () => {
    expect(summarizeJiraComment(comment("7", { author: { accountId: "abc" } })).author).toBe("abc");
    expect(summarizeJiraComment(comment("7", { author: undefined })).author).toBe("unknown");
  });

  it("has an empty preview for a body that is not a document", () => {
    expect(summarizeJiraComment(comment("7", { body: undefined })).preview).toBe("");
    expect(summarizeJiraComment(comment("7", { body: { type: "doc", version: 1 } })).preview).toBe("");
  });
});

describe("AtlassianClient comments", () => {
  it("adds a comment and reports its id, timestamps, and link", async () => {
    const calls = mockFetch(() => ({ status: 201, body: comment("10001") }));

    const result = await createClient().addJiraComment("DMP-1", { body: "Shipped in **v2**" });

    expect(calls).toEqual([{ url: COMMENTS, method: "POST", body: { body: markdownToAdf("Shipped in **v2**") } }]);
    expect(result).toEqual({
      issue: "DMP-1",
      status: "created",
      id: "10001",
      created: "2026-12-01T08:00:00.000-0800",
      updated: "2026-12-01T08:00:00.000-0800",
      url: "https://example.atlassian.net/browse/DMP-1?focusedCommentId=10001",
    });
  });

  it("reports a posted comment even when the rest of Jira's reply is not in the expected shape", async () => {
    mockFetch(() => ({ status: 201, body: { id: "10001", created: "2026-12-01T08:00:00.000-0800", author: "ada", visibility: "role" } }));

    expect(await createClient().addJiraComment("DMP-1", { body: "x" })).toMatchObject({ status: "created", id: "10001" });
  });

  it("returns the payload of an add dry run without any request", async () => {
    const calls = mockFetch(() => ({ status: 500 }));

    const result = await createClient().addJiraComment("DMP-1", { body: "line one\n\n===\n\nline two", format: "plain" }, { dryRun: true });

    expect(calls).toEqual([]);
    expect(result).toEqual({ issue: "DMP-1", status: "dry_run", payload: { body: plainTextToAdf("line one\n\n===\n\nline two") } });
  });

  it("previews an add with no client, and so with no credentials", async () => {
    const input = { body: "===", format: "plain" } as const;

    expect(previewJiraComment("DMP-1", input)).toEqual(await createClient().addJiraComment("DMP-1", input, { dryRun: true }));
  });

  it("surfaces Jira's field message when a rejection carries no general message", async () => {
    mockFetch(() => ({ status: 400, body: { errorMessages: [], errors: { comment: "Comment body is not valid!" } } }));

    const err = await failure(() => createClient().addJiraComment("DMP-1", { body: "x" }));

    expect(err).toBeInstanceOf(AtlassianError);
    expect((err as Error).message).toBe("comment: Comment body is not valid!");
  });

  it("lists every comment across pages, oldest first, as full objects", async () => {
    const pages: Record<string, unknown> = {
      "0": { startAt: 0, maxResults: 2, total: 3, comments: [comment("1"), comment("2")] },
      "2": { startAt: 2, maxResults: 2, total: 3, comments: [comment("3")] },
    };
    const calls = mockFetch(({ url }) => ({ body: pages[new URL(url).searchParams.get("startAt") ?? ""] }));

    const result = await createClient().listJiraComments("DMP-1");

    expect(calls.map((call) => call.url)).toEqual([`${COMMENTS}?startAt=0&maxResults=100&orderBy=created`, `${COMMENTS}?startAt=2&maxResults=100&orderBy=created`]);
    expect(result.total).toBe(3);
    expect(result.comments).toEqual([comment("1"), comment("2"), comment("3")]);
  });

  it("stops listing at an empty page, even if Jira's total says there is more", async () => {
    const calls = mockFetch(({ url }) => ({ body: { total: 9, comments: url.includes("startAt=0") ? [comment("1")] : [] } }));

    expect((await createClient().listJiraComments("DMP-1")).comments).toHaveLength(1);
    expect(calls).toHaveLength(2);
  });

  it("pages by page size when Jira reports no total", async () => {
    const full = Array.from({ length: 100 }, (_, index) => comment(String(index + 1)));
    const calls = mockFetch(({ url }) => ({ body: { comments: url.includes("startAt=0") ? full : [comment("101")] } }));

    expect((await createClient().listJiraComments("DMP-1")).total).toBe(101);
    expect(calls).toHaveLength(2);
  });

  it("gets one comment", async () => {
    const calls = mockFetch(() => ({ body: comment("10001") }));

    expect(await createClient().getJiraComment("DMP-1", "10001")).toEqual(comment("10001"));
    expect(calls[0]).toMatchObject({ url: `${COMMENTS}/10001`, method: "GET" });
  });

  it("edits a comment, keeping its visibility", async () => {
    const visibility = { type: "role", value: "Administrators" };
    const calls = mockFetch(({ method }) => ({ body: comment("10001", { visibility, ...(method === "PUT" ? { updated: "2026-12-01T09:30:00.000-0800" } : {}) }) }));

    const result = await createClient().editJiraComment("DMP-1", "10001", { body: "===", format: "plain" });

    expect(calls.map((call) => call.method)).toEqual(["GET", "PUT"]);
    expect(calls[1]).toEqual({ url: `${COMMENTS}/10001`, method: "PUT", body: { body: plainTextToAdf("==="), visibility } });
    expect(result).toEqual({
      issue: "DMP-1",
      status: "updated",
      id: "10001",
      created: "2026-12-01T08:00:00.000-0800",
      updated: "2026-12-01T09:30:00.000-0800",
      url: "https://example.atlassian.net/browse/DMP-1?focusedCommentId=10001",
    });
  });

  it("returns the payload of an edit dry run without writing", async () => {
    const visibility = { type: "role", value: "Administrators" };
    const calls = mockFetch(() => ({ body: comment("10001", { visibility }) }));

    const result = await createClient().editJiraComment("DMP-1", "10001", { body: "x" }, { dryRun: true });

    expect(calls.map((call) => call.method)).toEqual(["GET"]);
    expect(result).toEqual({ issue: "DMP-1", status: "dry_run", id: "10001", payload: { body: markdownToAdf("x"), visibility } });
  });

  it("deletes a comment and reports what it was", async () => {
    const calls = mockFetch(({ method }) => (method === "DELETE" ? { status: 204 } : { body: comment("10001") }));

    const result = await createClient().deleteJiraComment("DMP-1", "10001");

    expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([`GET ${COMMENTS}/10001`, `DELETE ${COMMENTS}/10001`]);
    expect(result).toEqual({ issue: "DMP-1", status: "deleted", comment: summarizeJiraComment(comment("10001")) });
  });

  it("previews a delete without deleting", async () => {
    const calls = mockFetch(() => ({ body: comment("10001") }));

    const result = await createClient().deleteJiraComment("DMP-1", "10001", { dryRun: true });

    expect(calls.map((call) => call.method)).toEqual(["GET"]);
    expect(result).toEqual({ issue: "DMP-1", status: "dry_run", comment: summarizeJiraComment(comment("10001")) });
  });

  it("rejects an empty edit without writing", async () => {
    const calls = mockFetch(() => ({ body: comment("10001") }));

    expect(await failure(() => createClient().editJiraComment("DMP-1", "10001", { body: " " }))).toMatchObject({ code: "comment_body_required" });
    expect(calls.some((call) => call.method === "PUT")).toBe(false);
  });

  it("rejects a comment id that is not a number, so it cannot address another resource", async () => {
    const calls = mockFetch(() => ({ body: comment("10001") }));
    const client = createClient();

    for (const id of ["..", "comment-10001", "", "10001/../.."]) {
      expect(await failure(() => client.getJiraComment("DMP-1", id))).toMatchObject({ code: "invalid_comment_id" });
      expect(await failure(() => client.deleteJiraComment("DMP-1", id))).toMatchObject({ code: "invalid_comment_id" });
      expect(await failure(() => client.editJiraComment("DMP-1", id, { body: "x" }))).toMatchObject({ code: "invalid_comment_id" });
    }
    expect(calls).toEqual([]);
  });

  it("reports a missing comment as not found", async () => {
    mockFetch(() => ({ status: 404, body: { errorMessages: ["Can not find a comment for the id: 10001."], errors: {} } }));

    const err = await failure(() => createClient().getJiraComment("DMP-1", "10001"));

    expect(err).toBeInstanceOf(AtlassianNotFoundError);
    expect((err as Error).message).toBe("Can not find a comment for the id: 10001.");
  });
});
