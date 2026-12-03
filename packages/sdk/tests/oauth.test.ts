import { afterEach, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AtlassianClient } from "../src/client.js";
import { loadConfig, loadCredentials, redactedConfig } from "../src/config.js";
import { AtlassianConfigError, AtlassianMissingCredentialsError } from "../src/errors.js";
import {
  AtlassianOAuthSessionManager,
  buildAuthorizeUrl,
  createPkcePair,
  DEFAULT_OAUTH_SCOPES,
  exchangeAtlassianOAuthCode,
  findAccessibleResource,
  listAtlassianAccessibleResources,
  missingOAuthScopes,
  parseOAuthSession,
  productsMissingFromSite,
  refreshAtlassianOAuthToken,
  type AtlassianOAuthSession,
} from "../src/oauth.js";
import { OAUTH_SESSION_KEY, type SecretStore } from "../src/secrets.js";

const originalFetch = globalThis.fetch;
const dirs: string[] = [];

afterEach(() => {
  globalThis.fetch = originalFetch;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "atlassian-oauth-"));
  dirs.push(dir);
  return dir;
}

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: unknown;
}

/** Answers each request with the first handler whose prefix matches its URL. */
function mockFetch(routes: Array<[string, (call: Call) => { status?: number; body: unknown }]>): Call[] {
  const calls: Call[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const headers = Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>));
    const raw = typeof init?.body === "string" ? init.body : undefined;
    const call: Call = { url: String(input), method: init?.method ?? "GET", headers, ...(raw ? { body: JSON.parse(raw) } : {}) };
    calls.push(call);
    const route = routes.find(([prefix]) => call.url.startsWith(prefix));
    if (!route) throw new Error(`unexpected request ${call.url}`);
    const answer = route[1](call);
    return new Response(JSON.stringify(answer.body), { status: answer.status ?? 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  return calls;
}

function memoryStore(initial: Record<string, string> = {}): SecretStore & { values: Map<string, string>; requested: string[] } {
  const values = new Map(Object.entries(initial));
  const requested: string[] = [];
  return {
    description: "memory",
    values,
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

const NOW = new Date("2026-12-03T12:00:00.000Z");

function session(overrides: Partial<AtlassianOAuthSession> = {}): AtlassianOAuthSession {
  return {
    version: 1,
    sessionId: "session-1",
    clientId: "client-1",
    cloudId: "cloud-1",
    siteUrl: "https://acme.atlassian.net",
    siteName: "acme",
    accessToken: "access-1",
    refreshToken: "refresh-1",
    expiresAt: "2026-12-03T13:00:00.000Z",
    scopes: [...DEFAULT_OAUTH_SCOPES],
    createdAt: "2026-12-03T11:00:00.000Z",
    ...overrides,
  };
}

const TOKEN_URL = "https://auth.atlassian.com/oauth/token";
const GATEWAY = "https://api.atlassian.com/ex/";

describe("authorize URL and PKCE", () => {
  it("asks for consent with offline_access added once and an S256 challenge", () => {
    const url = new URL(
      buildAuthorizeUrl({
        clientId: "client-1",
        redirectUri: "http://localhost:8723/callback",
        scopes: ["read:jira-work", "offline_access"],
        state: "state-1",
        codeChallenge: "challenge-1",
      })
    );
    expect(url.origin + url.pathname).toBe("https://auth.atlassian.com/authorize");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      audience: "api.atlassian.com",
      client_id: "client-1",
      scope: "read:jira-work offline_access",
      redirect_uri: "http://localhost:8723/callback",
      state: "state-1",
      response_type: "code",
      prompt: "consent",
      code_challenge: "challenge-1",
      code_challenge_method: "S256",
    });
  });

  it("derives the challenge as the base64url SHA-256 of the verifier", () => {
    const { verifier, challenge } = createPkcePair();
    expect(verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(challenge).toBe(createHash("sha256").update(verifier).digest("base64url"));
  });
});

describe("token endpoint", () => {
  it("exchanges a code with the secret and verifier and dates the expiry", async () => {
    const calls = mockFetch([[TOKEN_URL, () => ({ body: { access_token: "a", refresh_token: "r", expires_in: 3600, scope: "read:jira-work offline_access" } })]]);
    const tokens = await exchangeAtlassianOAuthCode({
      clientId: "client-1",
      clientSecret: "secret-1",
      code: "code-1",
      redirectUri: "http://localhost:8723/callback",
      codeVerifier: "verifier-1",
      now: NOW,
    });
    expect(tokens).toEqual({ accessToken: "a", refreshToken: "r", expiresAt: "2026-12-03T13:00:00.000Z", scopes: ["read:jira-work", "offline_access"] });
    expect(calls[0]?.method).toBe("POST");
    expect(calls[0]?.body).toEqual({
      grant_type: "authorization_code",
      client_id: "client-1",
      client_secret: "secret-1",
      code: "code-1",
      redirect_uri: "http://localhost:8723/callback",
      code_verifier: "verifier-1",
    });
  });

  it("names an expired or revoked refresh token as a lapsed sign-in", async () => {
    mockFetch([[TOKEN_URL, () => ({ status: 403, body: { error: "invalid_grant", error_description: "Unknown or invalid refresh token." } })]]);
    await expect(refreshAtlassianOAuthToken({ clientId: "c", clientSecret: "s", refreshToken: "r" })).rejects.toMatchObject({
      code: "oauth_session_expired",
      statusCode: 401,
    });
  });

  it("names a wrong client secret, and a reused code, separately", async () => {
    mockFetch([[TOKEN_URL, () => ({ status: 401, body: { error: "access_denied", error_description: "Unauthorized" } })]]);
    await expect(refreshAtlassianOAuthToken({ clientId: "c", clientSecret: "bad", refreshToken: "r" })).rejects.toMatchObject({ code: "oauth_invalid_client" });

    mockFetch([[TOKEN_URL, () => ({ status: 400, body: { error: "invalid_grant" } })]]);
    await expect(
      exchangeAtlassianOAuthCode({ clientId: "c", clientSecret: "s", code: "used", redirectUri: "http://localhost:8723/callback" })
    ).rejects.toMatchObject({ code: "oauth_code_rejected" });
  });

  it("keeps the old refresh token and scopes when a refresh response omits them", async () => {
    mockFetch([[TOKEN_URL, () => ({ body: { access_token: "a2", expires_in: 60 } })]]);
    const tokens = await refreshAtlassianOAuthToken({ clientId: "c", clientSecret: "s", refreshToken: "r1", scopes: ["read:jira-work"], now: NOW });
    expect(tokens).toMatchObject({ accessToken: "a2", refreshToken: "r1", scopes: ["read:jira-work"] });
  });
});

describe("granted sites", () => {
  const resources = [
    { id: "cloud-1", url: "https://acme.atlassian.net", name: "acme", scopes: ["read:jira-work"] },
    { id: "cloud-2", url: "https://beta.atlassian.net", name: "Beta Corp", scopes: [] },
  ];

  it("merges one site listed per product and trims the trailing slash", async () => {
    const calls = mockFetch([
      [
        "https://api.atlassian.com/oauth/token/accessible-resources",
        () => ({
          body: [
            { id: "cloud-1", url: "https://acme.atlassian.net/", name: "acme", scopes: ["read:jira-work"] },
            { id: "cloud-1", url: "https://acme.atlassian.net", name: "acme", scopes: ["read:page:confluence"] },
          ],
        }),
      ],
    ]);
    expect(await listAtlassianAccessibleResources("token-1")).toEqual([
      { id: "cloud-1", url: "https://acme.atlassian.net", name: "acme", scopes: ["read:jira-work", "read:page:confluence"] },
    ]);
    expect(calls[0]?.headers.Authorization).toBe("Bearer token-1");
  });

  it("finds a site by URL, bare host, subdomain, name, or cloud id", () => {
    for (const wanted of ["https://beta.atlassian.net/jira", "beta.atlassian.net", "beta", "beta corp", "cloud-2"]) {
      expect(findAccessibleResource(resources, wanted)?.id).toBe("cloud-2");
    }
    expect(findAccessibleResource(resources, "gamma")).toBeUndefined();
  });

  it("lists the toolkit scopes a grant lacks, ignoring offline_access", () => {
    expect(missingOAuthScopes(["read:jira-work", "offline_access"], ["read:jira-work", "write:jira-work", "offline_access"])).toEqual(["write:jira-work"]);
  });

  it("names the products a site granted no scope for", () => {
    const jiraOnly = ["read:jira-work", "read:sprint:jira-software"];
    expect(productsMissingFromSite(jiraOnly)).toEqual(["Confluence"]);
    expect(productsMissingFromSite(jiraOnly, ["read:jira-work", "offline_access"])).toEqual([]);
    expect(productsMissingFromSite(["read:page:confluence"])).toEqual(["Jira"]);
    expect(productsMissingFromSite([])).toEqual([]);
  });
});

describe("AtlassianOAuthSessionManager", () => {
  const refreshed = { access_token: "access-2", refresh_token: "refresh-2", expires_in: 3600, scope: "read:jira-work" };

  it("hands out a fresh token without calling Atlassian", async () => {
    const calls = mockFetch([]);
    const manager = new AtlassianOAuthSessionManager({ session: session(), clientSecret: "s", now: () => NOW });
    expect(await manager.getAccessToken()).toBe("access-1");
    expect(calls).toEqual([]);
  });

  it("refreshes a token about to expire and writes the rotated session back", async () => {
    const calls = mockFetch([[TOKEN_URL, () => ({ body: refreshed })]]);
    const stale = session({ expiresAt: "2026-12-03T12:01:00.000Z" });
    const store = memoryStore({ [OAUTH_SESSION_KEY]: JSON.stringify(stale) });
    const manager = new AtlassianOAuthSessionManager({ session: stale, clientSecret: "secret-1", store, now: () => NOW });

    expect(await manager.getAccessToken()).toBe("access-2");
    expect(calls[0]?.body).toEqual({ grant_type: "refresh_token", client_id: "client-1", client_secret: "secret-1", refresh_token: "refresh-1" });
    const saved = parseOAuthSession(store.values.get(OAUTH_SESSION_KEY));
    expect(saved).toMatchObject({ sessionId: "session-1", accessToken: "access-2", refreshToken: "refresh-2", expiresAt: "2026-12-03T13:00:00.000Z" });
  });

  it("shares one refresh between parallel requests", async () => {
    const calls = mockFetch([[TOKEN_URL, () => ({ body: refreshed })]]);
    const manager = new AtlassianOAuthSessionManager({ session: session({ expiresAt: NOW.toISOString() }), clientSecret: "s", now: () => NOW });
    expect(await Promise.all([manager.getAccessToken(), manager.getAccessToken(), manager.getAccessToken()])).toEqual(["access-2", "access-2", "access-2"]);
    expect(calls).toHaveLength(1);
  });

  it("uses a token another process already refreshed instead of spending its own refresh token", async () => {
    const calls = mockFetch([]);
    const newer = session({ accessToken: "access-9", refreshToken: "refresh-9", expiresAt: "2026-12-03T13:30:00.000Z" });
    const store = memoryStore({ [OAUTH_SESSION_KEY]: JSON.stringify(newer) });
    const manager = new AtlassianOAuthSessionManager({ session: session(), clientSecret: "s", store, now: () => NOW });

    expect(await manager.getAccessToken({ forceRefresh: true })).toBe("access-9");
    expect(calls).toEqual([]);
  });

  it("stops after a sign-out instead of bringing the session back", async () => {
    mockFetch([[TOKEN_URL, () => ({ body: refreshed })]]);
    const manager = new AtlassianOAuthSessionManager({ session: session({ expiresAt: NOW.toISOString() }), clientSecret: "s", store: memoryStore(), now: () => NOW });
    await expect(manager.getAccessToken()).rejects.toMatchObject({ code: "oauth_signed_out" });
  });

  it("refuses to switch sites under a running process", async () => {
    const other = session({ sessionId: "session-2", cloudId: "cloud-2", siteUrl: "https://beta.atlassian.net" });
    const store = memoryStore({ [OAUTH_SESSION_KEY]: JSON.stringify(other) });
    const manager = new AtlassianOAuthSessionManager({ session: session({ expiresAt: NOW.toISOString() }), clientSecret: "s", store, now: () => NOW });
    await expect(manager.getAccessToken()).rejects.toMatchObject({ code: "oauth_session_changed" });
  });
});

describe("AtlassianClient with an OAuth sign-in", () => {
  function oauthClient(manager: AtlassianOAuthSessionManager): AtlassianClient {
    return new AtlassianClient({ siteUrl: "https://acme.atlassian.net", oauth: { cloudId: "cloud-1", tokens: manager } });
  }

  it("sends Jira and Confluence requests through the API gateway with a bearer token", async () => {
    const calls = mockFetch([
      [`${GATEWAY}jira/cloud-1/rest/api/3/myself`, () => ({ body: { accountId: "acct-1", displayName: "Sam" } })],
      [`${GATEWAY}confluence/cloud-1/wiki/api/v2/pages/42`, () => ({ body: { id: "42", title: "Page", status: "current" } })],
    ]);
    const client = oauthClient(new AtlassianOAuthSessionManager({ session: session(), clientSecret: "s", now: () => NOW }));

    expect(await client.whoami()).toMatchObject({ accountId: "acct-1", site: "https://acme.atlassian.net" });
    await client.getConfluencePage("42");
    expect(calls.map((call) => call.url.split("?")[0])).toEqual([
      `${GATEWAY}jira/cloud-1/rest/api/3/myself`,
      `${GATEWAY}confluence/cloud-1/wiki/api/v2/pages/42`,
    ]);
    expect(calls[0]?.headers.Authorization).toBe("Bearer access-1");
  });

  it("refreshes once and retries when the API rejects the token", async () => {
    let myselfCalls = 0;
    const calls = mockFetch([
      [TOKEN_URL, () => ({ body: { access_token: "access-2", refresh_token: "refresh-2", expires_in: 3600 } })],
      [
        `${GATEWAY}jira/cloud-1/rest/api/3/myself`,
        () => (++myselfCalls === 1 ? { status: 401, body: { code: 401, message: "Unauthorized" } } : { body: { accountId: "acct-1" } }),
      ],
    ]);
    const client = oauthClient(new AtlassianOAuthSessionManager({ session: session(), clientSecret: "s", now: () => NOW }));

    expect((await client.whoami()).accountId).toBe("acct-1");
    expect(calls.map((call) => call.headers.Authorization ?? "token-endpoint")).toEqual(["Bearer access-1", "token-endpoint", "Bearer access-2"]);
  });

  it("reports a missing scope without refreshing", async () => {
    const calls = mockFetch([
      [`${GATEWAY}jira/cloud-1/rest/agile/1.0/sprint/7`, () => ({ status: 401, body: { code: 401, message: "Unauthorized; scope does not match" } })],
    ]);
    const client = oauthClient(new AtlassianOAuthSessionManager({ session: session(), clientSecret: "s", now: () => NOW }));

    await expect(client.getJiraSprint(7)).rejects.toMatchObject({
      code: "oauth_scope_missing",
      details: { path: "/rest/agile/1.0/sprint/7" },
    });
    expect(calls).toHaveLength(1);
  });

  it("says the site lacks the product when the gateway has nowhere to route", async () => {
    mockFetch([
      [
        `${GATEWAY}confluence/cloud-1/wiki/api/v2/pages/42`,
        () => ({ status: 404, body: { status: 404, error: "Not Found", message: "No message available", path: "/ex/confluence/cloud-1/wiki/api/v2/pages/42" } }),
      ],
      [`${GATEWAY}jira/cloud-1/rest/api/3/issue/NOPE-1`, () => ({ status: 404, body: { errorMessages: ["Issue does not exist or you do not have permission to see it."], errors: {} } })],
    ]);
    const client = oauthClient(new AtlassianOAuthSessionManager({ session: session(), clientSecret: "s", now: () => NOW }));

    await expect(client.getConfluencePage("42")).rejects.toMatchObject({
      code: "oauth_product_unavailable",
      statusCode: 404,
      details: { product: "Confluence", path: "/wiki/api/v2/pages/42" },
    });
    await expect(client.getJiraIssue("NOPE-1")).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});

describe("choosing between an API token and an OAuth sign-in", () => {
  const stored = (extra: Record<string, string> = {}) =>
    memoryStore({ [OAUTH_SESSION_KEY]: JSON.stringify(session()), ATLASSIAN_OAUTH_CLIENT_SECRET: "secret-1", ...extra });

  it("uses the keychain sign-in when no explicit API token is set", async () => {
    const config = await loadConfig({ cwd: tempDir(), env: {}, secretStore: stored({ ATLASSIAN_API_TOKEN: "keychain-token" }) });
    expect(config.authMethod).toBe("oauth");
    expect(config.siteUrl).toBe("https://acme.atlassian.net");
    expect(config.oauth?.cloudId).toBe("cloud-1");
  });

  it("lets an API token from env win, without reading the sign-in", async () => {
    const store = stored();
    const config = await loadConfig({
      cwd: tempDir(),
      env: { ATLASSIAN_SITE_URL: "https://env.atlassian.net", ATLASSIAN_EMAIL: "env@example.com", ATLASSIAN_API_TOKEN: "env-token" },
      secretStore: store,
    });
    expect(config.authMethod).toBe("basic");
    expect(store.requested).toEqual([]);
  });

  it("lets an API token from .env win too", async () => {
    const cwd = tempDir();
    writeFileSync(join(cwd, ".env"), "ATLASSIAN_SITE_URL=https://dot.atlassian.net\nATLASSIAN_EMAIL=d@example.com\nATLASSIAN_API_TOKEN=dot\n");
    const config = await loadConfig({ cwd, env: {}, dotenvAutoloaded: false, secretStore: stored() });
    expect(config.authMethod).toBe("basic");
    expect(config.siteUrl).toBe("https://dot.atlassian.net");
  });

  it("reads the app's client ID and secret only once a sign-in is found", async () => {
    const store = memoryStore({ ATLASSIAN_SITE_URL: "https://k.atlassian.net", ATLASSIAN_EMAIL: "k@example.com", ATLASSIAN_API_TOKEN: "k" });
    const config = await loadConfig({ cwd: tempDir(), env: {}, secretStore: store });
    expect(config.authMethod).toBe("basic");
    expect(store.requested).not.toContain("ATLASSIAN_OAUTH_CLIENT_SECRET");
  });

  it("needs the client secret to refresh, and says so", async () => {
    const store = memoryStore({ [OAUTH_SESSION_KEY]: JSON.stringify(session()) });
    const error = await loadConfig({ cwd: tempDir(), env: {}, secretStore: store }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AtlassianMissingCredentialsError);
    expect((error as AtlassianMissingCredentialsError).missing).toEqual(["ATLASSIAN_OAUTH_CLIENT_SECRET"]);
  });

  it("refuses a site URL set for another site", async () => {
    const error = await loadConfig({ cwd: tempDir(), env: { ATLASSIAN_SITE_URL: "https://other.atlassian.net" }, secretStore: stored() }).catch(
      (caught: unknown) => caught
    );
    expect(error).toBeInstanceOf(AtlassianConfigError);
    expect((error as Error).message).toContain("Signed in to https://acme.atlassian.net");
  });

  it("accepts a site URL that names the signed-in site", async () => {
    const config = await loadConfig({ cwd: tempDir(), env: { ATLASSIAN_SITE_URL: "https://acme.atlassian.net/" }, secretStore: stored() });
    expect(config.authMethod).toBe("oauth");
  });

  it("refuses a client ID for a different app than the sign-in's", async () => {
    await expect(loadConfig({ cwd: tempDir(), env: { ATLASSIAN_OAUTH_CLIENT_ID: "client-2" }, secretStore: stored() })).rejects.toBeInstanceOf(
      AtlassianConfigError
    );
  });

  it("ignores an unreadable sign-in and reports it as invalid", async () => {
    const credentials = await loadCredentials({ cwd: tempDir(), env: {}, secretStore: memoryStore({ [OAUTH_SESSION_KEY]: "{not json" }) });
    expect(credentials.authMethod).toBe("basic");
    expect(credentials.oauthSessionState).toBe("invalid");
  });

  it("reports the sign-in without its tokens", async () => {
    const credentials = await loadCredentials({ cwd: tempDir(), env: {}, secretStore: stored() });
    const redacted = redactedConfig(credentials);
    expect(redacted).toMatchObject({
      auth_method: "oauth",
      configured: true,
      oauth: { session: "set", site_url: "https://acme.atlassian.net", cloud_id: "cloud-1", access_token_expires_at: "2026-12-03T13:00:00.000Z" },
    });
    const text = JSON.stringify(redacted);
    expect(text).not.toContain("access-1");
    expect(text).not.toContain("refresh-1");
    expect(text).not.toContain("secret-1");
  });

  it("writes a refreshed sign-in back to the store it was read from", async () => {
    mockFetch([
      [TOKEN_URL, () => ({ body: { access_token: "access-2", refresh_token: "refresh-2", expires_in: 3600 } })],
      [`${GATEWAY}jira/cloud-1/rest/api/3/myself`, () => ({ body: { accountId: "acct-1" } })],
    ]);
    const store = memoryStore({ [OAUTH_SESSION_KEY]: JSON.stringify(session({ expiresAt: "2020-01-01T00:00:00.000Z" })), ATLASSIAN_OAUTH_CLIENT_SECRET: "s" });
    const config = await loadConfig({ cwd: tempDir(), env: {}, secretStore: store });
    await new AtlassianClient(config).whoami();
    expect(parseOAuthSession(store.values.get(OAUTH_SESSION_KEY))?.refreshToken).toBe("refresh-2");
  });
});
