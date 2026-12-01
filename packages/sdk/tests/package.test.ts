import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

/**
 * The SDK is used on its own from other TypeScript projects, so these tests install the packed package
 * into one and use it from there, rather than importing the source.
 */
const SDK = resolve(import.meta.dir, "..");
const TSC = Bun.resolveSync("typescript/bin/tsc", SDK);
const NODE = Bun.which("node");

setDefaultTimeout(60_000);

let project = "";

function run(command: string[], env: Record<string, string> = {}) {
  const result = Bun.spawnSync(command, { cwd: project, env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", ...env }, stdout: "pipe", stderr: "pipe" });
  return { code: result.exitCode, output: `${result.stdout}${result.stderr}`, stdout: result.stdout.toString() };
}

/** Closes an issue, the way a project with no CLI would. Optional values stay optional under strict settings. */
const APP = `
import { AtlassianClient, AtlassianFieldError } from "@atlassian-ai-toolkit/sdk";
import type { JiraIssueTransitionInput, JiraIssueTransitionResult } from "@atlassian-ai-toolkit/sdk";

const client = new AtlassianClient({ siteUrl: process.argv[2] ?? "", email: "user@example.com", apiToken: "test-token" });
const input: JiraIssueTransitionInput = { to: "Done", resolution: "Done", comment: { body: "===", format: "plain" } };
const result: JiraIssueTransitionResult = await client.transitionJiraIssue("DMP-1", input);

let refusal: unknown;
try {
  await client.transitionJiraIssue("DMP-1", { to: "Done" });
} catch (err) {
  if (err instanceof AtlassianFieldError) refusal = { code: err.code, details: err.details };
}
console.log(JSON.stringify({ status: result.status, issue: result.issue, commentId: result.comment?.id, refusal }));
`;

const TSCONFIG = {
  compilerOptions: {
    target: "ES2022",
    module: "NodeNext",
    moduleResolution: "NodeNext",
    strict: true,
    exactOptionalPropertyTypes: true,
    noUncheckedIndexedAccess: true,
    verbatimModuleSyntax: true,
    skipLibCheck: false,
    types: [],
    lib: ["ES2022", "DOM"],
  },
  files: ["app.ts", "globals.d.ts"],
};

beforeAll(() => {
  project = mkdtempSync(join(tmpdir(), "atlassian-sdk-consumer-"));
  writeFileSync(join(project, "package.json"), JSON.stringify({ name: "consumer", private: true, type: "module" }));
  writeFileSync(join(project, "app.ts"), APP);
  writeFileSync(join(project, "globals.d.ts"), "declare const process: { argv: string[] };");
  writeFileSync(join(project, "tsconfig.json"), JSON.stringify(TSCONFIG));

  // Packing builds first. Unpacking by hand, with zod linked in, needs no registry.
  const pack = Bun.spawnSync(["bun", "pm", "pack", "--destination", project], { cwd: SDK, stdout: "pipe", stderr: "pipe" });
  expect(`${pack.stdout}${pack.stderr}`).toContain(".tgz");
  const tarball = Array.from(new Bun.Glob("*.tgz").scanSync(project))[0] ?? "";
  const installed = join(project, "node_modules/@atlassian-ai-toolkit/sdk");
  mkdirSync(installed, { recursive: true });
  expect(run(["tar", "-xzf", tarball, "--strip-components", "1", "-C", installed])).toMatchObject({ code: 0, output: "" });
  symlinkSync(dirname(Bun.resolveSync("zod/package.json", SDK)), join(project, "node_modules/zod"));
});

afterAll(() => {
  rmSync(project, { recursive: true, force: true });
});

/** A Jira with one Done transition, whose screen takes a resolution. */
function startJira() {
  const writes: unknown[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const { pathname } = new URL(request.url);
      if (request.method === "POST") {
        writes.push(await request.json());
        return new Response(null, { status: 204 });
      }
      if (pathname.endsWith("/transitions")) {
        const resolution = { required: true, name: "Resolution", schema: { type: "resolution", system: "resolution" }, allowedValues: [{ name: "Done" }] };
        return Response.json({ transitions: [{ id: "31", name: "Done", to: { name: "Done", statusCategory: { key: "done", name: "Done" } }, hasScreen: true, fields: { resolution } }] });
      }
      if (pathname.endsWith("/comment")) {
        return Response.json({ comments: [{ id: "10001", body: { type: "doc", version: 1, content: [{ type: "paragraph", content: [{ type: "text", text: "===" }] }] } }] });
      }
      return Response.json({ id: "1", key: "DMP-1", fields: { status: { name: "Done", statusCategory: { key: "done", name: "Done" } }, resolution: { name: "Done" }, resolutiondate: "2026-12-01T09:15:00.000-0800" } });
    },
  });
  return { url: `http://127.0.0.1:${server.port}`, writes, stop: () => server.stop(true) };
}

async function closeIssue(command: (url: string) => string[]) {
  const jira = startJira();
  try {
    // Spawned asynchronously, since the mock answers from this process.
    const proc = Bun.spawn(command(jira.url), { cwd: project, env: { PATH: process.env.PATH ?? "" }, stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { result: stdout.length > 0 ? JSON.parse(stdout) : stderr, writes: jira.writes };
  } finally {
    jira.stop();
  }
}

const expected = {
  result: {
    status: "transitioned",
    issue: { status: "Done", statusCategory: "Done", resolution: "Done", resolutionDate: "2026-12-01T09:15:00.000-0800" },
    commentId: "10001",
    refusal: { code: "resolution_required", details: { field: "resolution", transition: { id: "31", name: "Done" }, allowedValues: ["Done"] } },
  },
  writes: [
    {
      transition: { id: "31" },
      fields: { resolution: { name: "Done" } },
      update: { comment: [{ add: { body: { type: "doc", version: 1, content: [{ type: "paragraph", content: [{ type: "text", text: "===" }] }] } } }] },
    },
  ],
};

describe("the packed SDK in another TypeScript project", () => {
  it("type-checks under strict Node settings, without checking the SDK's own source", () => {
    const { code, output } = run(["bun", TSC, "--noEmit", "-p", "."]);

    expect(output).toBe("");
    expect(code).toBe(0);
  });

  it.skipIf(NODE === null)("closes an issue under plain Node", async () => {
    expect(run(["bun", TSC, "--outDir", "out", "-p", "."]).code).toBe(0);

    expect(await closeIssue((url) => ["node", "out/app.js", url])).toEqual(expected);
  });

  it("closes an issue under Bun", async () => {
    expect(await closeIssue((url) => ["bun", "app.ts", url])).toEqual(expected);
  });

  it("ships the build and its types, and no source or tests", () => {
    const files = Array.from(new Bun.Glob("**/*").scanSync(join(project, "node_modules/@atlassian-ai-toolkit/sdk")));

    expect(files).toContain("dist/index.js");
    expect(files).toContain("dist/index.d.ts");
    expect(files).toContain("README.md");
    expect(files.filter((file) => file.startsWith("src/") || file.startsWith("tests/"))).toEqual([]);
  });
});
