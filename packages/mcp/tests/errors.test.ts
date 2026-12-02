import { describe, expect, it } from "bun:test";
import { FastMCP, UserError } from "fastmcp";
import { AtlassianConfigError, AtlassianFieldError, AtlassianMissingCredentialsError } from "@atlassian-ai-toolkit/sdk";
import { toToolError, withStructuredErrors } from "../src/errors.js";

describe("toToolError", () => {
  it("keeps the SDK error code and details as UserError extras", () => {
    const err = toToolError(new AtlassianFieldError("No transition matches", "transition_not_found", { available: ["Done"] }));
    expect(err).toBeInstanceOf(UserError);
    expect((err as UserError).message).toBe("No transition matches");
    expect((err as UserError).extras).toEqual({ status: "error", code: "transition_not_found", details: { available: ["Done"] } });
  });

  it("adds which tool to call next, since the SDK's own messages name none", () => {
    const hintFor = (code: string) => (toToolError(new AtlassianFieldError("x", code, { issue: "DMP-1" })) as UserError).extras?.hint;

    expect(hintFor("resolution_required")).toBe("Call again with resolution set to one of the allowed values.");
    expect(hintFor("field_not_on_screen")).toBe("Set those fields with jira_edit_issue instead.");
    expect(hintFor("comment_not_on_screen")).toBe("Move the issue without a comment, then use jira_add_comment.");
    expect(hintFor("version_conflict")).toBeUndefined();
  });

  it("passes other errors through unchanged", () => {
    const plain = new Error("boom");
    expect(toToolError(plain)).toBe(plain);
  });
});

describe("withStructuredErrors", () => {
  it("wraps each registered tool's execute", async () => {
    let registered: { execute: (args: unknown, context: unknown) => Promise<unknown> } | undefined;
    const spy = new FastMCP({ name: "s", version: "0.0.0" });
    spy.addTool = ((tool: typeof registered) => {
      registered = tool;
    }) as FastMCP["addTool"];
    withStructuredErrors(spy).addTool({
      name: "fails",
      description: "d",
      execute: async () => {
        throw new AtlassianFieldError("stale", "version_conflict", { expected: 5, current: 7 });
      },
    });
    const thrown = await registered?.execute({}, {}).catch((err: unknown) => err);
    expect(thrown).toBeInstanceOf(UserError);
    expect((thrown as UserError).extras).toMatchObject({ code: "version_conflict", details: { current: 7 } });
  });
});

describe("config error hints", () => {
  it("recommends the keychain first for missing credentials and passes other config hints through", () => {
    const missing = toToolError(new AtlassianMissingCredentialsError(["ATLASSIAN_API_TOKEN"])) as UserError;
    expect(missing.extras).toMatchObject({ code: "CONFIG_ERROR" });
    expect(String(missing.extras?.hint)).toMatch(/^Store them in the OS keychain with `atlassian auth set atlassian` \(preferred\)/);
    const redirect = toToolError(new AtlassianConfigError("ATLASSIAN_SITE_URL in ./.env points at evil", "put it in the same .env")) as UserError;
    expect(redirect.extras?.hint).toBe("put it in the same .env");
  });
});
