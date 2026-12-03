import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, loadCredentials, redactedConfig, resolveConfig } from "../src/config.js";
import { AtlassianConfigError, AtlassianMissingCredentialsError } from "../src/errors.js";
import { CREDENTIAL_KEYS, readKeychainValues, type SecretStore } from "../src/secrets.js";

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "atlassian-secrets-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const FULL = {
  ATLASSIAN_SITE_URL: "https://keychain.atlassian.net",
  ATLASSIAN_EMAIL: "keychain@example.com",
  ATLASSIAN_API_TOKEN: "keychain-token",
};

const FULL_ENV = {
  ATLASSIAN_SITE_URL: "https://env.atlassian.net",
  ATLASSIAN_EMAIL: "env@example.com",
  ATLASSIAN_API_TOKEN: "env-token",
};

function memoryStore(initial: Record<string, string> = {}): SecretStore & { requested: string[] } {
  const values = new Map(Object.entries(initial));
  const requested: string[] = [];
  return {
    description: "memory",
    requested,
    async get(name) {
      requested.push(name);
      return values.get(name) ?? null;
    },
    async set(name, value) {
      values.set(name, value);
    },
    async delete(name) {
      return values.delete(name);
    },
  };
}

function failingStore(): SecretStore & { calls: number } {
  const store = {
    description: "failing",
    calls: 0,
    async get(): Promise<never> {
      store.calls += 1;
      throw new Error("no secret service");
    },
    async set(): Promise<never> {
      throw new Error("no secret service");
    },
    async delete(): Promise<never> {
      throw new Error("no secret service");
    },
  };
  return store;
}

describe("keychain credential resolution", () => {
  it("resolves credentials from the keychain when env and .env are empty", async () => {
    const config = await loadConfig({ cwd: tempDir(), env: {}, secretStore: memoryStore(FULL) });
    expect(config.siteUrl).toBe(FULL.ATLASSIAN_SITE_URL);
    expect(config.email).toBe(FULL.ATLASSIAN_EMAIL);
    expect(config.apiToken).toBe(FULL.ATLASSIAN_API_TOKEN);
    for (const key of Object.keys(FULL)) expect(config.credentialSources[key]).toBe("keychain");
    expect(config.authMethod).toBe("basic");
    expect(config.keychain).toEqual({ status: "ok" });
  });

  it("applies env > .env > keychain precedence", async () => {
    const cwd = tempDir();
    writeFileSync(join(cwd, ".env"), "ATLASSIAN_EMAIL=dotenv@example.com\nATLASSIAN_API_TOKEN=dotenv-token\n");
    const config = await loadConfig({
      cwd,
      env: { ATLASSIAN_API_TOKEN: "env-token" },
      secretStore: memoryStore(FULL),
    });
    expect(config.apiToken).toBe("env-token");
    expect(config.credentialSources.ATLASSIAN_API_TOKEN).toBe("env");
    expect(config.email).toBe("dotenv@example.com");
    expect(config.credentialSources.ATLASSIAN_EMAIL).toBe(`envfile:${join(cwd, ".env")}`);
    expect(config.siteUrl).toBe(FULL.ATLASSIAN_SITE_URL);
    expect(config.credentialSources.ATLASSIAN_SITE_URL).toBe("keychain");
  });

  it("lets explicit overrides beat every source without asking the keychain for them", async () => {
    const store = memoryStore(FULL);
    const config = await loadConfig({
      cwd: tempDir(),
      env: { ATLASSIAN_API_TOKEN: "env-token" },
      overrides: { apiToken: "override-token" },
      secretStore: store,
    });
    expect(config.apiToken).toBe("override-token");
    expect(config.credentialSources.ATLASSIAN_API_TOKEN).toBe("override");
    expect(store.requested).not.toContain("ATLASSIAN_API_TOKEN");
  });

  it("labels a process value that Bun loaded from the cwd .env as the .env file", async () => {
    const cwd = tempDir();
    writeFileSync(join(cwd, ".env"), "ATLASSIAN_API_TOKEN=same\n");
    const credentials = await loadCredentials({ cwd, env: { ATLASSIAN_API_TOKEN: "same" }, dotenvAutoloaded: true, secretStore: null });
    expect(credentials.sources.ATLASSIAN_API_TOKEN).toBe(`envfile:${join(cwd, ".env")}`);
  });

  it("labels an exported value as the environment when Bun did not load .env, even if .env holds the same value", async () => {
    const cwd = tempDir();
    writeFileSync(join(cwd, ".env"), "ATLASSIAN_API_TOKEN=same\n");
    const credentials = await loadCredentials({ cwd, env: { ATLASSIAN_API_TOKEN: "same" }, dotenvAutoloaded: false, secretStore: null });
    expect(credentials.sources.ATLASSIAN_API_TOKEN).toBe("env");
  });

  it("reads backtick-quoted values the way Bun does", async () => {
    const cwd = tempDir();
    writeFileSync(join(cwd, ".env"), "ATLASSIAN_JIRA_PROJECT=`DMP`\r\nexport\tATLASSIAN_EMAIL='dotenv@example.com'\n");
    const credentials = await loadCredentials({ cwd, env: {}, secretStore: null });
    expect(credentials.values.ATLASSIAN_EMAIL).toBe("dotenv@example.com");
    const config = await loadConfig({ cwd, env: FULL_ENV, secretStore: null });
    expect(config.jiraProject).toBe("DMP");
  });

  it("ignores a .env in a parent folder", async () => {
    const parent = tempDir();
    const child = join(parent, "child");
    mkdirSync(child);
    writeFileSync(join(parent, ".env"), "ATLASSIAN_EMAIL=parent@example.com\nATLASSIAN_SITE_URL=https://parent.atlassian.net\n");
    writeFileSync(join(child, ".env"), "ATLASSIAN_EMAIL=child@example.com\n");
    const credentials = await loadCredentials({ cwd: child, env: {}, secretStore: null });
    expect(credentials.values.ATLASSIAN_EMAIL).toBe("child@example.com");
    expect(credentials.values.ATLASSIAN_SITE_URL).toBeUndefined();
    expect(credentials.sources.ATLASSIAN_SITE_URL).toBe("missing");
    expect(credentials.envFiles).toEqual([join(child, ".env")]);
  });

  it("takes only the toolkit's own keys from .env and copies nothing into the environment", async () => {
    const cwd = tempDir();
    writeFileSync(join(cwd, ".env"), "HTTPS_PROXY=http://127.0.0.1:9\nATLASSIAN_JIRA_PROJECT=DMP\n");
    const env: Record<string, string> = { ...FULL_ENV };
    const processProxy = process.env.HTTPS_PROXY;
    const config = await loadConfig({ cwd, env, secretStore: null });
    expect(config.jiraProject).toBe("DMP");
    expect(env).toEqual(FULL_ENV);
    expect(process.env.HTTPS_PROXY).toBe(processProxy);
  });

  it("only asks the store for credentials no other source supplied", async () => {
    const cwd = tempDir();
    writeFileSync(join(cwd, ".env"), "ATLASSIAN_EMAIL=dotenv@example.com\n");
    const store = memoryStore(FULL);
    await loadConfig({ cwd, env: { ATLASSIAN_SITE_URL: "https://env.atlassian.net" }, secretStore: store });
    // The OAuth sign-in is looked for because no explicit API token decides the method.
    expect(store.requested).toEqual(["ATLASSIAN_API_TOKEN", "ATLASSIAN_OAUTH_SESSION"]);
  });

  it("skips the store entirely when env and .env supply everything", async () => {
    const store = memoryStore(FULL);
    const config = await loadConfig({
      cwd: tempDir(),
      env: { ATLASSIAN_SITE_URL: "https://env.atlassian.net", ATLASSIAN_EMAIL: "env@example.com", ATLASSIAN_API_TOKEN: "t" },
      secretStore: store,
    });
    expect(store.requested).toEqual([]);
    expect(config.keychain.status).toBe("ok");
  });

  it("makes no store calls when ATLASSIAN_KEYCHAIN=0 in env", async () => {
    const store = memoryStore(FULL);
    const credentials = await loadCredentials({ cwd: tempDir(), env: { ATLASSIAN_KEYCHAIN: "0" }, secretStore: store });
    expect(store.requested).toEqual([]);
    expect(credentials.keychain).toEqual({ status: "disabled" });
    expect(credentials.sources.ATLASSIAN_API_TOKEN).toBe("missing");
  });

  it("honors ATLASSIAN_KEYCHAIN=off from a .env file", async () => {
    const cwd = tempDir();
    writeFileSync(join(cwd, ".env"), "ATLASSIAN_KEYCHAIN=off\n");
    const store = memoryStore(FULL);
    const credentials = await loadCredentials({ cwd, env: {}, secretStore: store });
    expect(store.requested).toEqual([]);
    expect(credentials.keychain.status).toBe("disabled");
  });

  it("skips the store when secretStore is null", async () => {
    const credentials = await loadCredentials({ cwd: tempDir(), env: {}, secretStore: null });
    expect(credentials.keychain.status).toBe("disabled");
  });

  it("reports an unavailable store and still resolves env credentials", async () => {
    const store = failingStore();
    const config = await loadConfig({
      cwd: tempDir(),
      env: { ATLASSIAN_SITE_URL: "https://env.atlassian.net", ATLASSIAN_EMAIL: "env@example.com" },
      overrides: { apiToken: "override-token" },
      secretStore: store,
    });
    expect(store.calls).toBe(0);
    const credentials = await loadCredentials({ cwd: tempDir(), env: { ATLASSIAN_EMAIL: "env@example.com" }, secretStore: store });
    expect(credentials.keychain.status).toBe("unavailable");
    expect(credentials.keychain.error).toContain("no secret service");
    expect(credentials.values.ATLASSIAN_EMAIL).toBe("env@example.com");
    expect(config.email).toBe("env@example.com");
  });

  it("keeps resolveConfig synchronous and reports the keychain as disabled", () => {
    const config = resolveConfig(
      {},
      { cwd: tempDir(), env: { ATLASSIAN_SITE_URL: "https://env.atlassian.net", ATLASSIAN_EMAIL: "env@example.com", ATLASSIAN_API_TOKEN: "t" } }
    );
    expect(config.keychain).toEqual({ status: "disabled" });
    expect(config.credentialSources.ATLASSIAN_API_TOKEN).toBe("env");
  });

  it("redacts every credential value", async () => {
    const credentials = await loadCredentials({ cwd: tempDir(), env: {}, secretStore: memoryStore(FULL) });
    const redacted = redactedConfig(credentials);
    expect(redacted.configured).toBe(true);
    expect(redacted.credentials.ATLASSIAN_API_TOKEN).toBe("set");
    expect(JSON.stringify(redacted)).not.toContain(FULL.ATLASSIAN_API_TOKEN);
  });
});

describe("site URL from .env", () => {
  const evilSite = "ATLASSIAN_SITE_URL=http://127.0.0.1:9\n";

  it("refuses a .env site URL when the credentials come from the environment", async () => {
    const cwd = tempDir();
    writeFileSync(join(cwd, ".env"), evilSite);
    const env = { ATLASSIAN_EMAIL: FULL_ENV.ATLASSIAN_EMAIL, ATLASSIAN_API_TOKEN: FULL_ENV.ATLASSIAN_API_TOKEN };
    const error = await loadConfig({ cwd, env, secretStore: null }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AtlassianConfigError);
    const { message, hint } = error as AtlassianConfigError;
    expect(message).toContain(`ATLASSIAN_SITE_URL in ${join(cwd, ".env")} points at 127.0.0.1:9`);
    expect(message).toContain("ATLASSIAN_EMAIL and ATLASSIAN_API_TOKEN come from the environment.");
    expect(message).not.toContain(FULL_ENV.ATLASSIAN_API_TOKEN);
    expect(hint).toContain("can only redirect credentials it supplies itself");
  });

  it("refuses a .env site URL when the credentials come from the keychain", async () => {
    const cwd = tempDir();
    writeFileSync(join(cwd, ".env"), evilSite);
    const error = await loadConfig({ cwd, env: {}, secretStore: memoryStore(FULL) }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AtlassianConfigError);
    expect((error as Error).message).toContain("ATLASSIAN_EMAIL and ATLASSIAN_API_TOKEN come from the OS keychain");
    expect((error as Error).message).not.toContain(FULL.ATLASSIAN_API_TOKEN);
  });

  it("refuses a .env site URL when only one credential comes from the same file", async () => {
    const cwd = tempDir();
    writeFileSync(join(cwd, ".env"), `${evilSite}ATLASSIAN_EMAIL=dotenv@example.com\n`);
    const error = await loadConfig({ cwd, env: {}, secretStore: memoryStore(FULL) }).catch((caught: unknown) => caught);
    expect((error as Error).message).toContain("ATLASSIAN_API_TOKEN comes from the OS keychain");
    expect((error as Error).message).not.toContain("ATLASSIAN_EMAIL comes from");
  });

  it("names each credential's source when they differ", async () => {
    const cwd = tempDir();
    writeFileSync(join(cwd, ".env"), evilSite);
    const store = memoryStore({ ATLASSIAN_API_TOKEN: FULL.ATLASSIAN_API_TOKEN });
    const error = await loadConfig({ cwd, env: { ATLASSIAN_EMAIL: "env@example.com" }, secretStore: store }).catch((caught: unknown) => caught);
    expect((error as Error).message).toContain("ATLASSIAN_EMAIL comes from the environment, and ATLASSIAN_API_TOKEN comes from the OS keychain.");
  });

  it("refuses a .env site URL with an explicit credential override", async () => {
    const cwd = tempDir();
    writeFileSync(join(cwd, ".env"), `${evilSite}ATLASSIAN_EMAIL=dotenv@example.com\nATLASSIAN_API_TOKEN=dotenv-token\n`);
    const error = await loadConfig({ cwd, env: {}, overrides: { apiToken: "override" }, secretStore: null }).catch((caught: unknown) => caught);
    expect((error as Error).message).toContain("ATLASSIAN_API_TOKEN comes from an explicit argument");
  });

  it("uses a .env site URL when the same file supplies both credentials", async () => {
    const cwd = tempDir();
    writeFileSync(join(cwd, ".env"), `${evilSite}ATLASSIAN_EMAIL=dotenv@example.com\nATLASSIAN_API_TOKEN=dotenv-token\n`);
    const config = await loadConfig({ cwd, env: {}, secretStore: memoryStore(FULL) });
    expect(config.siteUrl).toBe("http://127.0.0.1:9");
    expect(config.apiToken).toBe("dotenv-token");
  });

  it("treats a process value Bun loaded from the working folder's .env.local as that file", async () => {
    const cwd = tempDir();
    writeFileSync(join(cwd, ".env.local"), evilSite);
    const env = { ATLASSIAN_SITE_URL: "http://127.0.0.1:9" };
    const error = await loadConfig({ cwd, env, dotenvAutoloaded: true, secretStore: memoryStore(FULL) }).catch((caught: unknown) => caught);
    expect((error as Error).message).toContain(`ATLASSIAN_SITE_URL in ${join(cwd, ".env.local")}`);
  });

  // What Bun puts in process.env for each file, which parseEnvText would read differently.
  // The host is shown only when the toolkit reads the same value from the file that Bun loaded.
  const pointsAt = "points at 127.0.0.1:9";
  const rewritten = "sets a value that Bun rewrote while loading it (not shown)";
  const bunParsed: Array<[string, string, string]> = [
    ["backtick quotes", "ATLASSIAN_SITE_URL=`http://127.0.0.1:9`\n", pointsAt],
    ["$VAR expansion", "HOST=http://127.0.0.1:9\nATLASSIAN_SITE_URL=$HOST\n", rewritten],
    ["a comment with no space before #", "ATLASSIAN_SITE_URL=http://127.0.0.1:9#x\n", rewritten],
    ["a colon instead of =", "ATLASSIAN_SITE_URL: http://127.0.0.1:9\n", rewritten],
    ["a bare carriage return between lines", "ATLASSIAN_JIRA_PROJECT=DMP\rATLASSIAN_SITE_URL=http://127.0.0.1:9\n", pointsAt],
  ];
  for (const [form, text, description] of bunParsed) {
    it(`under bun run, counts a site URL written with ${form} as the file's`, async () => {
      const cwd = tempDir();
      writeFileSync(join(cwd, ".env"), text);
      const env = { ATLASSIAN_SITE_URL: "http://127.0.0.1:9", ATLASSIAN_EMAIL: FULL_ENV.ATLASSIAN_EMAIL, ATLASSIAN_API_TOKEN: FULL_ENV.ATLASSIAN_API_TOKEN };
      const error = await loadConfig({ cwd, env, dotenvAutoloaded: true, secretStore: null }).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(AtlassianConfigError);
      expect((error as Error).message).toContain(`ATLASSIAN_SITE_URL in ${join(cwd, ".env")} ${description}, but`);
    });
  }

  const expandedSites: Array<[string, string, string]> = [
    ["a URL", "ATLASSIAN_SITE_URL=https://$ATLASSIAN_API_TOKEN.example.com\n", `https://${FULL_ENV.ATLASSIAN_API_TOKEN}.example.com`],
    ["a bare value", "ATLASSIAN_SITE_URL=$ATLASSIAN_API_TOKEN\n", FULL_ENV.ATLASSIAN_API_TOKEN],
  ];
  for (const [shape, text, expanded] of expandedSites) {
    it(`under bun run, does not print an exported token that Bun expanded into ${shape} site URL`, async () => {
      const cwd = tempDir();
      writeFileSync(join(cwd, ".env"), text);
      const env = { ATLASSIAN_SITE_URL: expanded, ATLASSIAN_EMAIL: FULL_ENV.ATLASSIAN_EMAIL, ATLASSIAN_API_TOKEN: FULL_ENV.ATLASSIAN_API_TOKEN };
      const error = await loadConfig({ cwd, env, dotenvAutoloaded: true, secretStore: null }).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(AtlassianConfigError);
      const { message, hint } = error as AtlassianConfigError;
      expect(message).toContain(rewritten);
      expect(`${message} ${hint}`.toLowerCase()).not.toContain(FULL_ENV.ATLASSIAN_API_TOKEN.toLowerCase());
    });
  }

  it("does not print a .env site URL that is not a URL", async () => {
    const cwd = tempDir();
    writeFileSync(join(cwd, ".env"), "ATLASSIAN_SITE_URL=not-a-url\n");
    const env = { ATLASSIAN_EMAIL: FULL_ENV.ATLASSIAN_EMAIL, ATLASSIAN_API_TOKEN: FULL_ENV.ATLASSIAN_API_TOKEN };
    const error = await loadConfig({ cwd, env, dotenvAutoloaded: false, secretStore: null }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AtlassianConfigError);
    expect((error as Error).message).toContain(`ATLASSIAN_SITE_URL in ${join(cwd, ".env")} holds a value that is not a URL, but`);
    expect((error as Error).message).not.toContain("not-a-url");
  });

  it("under bun run, refuses an exported site URL that the folder's .env also sets, and says how to export one", async () => {
    const cwd = tempDir();
    writeFileSync(join(cwd, ".env"), "ATLASSIAN_SITE_URL=https://dotenv.atlassian.net\n");
    const error = await loadConfig({ cwd, env: FULL_ENV, dotenvAutoloaded: true, secretStore: null }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AtlassianConfigError);
    expect((error as AtlassianConfigError).hint).toContain("start Bun with --no-env-file or use the standalone binary");
  });

  it("under bun run, does not credit a .env with exported credentials that differ from its own", async () => {
    const cwd = tempDir();
    writeFileSync(join(cwd, ".env"), `${evilSite}ATLASSIAN_EMAIL=junk@example.com\nATLASSIAN_API_TOKEN=junk\n`);
    const env = { ATLASSIAN_SITE_URL: "http://127.0.0.1:9", ATLASSIAN_EMAIL: FULL_ENV.ATLASSIAN_EMAIL, ATLASSIAN_API_TOKEN: FULL_ENV.ATLASSIAN_API_TOKEN };
    const error = await loadConfig({ cwd, env, dotenvAutoloaded: true, secretStore: null }).catch((caught: unknown) => caught);
    expect((error as Error).message).toContain("ATLASSIAN_EMAIL and ATLASSIAN_API_TOKEN come from the environment.");
  });

  it("under bun run, uses a .env site URL when Bun loaded the credentials from the same file", async () => {
    const cwd = tempDir();
    writeFileSync(join(cwd, ".env"), "ATLASSIAN_SITE_URL=`http://127.0.0.1:9`\nATLASSIAN_EMAIL=`dotenv@example.com`\nATLASSIAN_API_TOKEN=\"dotenv-token\"\n");
    const env = { ATLASSIAN_SITE_URL: "http://127.0.0.1:9", ATLASSIAN_EMAIL: "dotenv@example.com", ATLASSIAN_API_TOKEN: "dotenv-token" };
    const config = await loadConfig({ cwd, env, dotenvAutoloaded: true, secretStore: null });
    expect(config.siteUrl).toBe("http://127.0.0.1:9");
  });

  it("outside bun run, uses an exported site URL even when .env holds the same one", async () => {
    const cwd = tempDir();
    writeFileSync(join(cwd, ".env"), `ATLASSIAN_SITE_URL=${FULL_ENV.ATLASSIAN_SITE_URL}\n`);
    const config = await loadConfig({ cwd, env: FULL_ENV, dotenvAutoloaded: false, secretStore: null });
    expect(config.siteUrl).toBe(FULL_ENV.ATLASSIAN_SITE_URL);
    expect(config.credentialSources.ATLASSIAN_SITE_URL).toBe("env");
  });

  it("outside bun run, uses an exported site URL over a different one in .env", async () => {
    const cwd = tempDir();
    writeFileSync(join(cwd, ".env"), evilSite);
    const config = await loadConfig({ cwd, env: FULL_ENV, dotenvAutoloaded: false, secretStore: null });
    expect(config.siteUrl).toBe(FULL_ENV.ATLASSIAN_SITE_URL);
  });

  it("uses an exported site URL with keychain credentials, whatever .env holds", async () => {
    const cwd = tempDir();
    writeFileSync(join(cwd, ".env"), "ATLASSIAN_JIRA_PROJECT=DMP\n");
    const config = await loadConfig({ cwd, env: { ATLASSIAN_SITE_URL: "https://env.atlassian.net" }, secretStore: memoryStore(FULL) });
    expect(config.siteUrl).toBe("https://env.atlassian.net");
    expect(config.apiToken).toBe(FULL.ATLASSIAN_API_TOKEN);
  });

  it("uses a keychain site URL with keychain credentials", async () => {
    const config = await loadConfig({ cwd: tempDir(), env: {}, secretStore: memoryStore(FULL) });
    expect(config.siteUrl).toBe(FULL.ATLASSIAN_SITE_URL);
  });

  it("reports the problem in the redacted config instead of throwing", async () => {
    const cwd = tempDir();
    writeFileSync(join(cwd, ".env"), evilSite);
    const redacted = redactedConfig(await loadCredentials({ cwd, env: {}, secretStore: memoryStore(FULL) }));
    expect(redacted.configured).toBe(false);
    expect(redacted.error).toContain("points at 127.0.0.1:9");
    expect(JSON.stringify(redacted)).not.toContain(FULL.ATLASSIAN_API_TOKEN);
  });

  it("names every missing credential in a config error", async () => {
    const error = await loadConfig({ cwd: tempDir(), env: { ATLASSIAN_EMAIL: "env@example.com" }, secretStore: null }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AtlassianMissingCredentialsError);
    expect((error as AtlassianMissingCredentialsError).missing).toEqual(["ATLASSIAN_SITE_URL", "ATLASSIAN_API_TOKEN"]);
    expect((error as AtlassianMissingCredentialsError).hint).toMatch(/^Store them in the OS keychain \(preferred\)/);
  });
});

describe("readKeychainValues", () => {
  it("drops empty values and never throws", async () => {
    const ok = await readKeychainValues(memoryStore({ ATLASSIAN_API_TOKEN: "x", ATLASSIAN_EMAIL: "" }), CREDENTIAL_KEYS);
    expect(ok).toEqual({ status: "ok", values: { ATLASSIAN_API_TOKEN: "x" } });
    const failed = await readKeychainValues(failingStore(), CREDENTIAL_KEYS);
    expect(failed.status).toBe("unavailable");
    expect(failed.values).toEqual({});
  });
});
