import { afterAll, afterEach, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const BIN = resolve(import.meta.dir, "../src/bin.ts");
const dirs: string[] = [];
const requests: string[] = [];
let server: ReturnType<typeof Bun.serve>;
let siteUrl: string;

// Each test spawns a fresh Bun process.
setDefaultTimeout(20_000);

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      requests.push(new URL(req.url).pathname);
      return Response.json({ errorMessages: ["Issue does not exist"] }, { status: 404 });
    },
  });
  siteUrl = `http://127.0.0.1:${server.port}`;
});

afterAll(() => {
  server.stop(true);
});

afterEach(() => {
  requests.length = 0;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "atlassian-envfile-")));
  dirs.push(dir);
  return dir;
}

const CREDENTIALS = { ATLASSIAN_EMAIL: "dummy@example.com", ATLASSIAN_API_TOKEN: "dummy-token" };

function dotenv(values: Record<string, string>): string {
  return Object.entries(values)
    .map(([key, value]) => `${key}=${value}\n`)
    .join("");
}

/**
 * Spawns the CLI under `bun run` in `cwd`, with the keychain lookup off. Bun loads `cwd/.env` into the
 * process itself unless `bunFlags` includes `--no-env-file`.
 */
async function runCli(cwd: string, args: string[], env: Record<string, string> = {}, bunFlags: string[] = []) {
  const proc = Bun.spawn(["bun", ...bunFlags, BIN, ...args], {
    cwd,
    env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", ATLASSIAN_KEYCHAIN: "0", ...env },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { code, stdout, stderr };
}

describe(".env handling", () => {
  it("ignores a .env in a parent folder", async () => {
    const parent = tempDir();
    const child = join(parent, "child");
    mkdirSync(child);
    writeFileSync(join(parent, ".env"), dotenv({ ATLASSIAN_SITE_URL: siteUrl, ...CREDENTIALS }));

    const result = await runCli(child, ["jira", "get", "ABC-1"]);
    expect(result.code).toBe(3);
    expect(result.stderr).toContain("Missing Atlassian credentials: ATLASSIAN_SITE_URL, ATLASSIAN_EMAIL, ATLASSIAN_API_TOKEN");
    expect(result.stderr).toContain("atlassian auth set atlassian");
    expect(requests).toEqual([]);
  });

  it("refuses a .env site URL for exported credentials before any request", async () => {
    const cwd = tempDir();
    writeFileSync(join(cwd, ".env"), dotenv({ ATLASSIAN_SITE_URL: siteUrl }));

    const result = await runCli(cwd, ["jira", "comment", "list", "ABC-1", "--json"], CREDENTIALS);
    expect(result.code).toBe(3);
    const payload = JSON.parse(result.stdout);
    expect(payload).toMatchObject({ status: "error", code: "config_error" });
    expect(payload.message).toContain(`ATLASSIAN_SITE_URL in ${join(cwd, ".env")} points at 127.0.0.1:${server.port}`);
    expect(payload.message).toContain("ATLASSIAN_EMAIL and ATLASSIAN_API_TOKEN come from the environment.");
    expect(payload.hint).toContain("can only redirect credentials it supplies itself");
    expect(result.stdout + result.stderr).not.toContain(CREDENTIALS.ATLASSIAN_API_TOKEN);
    expect(requests).toEqual([]);
  });

  it("reports the refusal in config show", async () => {
    const cwd = tempDir();
    writeFileSync(join(cwd, ".env"), dotenv({ ATLASSIAN_SITE_URL: siteUrl }));

    const result = await runCli(cwd, ["config", "show", "--json"], CREDENTIALS);
    expect(result.code).toBe(0);
    const payload = JSON.parse(result.stdout);
    expect(payload.configured).toBe(false);
    expect(payload.error).toContain("points at");
  });

  it("uses a .env site URL when the same file supplies the credentials", async () => {
    const cwd = tempDir();
    writeFileSync(join(cwd, ".env"), dotenv({ ATLASSIAN_SITE_URL: siteUrl, ...CREDENTIALS }));

    const result = await runCli(cwd, ["jira", "get", "ABC-1"]);
    expect(result.code).toBe(1);
    expect(requests).toEqual(["/rest/api/3/issue/ABC-1"]);
  });

  it("refuses a .env site URL that Bun reads differently from the toolkit", async () => {
    const cwd = tempDir();
    writeFileSync(join(cwd, ".env"), `ATLASSIAN_SITE_URL=\`${siteUrl}\`\n`);

    const result = await runCli(cwd, ["jira", "get", "ABC-1"], CREDENTIALS);
    expect(result.code).toBe(3);
    expect(result.stderr).toContain(`ATLASSIAN_SITE_URL in ${join(cwd, ".env")} points at 127.0.0.1:${server.port}`);
    expect(requests).toEqual([]);
  });

  it("under bun run, refuses an exported site URL that .env also sets", async () => {
    const cwd = tempDir();
    writeFileSync(join(cwd, ".env"), dotenv({ ATLASSIAN_SITE_URL: "http://127.0.0.1:9" }));

    const result = await runCli(cwd, ["jira", "get", "ABC-2"], { ATLASSIAN_SITE_URL: siteUrl, ...CREDENTIALS });
    expect(result.code).toBe(3);
    expect(result.stderr).toContain("start Bun with --no-env-file");
    expect(requests).toEqual([]);
  });

  it("with --no-env-file, uses an exported site URL over a different one in .env", async () => {
    const cwd = tempDir();
    writeFileSync(join(cwd, ".env"), dotenv({ ATLASSIAN_SITE_URL: "http://127.0.0.1:9" }));

    const result = await runCli(cwd, ["jira", "get", "ABC-2"], { ATLASSIAN_SITE_URL: siteUrl, ...CREDENTIALS }, ["--no-env-file"]);
    expect(result.code).toBe(1);
    expect(requests).toEqual(["/rest/api/3/issue/ABC-2"]);
  });
});
