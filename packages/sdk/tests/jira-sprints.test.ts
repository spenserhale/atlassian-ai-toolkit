import { afterEach, describe, expect, it } from "bun:test";
import { AtlassianClient } from "../src/client.js";
import { selectCurrentJiraSprint } from "../src/jira-sprints.js";
import type { JiraSprint } from "../src/types.js";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function mockJsonFetch(body: unknown): string[] {
  const urls: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    urls.push(String(input));
    return Response.json(body);
  }) as typeof fetch;
  return urls;
}

const client = () => new AtlassianClient({ siteUrl: "https://example.atlassian.net", email: "user@example.com", apiToken: "test-token" });

const now = new Date("2026-12-02T18:00:00.000Z");

const s113: JiraSprint = { id: 5169, name: "S113", state: "active", startDate: "2026-10-27T15:00:00.000Z", endDate: "2026-11-10T15:00:00.000Z" };
const s114: JiraSprint = { id: 5170, name: "S114", state: "active", startDate: "2026-11-24T15:00:00.000Z", endDate: "2026-12-08T15:00:00.000Z" };
const s114Planned: JiraSprint = { ...s114, state: "future" };
const s115: JiraSprint = { id: 5171, name: "S115", state: "future", startDate: "2026-12-08T15:00:00.000Z", endDate: "2026-12-22T15:00:00.000Z" };

describe("selectCurrentJiraSprint", () => {
  it("picks the active sprint whose dates cover today over an earlier one that has ended", () => {
    expect(selectCurrentJiraSprint([s113, s114, s115], now, 42)).toEqual({ ...s114, expired: false });
  });

  it("falls back to an expired active sprint, flags it, and names the next future sprint", () => {
    const current = selectCurrentJiraSprint([s113, s115], now, 42);

    expect(current).toMatchObject({ id: 5169, expired: true });
    expect(current?.warnings).toEqual([
      "S113 (5169) ended 2026-11-10 but is still active; no sprint on board 42 covers today; the next future sprint is S115 (5171), starting 2026-12-08",
    ]);
  });

  it("picks a future sprint whose dates cover today when no active sprint does, and says it has not been started", () => {
    const current = selectCurrentJiraSprint([s113, s114Planned, s115], now, 42);

    expect(current).toMatchObject({ id: 5170, state: "future", expired: false });
    expect(current?.warnings).toEqual(["S114 (5170) covers today but has not been started in Jira; no active sprint on board 42 covers today"]);
  });

  it("warns when several active sprints cover today", () => {
    const parallel: JiraSprint = { ...s114, id: 5172, name: "S114b", startDate: "2026-11-25T15:00:00.000Z" };
    const current = selectCurrentJiraSprint([parallel, s114], now, 42);

    expect(current?.id).toBe(5170);
    expect(current?.warnings).toEqual(["2 active sprints cover today; picked the earliest-started, S114 (5170). Others: S114b (5172)"]);
  });

  it("treats an active sprint without dates as current and not expired", () => {
    const undated: JiraSprint = { id: 1, name: "Kanban", state: "active" };

    expect(selectCurrentJiraSprint([undated], now, 42)).toEqual({ ...undated, expired: false });
  });

  it("counts the end moment itself as covered", () => {
    expect(selectCurrentJiraSprint([s114], new Date(s114.endDate as string), 42)).toMatchObject({ id: 5170, expired: false });
  });

  it("returns nothing for a board with only future sprints outside today", () => {
    expect(selectCurrentJiraSprint([s115], now, 42)).toBeUndefined();
  });
});

describe("AtlassianClient sprint state filters", () => {
  it("asks for active and future sprints in one request when picking the current sprint", async () => {
    const urls = mockJsonFetch({ values: [s113, s114, s115], isLast: true });

    expect(await client().getCurrentJiraSprint(42, { now })).toMatchObject({ id: 5170, expired: false });
    expect(urls).toEqual(["https://example.atlassian.net/rest/agile/1.0/board/42/sprint?state=active%2Cfuture&startAt=0&maxResults=50"]);
  });

  it("returns the expired sprint with its warning rather than failing", async () => {
    mockJsonFetch({ values: [s113], isLast: true });

    const current = await client().getCurrentJiraSprint(42, { now });

    expect(current).toMatchObject({ id: 5169, expired: true });
    expect(current.warnings?.[0]).toContain("ended 2026-11-10 but is still active");
  });

  it("still fails when nothing is active and no future sprint covers today", async () => {
    mockJsonFetch({ values: [s115], isLast: true });

    await expect(client().getCurrentJiraSprint(42, { now })).rejects.toMatchObject({ code: "NO_ACTIVE_SPRINT" });
  });

  it("sends several states as one comma-separated value, once each", async () => {
    const urls = mockJsonFetch({ values: [], isLast: true });

    await client().listJiraSprints(42, { state: ["active", "future", "active"] });

    expect(urls[0]).toBe("https://example.atlassian.net/rest/agile/1.0/board/42/sprint?state=active%2Cfuture&startAt=0&maxResults=50");
  });
});
