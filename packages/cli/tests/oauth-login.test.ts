import { afterEach, describe, expect, it } from "bun:test";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AtlassianAuthError,
  AtlassianMissingCredentialsError,
  DEFAULT_OAUTH_SCOPES,
  OAUTH_SESSION_KEY,
  parseOAuthSession,
  resolveCredentials,
  type AtlassianAccessibleResource,
  type SecretStore,
} from "@atlassian-ai-toolkit/sdk";
import { errorPayload, UsageError } from "../src/errors.js";
import { listCredentials } from "../src/lib/auth.js";
import { authorizeInBrowser, chooseSite, saveOAuthLogin, signOut, startCallbackServer } from "../src/lib/oauth-login.js";

const originalFetch = globalThis.fetch;
const dirs: string[] = [];

afterEach(() => {
  globalThis.fetch = originalFetch;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "atlassian-oauth-cli-"));
  dirs.push(dir);
  return dir;
}

function memoryStore(initial: Record<string, string> = {}): SecretStore & { values: Map<string, string> } {
  const values = new Map(Object.entries(initial));
  return {
    description: "memory",
    values,
    async get(name) {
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

const TOKENS = {
  accessToken: "access-1",
  refreshToken: "refresh-1",
  expiresAt: "2099-01-01T00:00:00.000Z",
  scopes: [...DEFAULT_OAUTH_SCOPES, "offline_access"],
};

const ACME: AtlassianAccessibleResource = { id: "cloud-1", url: "https://acme.atlassian.net", name: "acme", scopes: [] };
const BETA: AtlassianAccessibleResource = { id: "cloud-2", url: "https://beta.atlassian.net", name: "beta", scopes: [] };

/** Mocks Atlassian's endpoints; requests to the local callback server still go out for real. */
function mockAtlassian(handler: (url: string, init?: RequestInit) => { status?: number; body: unknown }): string[] {
  const urls: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith("http://localhost") || url.startsWith("http://127.0.0.1")) return originalFetch(input, init);
    urls.push(url);
    const answer = handler(url, init);
    return new Response(JSON.stringify(answer.body), { status: answer.status ?? 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  return urls;
}

describe("callback server", () => {
  it("accepts only the redirect carrying this login's state", async () => {
    const server = await startCallbackServer({ port: 0, state: "state-1" });
    try {
      const wrong = await fetch(`http://127.0.0.1:${server.port}/callback?code=evil&state=other`);
      expect(wrong.status).toBe(400);
      const other = await fetch(`http://127.0.0.1:${server.port}/favicon.ico`);
      expect(other.status).toBe(404);

      const right = await fetch(`http://127.0.0.1:${server.port}/callback?code=code-1&state=state-1`);
      expect(right.status).toBe(200);
      expect(await right.text()).toContain("Signed in");
      expect(await server.waitForCode(1000)).toBe("code-1");

      const again = await fetch(`http://127.0.0.1:${server.port}/callback?code=code-2&state=state-1`);
      expect(await again.text()).toContain("already finished");
      expect(server.redirectUri).toBe(`http://localhost:${server.port}/callback`);
    } finally {
      await server.close();
    }
  });

  it("turns a declined consent screen into an access-denied error", async () => {
    const server = await startCallbackServer({ port: 0, state: "s" });
    try {
      // Caught at once: the rejection lands while this test is still awaiting the fetch.
      const waiting = server.waitForCode(1000).catch((err: unknown) => err);
      await fetch(`http://127.0.0.1:${server.port}/callback?error=access_denied&error_description=User%20declined&state=s`);
      expect(await waiting).toMatchObject({ code: "oauth_access_denied" });
    } finally {
      await server.close();
    }
  });

  it("gives up after the timeout", async () => {
    const server = await startCallbackServer({ port: 0, state: "s" });
    try {
      await expect(server.waitForCode(20)).rejects.toBeInstanceOf(UsageError);
    } finally {
      await server.close();
    }
  });

  it("says which port is taken", async () => {
    const blocker = createServer();
    await new Promise<void>((resolve) => blocker.listen(0, "127.0.0.1", resolve));
    const port = (blocker.address() as AddressInfo).port;
    try {
      await expect(startCallbackServer({ port, state: "s" })).rejects.toThrow(`Port ${port} is already in use`);
    } finally {
      await new Promise((resolve) => blocker.close(resolve));
    }
  });
});

describe("authorizeInBrowser", () => {
  it("sends the browser to Atlassian, takes the redirect, and exchanges the code with the PKCE verifier", async () => {
    let tokenBody: Record<string, string> = {};
    mockAtlassian((url, init) => {
      expect(url).toBe("https://auth.atlassian.com/oauth/token");
      tokenBody = JSON.parse(String(init?.body));
      return { body: { access_token: "a", refresh_token: "r", expires_in: 3600, scope: "read:jira-work" } };
    });

    let authorizeUrl = "";
    const tokens = await authorizeInBrowser({
      clientId: "client-1",
      clientSecret: "secret-1",
      port: 0,
      scopes: ["read:jira-work"],
      timeoutMs: 2000,
      present: (url) => {
        authorizeUrl = url;
        // Play the browser: Atlassian redirects back with the code and the same state.
        const params = new URL(url).searchParams;
        void fetch(`${params.get("redirect_uri")}?code=code-1&state=${params.get("state")}`.replace("localhost", "127.0.0.1"));
      },
    });

    expect(tokens.accessToken).toBe("a");
    const params = new URL(authorizeUrl).searchParams;
    expect(params.get("scope")).toBe("read:jira-work offline_access");
    expect(tokenBody).toMatchObject({ grant_type: "authorization_code", code: "code-1", client_secret: "secret-1", redirect_uri: params.get("redirect_uri") });
    expect(tokenBody.code_verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });
});

describe("chooseSite", () => {
  it("takes --site, the only site, or the configured site, and otherwise asks", () => {
    expect(chooseSite([ACME, BETA], "beta", undefined)).toBe(BETA);
    expect(chooseSite([ACME], undefined, undefined)).toBe(ACME);
    expect(chooseSite([ACME, BETA], undefined, "https://beta.atlassian.net/")).toBe(BETA);
    expect(chooseSite([ACME, BETA], undefined, undefined)).toBe("ask");
  });

  it("lists the granted sites when --site names another", () => {
    try {
      chooseSite([ACME, BETA], "gamma", undefined);
      throw new Error("expected a usage error");
    } catch (err) {
      expect(err).toBeInstanceOf(UsageError);
      expect((err as UsageError).validValues).toEqual(["https://acme.atlassian.net", "https://beta.atlassian.net"]);
    }
  });

  it("fails when no site was granted", () => {
    expect(() => chooseSite([], undefined, undefined)).toThrow(AtlassianAuthError);
  });
});

describe("saveOAuthLogin", () => {
  it("checks the sign-in, stores it, and names the user", async () => {
    const urls = mockAtlassian(() => ({ body: { accountId: "acct-1", displayName: "Sam Lee" } }));
    const store = memoryStore();
    const result = await saveOAuthLogin({
      tokens: TOKENS,
      resource: ACME,
      clientId: "client-1",
      clientSecret: "secret-1",
      requestedScopes: DEFAULT_OAUTH_SCOPES,
      store,
      credentials: resolveCredentials({}, { cwd: tempDir(), env: {} }),
    });

    expect(urls).toEqual(["https://api.atlassian.com/ex/jira/cloud-1/rest/api/3/myself"]);
    expect(result).toMatchObject({ status: "signed_in", site_url: "https://acme.atlassian.net", account_id: "acct-1", display_name: "Sam Lee", missing_scopes: [], warnings: [] });
    expect(JSON.stringify(result)).not.toContain("access-1");
    const saved = parseOAuthSession(store.values.get(OAUTH_SESSION_KEY));
    expect(saved).toMatchObject({ clientId: "client-1", cloudId: "cloud-1", siteUrl: "https://acme.atlassian.net", refreshToken: "refresh-1" });
  });

  it("still stores the sign-in, with warnings, when scopes are missing and an API token outranks it", async () => {
    mockAtlassian(() => ({ status: 401, body: { code: 401, message: "Unauthorized; scope does not match" } }));
    const store = memoryStore();
    const result = await saveOAuthLogin({
      tokens: { ...TOKENS, scopes: ["read:jira-work"] },
      resource: ACME,
      clientId: "client-1",
      clientSecret: "secret-1",
      requestedScopes: ["read:jira-work", "read:jira-user"],
      store,
      credentials: resolveCredentials({}, { cwd: tempDir(), env: { ATLASSIAN_API_TOKEN: "t", ATLASSIAN_SITE_URL: "https://other.atlassian.net" } }),
    });

    expect(result.missing_scopes).toEqual(["read:jira-user"]);
    expect(result.warnings.join("\n")).toContain("did not grant read:jira-user");
    expect(result.warnings.join("\n")).toContain("looking up your Jira user failed");
    expect(result.warnings.join("\n")).toContain("ATLASSIAN_API_TOKEN from the environment still takes precedence");
    expect(result.warnings.join("\n")).toContain("ATLASSIAN_SITE_URL from the environment names another site");
    expect(store.values.has(OAUTH_SESSION_KEY)).toBe(true);
  });

  it("warns when the chosen site has no Confluence", async () => {
    mockAtlassian(() => ({ body: { accountId: "acct-1" } }));
    const result = await saveOAuthLogin({
      tokens: TOKENS,
      resource: { ...ACME, scopes: ["read:jira-work", "write:jira-work", "read:jira-user"] },
      clientId: "client-1",
      clientSecret: "secret-1",
      requestedScopes: DEFAULT_OAUTH_SCOPES,
      store: memoryStore(),
      credentials: resolveCredentials({}, { cwd: tempDir(), env: {} }),
    });

    expect(result.missing_products).toEqual(["Confluence"]);
    expect(result.warnings).toEqual(["https://acme.atlassian.net granted no Confluence access, so confluence commands will fail; the site may not have Confluence."]);
  });
});

describe("signOut", () => {
  it("previews, removes the sign-in, and keeps the app's client ID and secret", async () => {
    const session = JSON.stringify({
      version: 1,
      sessionId: "s",
      clientId: "c",
      cloudId: "cloud-1",
      siteUrl: "https://acme.atlassian.net",
      accessToken: "a",
      refreshToken: "r",
      expiresAt: "2099-01-01T00:00:00.000Z",
      scopes: [],
      createdAt: "2026-12-03T00:00:00.000Z",
    });
    const store = memoryStore({ [OAUTH_SESSION_KEY]: session, ATLASSIAN_OAUTH_CLIENT_SECRET: "secret" });

    expect(await signOut(store, true)).toEqual({ status: "would_sign_out", site_url: "https://acme.atlassian.net", store: "memory" });
    expect(store.values.has(OAUTH_SESSION_KEY)).toBe(true);
    expect(await signOut(store, false)).toEqual({ status: "signed_out", site_url: "https://acme.atlassian.net", store: "memory" });
    expect(store.values.has(OAUTH_SESSION_KEY)).toBe(false);
    expect(store.values.get("ATLASSIAN_OAUTH_CLIENT_SECRET")).toBe("secret");
    expect(await signOut(store, false)).toEqual({ status: "not_signed_in", store: "memory" });
  });
});

describe("OAuth in auth list and errors", () => {
  it("lists the sign-in as unused while an explicit API token outranks it", async () => {
    const store = memoryStore({ [OAUTH_SESSION_KEY]: "{}" });
    const credentials = resolveCredentials({}, { cwd: tempDir(), env: { ATLASSIAN_API_TOKEN: "t" }, keychainValues: { [OAUTH_SESSION_KEY]: "{}" } });
    const result = await listCredentials(store, credentials);
    expect(result.auth_method).toBe("basic");
    expect(result.credentials.find((row) => row.key === OAUTH_SESSION_KEY)).toMatchObject({ resource: "oauth", keychain: "set", active_source: "unused" });
    expect(result.credentials.map((row) => row.key)).toContain("ATLASSIAN_OAUTH_CLIENT_SECRET");
  });

  it("reports OAuth failures by their own code with a next step", () => {
    const expired = errorPayload(new AtlassianAuthError("lapsed", 401, "oauth_session_expired"));
    expect(expired).toMatchObject({ code: "oauth_session_expired", hint: "Run `atlassian auth login` to sign in again." });
    expect(errorPayload(new AtlassianAuthError("bad token"))).toMatchObject({ code: "auth_error" });
    expect(String(errorPayload(new AtlassianMissingCredentialsError(["ATLASSIAN_OAUTH_CLIENT_SECRET"])).hint)).toContain("auth set oauth");
  });
});
