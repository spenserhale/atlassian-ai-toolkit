import { afterEach, describe, expect, it } from "bun:test";
import { markdownToAdf, plainTextToAdf } from "../src/adf.js";
import { AtlassianClient } from "../src/client.js";
import { AtlassianFieldError } from "../src/errors.js";
import { buildJiraTransitionPayload, resolveJiraTransition, summarizeJiraTransition } from "../src/jira-transitions.js";
import type { JiraTransition } from "../src/types.js";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function createClient(): AtlassianClient {
  return new AtlassianClient({ siteUrl: "https://example.atlassian.net", email: "user@example.com", apiToken: "test-token" });
}

/** A trimmed `/transitions?expand=transitions.fields` response for an issue in To Do. */
const transitionsFixture = {
  transitions: [
    { id: "11", name: "Start Progress", to: { id: "3", name: "In Progress", statusCategory: { key: "indeterminate", name: "In Progress" } }, hasScreen: false, fields: {} },
    {
      id: "31",
      name: "Close",
      to: { id: "10002", name: "Done", statusCategory: { key: "done", name: "Done" } },
      hasScreen: true,
      fields: {
        resolution: {
          required: true,
          name: "Resolution",
          schema: { type: "resolution", system: "resolution" },
          allowedValues: [{ id: "1", name: "Done" }, { id: "2", name: "Won't Do" }],
        },
        customfield_13841: {
          required: false,
          name: "Task Category",
          schema: { type: "option", custom: "com.atlassian.jira.plugin.system.customfieldtypes:select" },
          allowedValues: [{ value: "Support" }, { value: "Feature" }],
        },
        assignee: { required: false, name: "Assignee", schema: { type: "user", system: "assignee" } },
      },
    },
    { id: "41", name: "Cancelled", to: { id: "10003", name: "Cancelled", statusCategory: { key: "done", name: "Done" } }, hasScreen: false, fields: {} },
    {
      id: "51",
      name: "Reopen",
      to: { id: "1", name: "To Do", statusCategory: { key: "new", name: "To Do" } },
      hasScreen: true,
      fields: { resolution: { required: false, name: "Resolution", schema: { type: "resolution", system: "resolution" }, allowedValues: [{ name: "Done" }] } },
    },
  ],
};

const transitions = transitionsFixture.transitions as JiraTransition[];

type Route = { body?: unknown; status?: number };

function mockFetch(route: (url: string, method: string, body: unknown) => Route): Array<{ url: string; method: string; body: unknown }> {
  const calls: Array<{ url: string; method: string; body: unknown }> = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ url, method, body });
    const response = route(url, method, body);
    if (response.status === 204) return new Response(null, { status: 204 });
    return new Response(JSON.stringify(response.body ?? {}), { status: response.status ?? 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  return calls;
}

const closedIssue = {
  id: "1",
  key: "DMP-1",
  fields: {
    status: { name: "Done", statusCategory: { key: "done", name: "Done" } },
    resolution: { name: "Done" },
    resolutiondate: "2026-12-01T09:15:00.000-0800",
  },
};

function routeTransitions(url: string, method: string): Route {
  if (url.includes("/transitions") && method === "GET") return { body: transitionsFixture };
  if (url.includes("/transitions") && method === "POST") return { status: 204 };
  if (url.includes("/issue/DMP-1?fields=")) return { body: closedIssue };
  if (url.includes("/user/search")) return { body: [{ accountId: "5b10a2844c20165700ede21g", displayName: "Ada Lovelace", emailAddress: "ada@example.com" }] };
  return { body: { errorMessages: [`unexpected ${method} ${url}`] }, status: 500 };
}

describe("resolveJiraTransition", () => {
  it("matches a transition id exactly", () => {
    expect(resolveJiraTransition(transitions, "31", "DMP-1").name).toBe("Close");
  });

  it("matches a transition name case-insensitively", () => {
    expect(resolveJiraTransition(transitions, "start progress", "DMP-1").id).toBe("11");
  });

  it("falls back to the target status name", () => {
    expect(resolveJiraTransition(transitions, "done", "DMP-1").id).toBe("31");
  });

  it("ignores space around the input", () => {
    expect(resolveJiraTransition(transitions, " Close ", "DMP-1").id).toBe("31");
  });

  it("counts a transition whose name and target status both match once", () => {
    expect(resolveJiraTransition(transitions, "cancelled", "DMP-1").id).toBe("41");
  });

  it("fails on a miss and lists the available transitions", () => {
    try {
      resolveJiraTransition(transitions, "Blocked", "DMP-1");
      throw new Error("expected a throw");
    } catch (err) {
      expect(err).toBeInstanceOf(AtlassianFieldError);
      expect((err as AtlassianFieldError).code).toBe("transition_not_found");
      expect((err as Error).message).toContain("11 Start Progress -> In Progress");
      expect((err as Error).message).toContain("31 Close -> Done");
      expect((err as AtlassianFieldError).details).toEqual({
        transition: "Blocked",
        available: [
          { id: "11", name: "Start Progress", to: "In Progress" },
          { id: "31", name: "Close", to: "Done" },
          { id: "41", name: "Cancelled", to: "Cancelled" },
          { id: "51", name: "Reopen", to: "To Do" },
        ],
      });
    }
  });

  it("fails when two transitions lead to the same status", () => {
    const list = [
      { id: "1", name: "Resolve", to: { name: "Done" } },
      { id: "2", name: "Won't Do", to: { name: "Done" } },
    ] as JiraTransition[];
    try {
      resolveJiraTransition(list, "Done", "DMP-1");
      throw new Error("expected a throw");
    } catch (err) {
      expect((err as AtlassianFieldError).code).toBe("ambiguous_transition");
      expect((err as AtlassianFieldError).details).toMatchObject({ candidates: [{ id: "1" }, { id: "2" }] });
    }
  });

  it("fails when one transition's name is another's target status, rather than guessing", () => {
    const list = [
      { id: "1", name: "Done", to: { name: "Closed" } },
      { id: "2", name: "Finish", to: { name: "Done" } },
    ] as JiraTransition[];
    expect(() => resolveJiraTransition(list, "done", "DMP-1")).toThrow(expect.objectContaining({ code: "ambiguous_transition" }));
    expect(resolveJiraTransition(list, "2", "DMP-1").name).toBe("Finish");
  });

  it("lets an id settle a tie, since that is what the ambiguity error asks for", () => {
    const list = [
      { id: "1", name: "2", to: { name: "Done" } },
      { id: "2", name: "Finish", to: { name: "Closed" } },
    ] as JiraTransition[];
    expect(resolveJiraTransition(list, "2", "DMP-1").name).toBe("Finish");
  });
});

describe("summarizeJiraTransition", () => {
  it("reports the target status, screen fields, and required fields", () => {
    const summary = summarizeJiraTransition(transitions[1] as JiraTransition);
    expect(summary).toMatchObject({ id: "31", name: "Close", to: { id: "10002", name: "Done", category: "Done" }, hasScreen: true });
    expect(summary.fields.map((field) => field.id)).toEqual(["assignee", "customfield_13841", "resolution"]);
    expect(summary.requiredFields).toEqual([{ id: "resolution", name: "Resolution", type: "resolution" }]);
  });

  it("marks each screen field required or not, and lists the allowed values of a resolution only", () => {
    expect(summarizeJiraTransition(transitions[1] as JiraTransition).fields).toEqual([
      { id: "assignee", name: "Assignee", type: "user", required: false },
      { id: "customfield_13841", name: "Task Category", type: "option", required: false },
      { id: "resolution", name: "Resolution", type: "resolution", required: true, allowedValues: ["Done", "Won't Do"] },
    ]);
  });
});

describe("buildJiraTransitionPayload", () => {
  const comment = plainTextToAdf("Shipped");

  it("sends only the transition when there is nothing else", () => {
    expect(buildJiraTransitionPayload("11", {})).toEqual({ transition: { id: "11" } });
    expect(buildJiraTransitionPayload("11", { fields: {} })).toEqual({ transition: { id: "11" } });
  });

  it("adds screen fields and a comment in the shapes Jira takes", () => {
    expect(buildJiraTransitionPayload("31", { fields: { resolution: { name: "Done" } }, comment })).toEqual({
      transition: { id: "31" },
      fields: { resolution: { name: "Done" } },
      update: { comment: [{ add: { body: comment } }] },
    });
    expect(buildJiraTransitionPayload("31", { comment })).toEqual({ transition: { id: "31" }, update: { comment: [{ add: { body: comment } }] } });
  });
});

describe("AtlassianClient transitions", () => {
  it("lists transitions with screen fields expanded", async () => {
    const calls = mockFetch(routeTransitions);

    const list = await createClient().listJiraIssueTransitions("DMP-1");

    expect(calls[0]?.url).toBe("https://example.atlassian.net/rest/api/3/issue/DMP-1/transitions?expand=transitions.fields");
    expect(list.map((transition) => [transition.id, transition.name, transition.to.name])).toEqual([
      ["11", "Start Progress", "In Progress"],
      ["31", "Close", "Done"],
      ["41", "Cancelled", "Cancelled"],
      ["51", "Reopen", "To Do"],
    ]);
  });

  it("transitions by target status with coerced screen fields", async () => {
    const calls = mockFetch(routeTransitions);

    const result = await createClient().transitionJiraIssue("DMP-1", { to: "Done", fields: { resolution: "done", "Task Category": "support" } });

    expect(result.status).toBe("transitioned");
    expect(result.transition).toMatchObject({ id: "31", to: { name: "Done" } });
    const post = calls.find((call) => call.method === "POST");
    expect(post?.url).toBe("https://example.atlassian.net/rest/api/3/issue/DMP-1/transitions");
    expect(post?.body).toEqual({
      transition: { id: "31" },
      fields: { resolution: { name: "Done" }, customfield_13841: { value: "Support" } },
    });
  });

  it("sends no fields key for a bare transition", async () => {
    const calls = mockFetch(routeTransitions);

    await createClient().transitionJiraIssue("DMP-1", { to: "Start Progress" });

    expect(calls.find((call) => call.method === "POST")?.body).toEqual({ transition: { id: "11" } });
  });

  it("resolves a user field on the screen to an account id", async () => {
    const calls = mockFetch(routeTransitions);

    await createClient().transitionJiraIssue("DMP-1", { to: "Close", resolution: "Done", fields: { Assignee: "ada@example.com" } });

    expect(calls.find((call) => call.method === "POST")?.body).toMatchObject({ fields: { assignee: { accountId: "5b10a2844c20165700ede21g" } } });
  });

  it("dry run resolves everything and sends no POST", async () => {
    const calls = mockFetch(routeTransitions);

    const result = await createClient().transitionJiraIssue("DMP-1", { to: "close", fields: { resolution: "Done" } }, { dryRun: true });

    expect(result.status).toBe("dry_run");
    expect(result.fields).toEqual({ resolution: { name: "Done" } });
    expect(calls.some((call) => call.method === "POST")).toBe(false);
  });

  it("rejects fields that are not on the transition screen, all at once, and says to edit them", async () => {
    const calls = mockFetch(routeTransitions);

    try {
      await createClient().transitionJiraIssue("DMP-1", { to: "Done", resolution: "Done", fields: { "Story Points": 3, "Task Category": "Support", Sprint: 42 } });
      throw new Error("expected a throw");
    } catch (err) {
      expect((err as AtlassianFieldError).code).toBe("field_not_on_screen");
      expect((err as Error).message).toBe('"Story Points", "Sprint" are not on the "Close" transition screen; edit the issue to set them');
      expect((err as AtlassianFieldError).details).toEqual({
        issue: "DMP-1",
        fields: ["Story Points", "Sprint"],
        transition: { id: "31", name: "Close" },
        settableFields: [
          { id: "assignee", name: "Assignee", type: "user" },
          { id: "customfield_13841", name: "Task Category", type: "option" },
          { id: "resolution", name: "Resolution", type: "resolution" },
        ],
      });
    }
    expect(calls.some((call) => call.method === "POST")).toBe(false);
  });

  it("rejects fields and a resolution on a transition without a screen", async () => {
    mockFetch(routeTransitions);

    await expect(createClient().transitionJiraIssue("DMP-1", { to: "In Progress", fields: { "Task Category": "Support" } })).rejects.toMatchObject({
      code: "field_not_on_screen",
      message: 'The "Start Progress" transition has no screen to take "Task Category"; edit the issue to set it',
      details: { settableFields: [] },
    });
    await expect(createClient().transitionJiraIssue("DMP-1", { to: "In Progress", resolution: "Done" })).rejects.toMatchObject({
      code: "field_not_on_screen",
      details: { fields: ["resolution"] },
    });
  });

  it("still reports a display name that matches two screen fields as ambiguous", async () => {
    const field = { name: "Category", schema: { type: "string" } };
    mockFetch(() => ({ body: { transitions: [{ id: "1", name: "Go", to: { name: "Next" }, hasScreen: true, fields: { customfield_1: field, customfield_2: field } }] } }));

    await expect(createClient().transitionJiraIssue("DMP-1", { to: "Go", fields: { Category: "x" } })).rejects.toMatchObject({ code: "field_ambiguous" });
  });

  it("fails before any POST when --to matches nothing", async () => {
    const calls = mockFetch(routeTransitions);

    await expect(createClient().transitionJiraIssue("DMP-1", { to: "Blocked" })).rejects.toMatchObject({ code: "transition_not_found" });
    expect(calls.some((call) => call.method === "POST")).toBe(false);
  });

  it("re-codes a Jira field rejection on the move", async () => {
    mockFetch((url, method) =>
      url.includes("/transitions") && method === "POST"
        ? { body: { errorMessages: [], errors: { resolution: "Resolution is required." } }, status: 400 }
        : routeTransitions(url, method)
    );

    try {
      await createClient().transitionJiraIssue("DMP-1", { to: "Done", resolution: "Done" });
      throw new Error("expected a throw");
    } catch (err) {
      expect((err as AtlassianFieldError).code).toBe("missing_required_field");
      expect((err as Error).message).toBe("Jira rejected the transition: Resolution is required.");
    }
  });
});

describe("transition resolution", () => {
  const post = (calls: Array<{ method: string; body: unknown }>) => calls.find((call) => call.method === "POST");

  it("sets the resolution by its canonical name", async () => {
    const calls = mockFetch(routeTransitions);

    await createClient().transitionJiraIssue("DMP-1", { to: "Done", resolution: "won't do" });

    expect(post(calls)?.body).toEqual({ transition: { id: "31" }, fields: { resolution: { name: "Won't Do" } } });
  });

  it("refuses to close without a resolution when the screen takes one, and lists the allowed values", async () => {
    const calls = mockFetch(routeTransitions);

    for (const dryRun of [false, true]) {
      try {
        await createClient().transitionJiraIssue("DMP-1", { to: "Done", fields: { "Task Category": "Support" } }, { dryRun });
        throw new Error("expected a throw");
      } catch (err) {
        expect(err).toBeInstanceOf(AtlassianFieldError);
        expect((err as AtlassianFieldError).code).toBe("resolution_required");
        expect((err as Error).message).toBe('Moving DMP-1 to "Done" needs a resolution; allowed values: Done, Won\'t Do');
        expect((err as AtlassianFieldError).details).toEqual({ field: "resolution", transition: { id: "31", name: "Close" }, allowedValues: ["Done", "Won't Do"] });
      }
    }
    expect(post(calls)).toBeUndefined();
  });

  it("refuses a resolution that is blank or cleared", async () => {
    const calls = mockFetch(routeTransitions);
    const client = createClient();

    for (const input of [{ resolution: " " }, { resolution: "json:null" }, { fields: { resolution: null } }, { fields: { Resolution: 'json:{"name":""}' } }]) {
      await expect(client.transitionJiraIssue("DMP-1", { to: "Done", ...input })).rejects.toMatchObject({ code: "resolution_required" });
    }
    expect(post(calls)).toBeUndefined();
  });

  it("takes a resolution given as a field, by id or display name", async () => {
    for (const name of ["resolution", "Resolution"]) {
      const calls = mockFetch(routeTransitions);
      await createClient().transitionJiraIssue("DMP-1", { to: "Done", fields: { [name]: "Done" } });
      expect(post(calls)?.body).toEqual({ transition: { id: "31" }, fields: { resolution: { name: "Done" } } });
    }
  });

  it("refuses a resolution given both ways", async () => {
    const calls = mockFetch(routeTransitions);

    for (const name of ["resolution", "Resolution"]) {
      await expect(createClient().transitionJiraIssue("DMP-1", { to: "Done", resolution: "Done", fields: { [name]: "Won't Do" } })).rejects.toMatchObject({ code: "field_duplicated" });
    }
    expect(post(calls)).toBeUndefined();
  });

  it("refuses a resolution the screen does not offer", async () => {
    mockFetch(routeTransitions);

    await expect(createClient().transitionJiraIssue("DMP-1", { to: "Done", resolution: "Fixed" })).rejects.toMatchObject({
      code: "field_value_not_allowed",
      details: { allowedValues: ["Done", "Won't Do"] },
    });
  });

  it("needs none when the target is not Done, or when its screen has no resolution", async () => {
    for (const to of ["Reopen", "Cancelled", "In Progress"]) {
      const calls = mockFetch(routeTransitions);
      await createClient().transitionJiraIssue("DMP-1", { to });
      expect(post(calls)).toBeDefined();
    }
  });
});

describe("transition comment", () => {
  const posted = { id: "10001", body: markdownToAdf("Shipped in **v2**"), created: "2026-12-01T09:15:00.000-0800" };
  const withComments = (comments: unknown[]) => (url: string, method: string) =>
    url.includes("/comment?") ? { body: { total: comments.length, comments } } : routeTransitions(url, method);

  it("goes in the same request as the move", async () => {
    const calls = mockFetch(withComments([posted]));

    await createClient().transitionJiraIssue("DMP-1", { to: "Done", resolution: "Done", comment: { body: "Shipped in **v2**" } });

    expect(calls.filter((call) => call.method !== "GET")).toEqual([
      {
        url: "https://example.atlassian.net/rest/api/3/issue/DMP-1/transitions",
        method: "POST",
        body: {
          transition: { id: "31" },
          fields: { resolution: { name: "Done" } },
          update: { comment: [{ add: { body: markdownToAdf("Shipped in **v2**") } }] },
        },
      },
    ]);
  });

  it("follows the plain format", async () => {
    mockFetch(routeTransitions);

    const result = await createClient().transitionJiraIssue(
      "DMP-1",
      { to: "Done", resolution: "Done", comment: { body: "===\n\n# Hi", format: "plain" } },
      { dryRun: true }
    );

    expect(result.payload?.update).toEqual({ comment: [{ add: { body: plainTextToAdf("===\n\n# Hi") } }] });
  });

  it("fails on an empty comment before any request", async () => {
    const calls = mockFetch(routeTransitions);

    await expect(createClient().transitionJiraIssue("DMP-1", { to: "Done", comment: { body: " " } })).rejects.toMatchObject({ code: "comment_body_required" });
    expect(calls).toEqual([]);
  });

  it("is refused on a transition without a screen, where Jira would drop it", async () => {
    const calls = mockFetch(routeTransitions);

    await expect(createClient().transitionJiraIssue("DMP-1", { to: "In Progress", comment: { body: "Starting" } })).rejects.toMatchObject({
      code: "comment_not_on_screen",
      message: 'The "Start Progress" transition has no screen, so Jira would drop a comment sent with it; move the issue without one, then add the comment',
      details: { issue: "DMP-1", transition: { id: "11", name: "Start Progress" } },
    });
    expect(calls.some((call) => call.method === "POST")).toBe(false);
  });

  it("is allowed on an empty screen", async () => {
    const calls = mockFetch((url, method) =>
      url.includes("/transitions") && method === "GET"
        ? { body: { transitions: [{ id: "7", name: "Go", to: { name: "Next" }, hasScreen: true, fields: {} }] } }
        : withComments([posted])(url, method)
    );

    await createClient().transitionJiraIssue("DMP-1", { to: "Go", comment: { body: "Shipped in **v2**" } });

    expect(calls.some((call) => call.method === "POST")).toBe(true);
  });

  it("is reported with its id and link once it is on the issue, even under a newer comment", async () => {
    const calls = mockFetch(withComments([{ id: "10002", body: plainTextToAdf("Automation: closed"), created: "2026-12-01T09:15:01.000-0800" }, posted]));

    const result = await createClient().transitionJiraIssue("DMP-1", { to: "Done", resolution: "Done", comment: { body: "Shipped in **v2**" } });

    expect(calls.find((call) => call.url.includes("/comment?"))?.url).toBe("https://example.atlassian.net/rest/api/3/issue/DMP-1/comment?orderBy=-created&maxResults=20");
    expect(result.status).toBe("transitioned");
    expect(result.comment).toEqual({
      id: "10001",
      created: "2026-12-01T09:15:00.000-0800",
      url: "https://example.atlassian.net/browse/DMP-1?focusedCommentId=10001",
    });
  });

  it("is reported as missing when Jira moved the issue but kept no comment", async () => {
    mockFetch(withComments([{ id: "9", body: plainTextToAdf("An older comment") }]));

    const result = await createClient().transitionJiraIssue("DMP-1", { to: "Done", resolution: "Done", comment: { body: "Shipped in **v2**" } });

    expect(result.status).toBe("transitioned_with_errors");
    expect(result.comment).toBeUndefined();
    expect(result.commentError).toBe("The issue moved, but the comment sent with it is not among its newest comments");
    expect(result.issue).toMatchObject({ status: "Done" });
  });

  it("does not turn a failed check into a failed move", async () => {
    mockFetch((url, method) => (url.includes("/comment?") ? { status: 500, body: { errorMessages: ["boom"] } } : routeTransitions(url, method)));

    const result = await createClient().transitionJiraIssue("DMP-1", { to: "Done", resolution: "Done", comment: { body: "Shipped" } });

    expect(result.status).toBe("transitioned");
    expect(result.warnings).toEqual(["The comment could not be confirmed (boom)"]);
  });
});

describe("transition outcome", () => {
  it("re-reads the issue after the move and reports its status, resolution, and resolution date", async () => {
    const calls = mockFetch(routeTransitions);

    const result = await createClient().transitionJiraIssue("DMP-1", { to: "Done", resolution: "Done" });

    expect(calls.map((call) => `${call.method} ${call.url.replace("https://example.atlassian.net/rest/api/3/issue", "")}`)).toEqual([
      "GET /DMP-1/transitions?expand=transitions.fields",
      "POST /DMP-1/transitions",
      "GET /DMP-1?fields=status%2Cresolution%2Cresolutiondate",
    ]);
    expect(result.issue).toEqual({ status: "Done", statusCategory: "Done", resolution: "Done", resolutionDate: "2026-12-01T09:15:00.000-0800" });
    expect(result.warnings).toBeUndefined();
  });

  it("reports an unresolved issue as null rather than leaving the fields out", async () => {
    mockFetch((url, method) =>
      url.includes("?fields=") ? { body: { id: "1", key: "DMP-1", fields: { status: { name: "In Progress" }, resolution: null, resolutiondate: null } } } : routeTransitions(url, method)
    );

    const result = await createClient().transitionJiraIssue("DMP-1", { to: "In Progress" });

    expect(result.issue).toEqual({ status: "In Progress", statusCategory: undefined, resolution: null, resolutionDate: null });
  });

  it("warns when the issue is now in a Done status with no resolution, which a screen without one allows", async () => {
    const unresolved = { status: { name: "Cancelled", statusCategory: { key: "done", name: "Done" } }, resolution: null, resolutiondate: null };
    mockFetch((url, method) => (url.includes("?fields=") ? { body: { id: "1", key: "DMP-1", fields: unresolved } } : routeTransitions(url, method)));

    const result = await createClient().transitionJiraIssue("DMP-1", { to: "Cancelled" });

    expect(result.status).toBe("transitioned");
    expect(result.warnings).toEqual(['DMP-1 is now "Cancelled", a Done status, with no resolution']);
  });

  it("does not turn a failed re-read into a failed move", async () => {
    mockFetch((url, method) => (url.includes("?fields=") ? { status: 500, body: { errorMessages: ["boom"] } } : routeTransitions(url, method)));

    const result = await createClient().transitionJiraIssue("DMP-1", { to: "In Progress" });

    expect(result.status).toBe("transitioned");
    expect(result.issue).toBeUndefined();
    expect(result.warnings).toEqual(["The issue moved but could not be re-read (boom)"]);
  });

  it("dry run returns the transition id and the full payload, and reads nothing back", async () => {
    const calls = mockFetch(routeTransitions);

    const result = await createClient().transitionJiraIssue("DMP-1", { to: "done", resolution: "done", comment: { body: "Shipped" } }, { dryRun: true });

    expect(result.transition.id).toBe("31");
    expect(result.payload).toEqual({
      transition: { id: "31" },
      fields: { resolution: { name: "Done" } },
      update: { comment: [{ add: { body: markdownToAdf("Shipped") } }] },
    });
    expect(result.issue).toBeUndefined();
    expect(calls).toHaveLength(1);
  });
});
