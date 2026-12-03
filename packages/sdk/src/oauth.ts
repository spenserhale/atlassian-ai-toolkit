import { createHash, randomBytes, randomUUID } from "node:crypto";
import { z } from "zod";
import { AtlassianAuthError, AtlassianError } from "./errors.js";
import { OAUTH_SESSION_KEY, type SecretStore } from "./secrets.js";

/**
 * Atlassian Cloud OAuth 2.0 (3LO) with an app the user registers in the developer console. Atlassian
 * has no public-client flow: the code exchange and every refresh need the app's client secret, so the
 * secret lives in the user's keychain beside the session, never in this package.
 */

export const ATLASSIAN_AUTHORIZE_URL = "https://auth.atlassian.com/authorize";
export const ATLASSIAN_TOKEN_URL = "https://auth.atlassian.com/oauth/token";
export const ATLASSIAN_ACCESSIBLE_RESOURCES_URL = "https://api.atlassian.com/oauth/token/accessible-resources";
/** OAuth tokens are not accepted by the site itself; requests go through `/ex/{jira|confluence}/{cloudId}` here. */
export const ATLASSIAN_API_GATEWAY = "https://api.atlassian.com";

/** The redirect must match a callback URL registered on the app, so the port is fixed and documented rather than picked at random. */
export const DEFAULT_OAUTH_CALLBACK_PORT = 8723;

export function oauthCallbackUrl(port: number = DEFAULT_OAUTH_CALLBACK_PORT): string {
  return `http://localhost:${port}/callback`;
}

/**
 * The scopes every toolkit operation needs, grouped the way the developer console lists them. Classic
 * scopes cover Jira's platform API and Confluence's v1 API. Jira Software (sprints, backlog) and
 * Confluence's v2 page and space API accept only granular scopes.
 */
export const OAUTH_SCOPE_GROUPS = {
  "Jira API (classic)": ["read:jira-work", "write:jira-work", "read:jira-user"],
  "Jira API (granular)": [
    "read:sprint:jira-software",
    "write:sprint:jira-software",
    "delete:sprint:jira-software",
    "write:board-scope:jira-software",
    "read:issue-details:jira",
    "read:jql:jira",
  ],
  "Confluence API (classic)": ["search:confluence", "write:confluence-content", "write:confluence-file"],
  "Confluence API (granular)": ["read:page:confluence", "write:page:confluence", "delete:page:confluence", "read:space:confluence"],
} as const satisfies Record<string, readonly string[]>;

/** Every scope in OAUTH_SCOPE_GROUPS. `offline_access`, which yields a refresh token, is always added on top. */
export const DEFAULT_OAUTH_SCOPES: readonly string[] = Object.values(OAUTH_SCOPE_GROUPS).flat();

const OFFLINE_ACCESS = "offline_access";

/** Refresh this long before the access token expires, so a request never starts with a token about to lapse. */
const REFRESH_MARGIN_MS = 2 * 60_000;

/** What `auth login` keeps in the keychain, as JSON under OAUTH_SESSION_KEY. */
export const AtlassianOAuthSessionSchema = z.object({
  version: z.literal(1),
  /** New on every login, so a process can tell a re-login from another process's token refresh. */
  sessionId: z.string().min(1),
  clientId: z.string().min(1),
  cloudId: z.string().min(1),
  siteUrl: z.string().url(),
  siteName: z.string().optional(),
  accessToken: z.string().min(1),
  refreshToken: z.string().min(1),
  /** ISO time the access token stops working. */
  expiresAt: z.string().min(1),
  scopes: z.array(z.string()),
  createdAt: z.string().min(1),
});

export type AtlassianOAuthSession = z.infer<typeof AtlassianOAuthSessionSchema>;

/** The stored session, or undefined when the text is not one (unreadable entries are re-created by login). */
export function parseOAuthSession(raw: string | null | undefined): AtlassianOAuthSession | undefined {
  if (!raw) return undefined;
  try {
    const parsed = AtlassianOAuthSessionSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

export interface AtlassianOAuthTokens {
  accessToken: string;
  refreshToken: string;
  expiresAt: string;
  scopes: string[];
}

/** A site the signed-in user granted the app. `id` is the cloud id API requests are routed by. */
export interface AtlassianAccessibleResource {
  id: string;
  url: string;
  name: string;
  scopes: string[];
  avatarUrl?: string;
}

const AccessibleResourceListSchema = z.array(
  z
    .object({
      id: z.string(),
      url: z.string(),
      name: z.string(),
      scopes: z.array(z.string()).optional(),
      avatarUrl: z.string().optional(),
    })
    .passthrough()
);

const TokenResponseSchema = z
  .object({
    access_token: z.string().min(1),
    refresh_token: z.string().min(1).optional(),
    expires_in: z.number().positive(),
    scope: z.string().optional(),
  })
  .passthrough();

const TokenErrorSchema = z.object({ error: z.string(), error_description: z.string().optional() }).passthrough();

function base64url(bytes: Buffer): string {
  return bytes.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** An unguessable value tying the browser's redirect back to this login attempt. */
export function createOAuthState(): string {
  return base64url(randomBytes(24));
}

/**
 * A PKCE verifier and its S256 challenge. Atlassian still requires the client secret; PKCE is sent as
 * well, so an intercepted authorization code is useless without this process's verifier.
 */
export function createPkcePair(): { verifier: string; challenge: string } {
  const verifier = base64url(randomBytes(32));
  return { verifier, challenge: base64url(createHash("sha256").update(verifier).digest()) };
}

export interface AuthorizeUrlInput {
  clientId: string;
  redirectUri: string;
  scopes: readonly string[];
  state: string;
  codeChallenge?: string;
}

export function buildAuthorizeUrl(input: AuthorizeUrlInput): string {
  const url = new URL(ATLASSIAN_AUTHORIZE_URL);
  const scopes = [...new Set([...input.scopes, OFFLINE_ACCESS])];
  url.searchParams.set("audience", "api.atlassian.com");
  url.searchParams.set("client_id", input.clientId);
  url.searchParams.set("scope", scopes.join(" "));
  url.searchParams.set("redirect_uri", input.redirectUri);
  url.searchParams.set("state", input.state);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("prompt", "consent");
  if (input.codeChallenge !== undefined) {
    url.searchParams.set("code_challenge", input.codeChallenge);
    url.searchParams.set("code_challenge_method", "S256");
  }
  return url.toString();
}

function splitScopes(scope: string | undefined): string[] | undefined {
  if (scope === undefined) return undefined;
  return scope.split(/\s+/).filter((entry) => entry.length > 0);
}

type Grant = "authorization_code" | "refresh_token";

function tokenError(grant: Grant, status: number, raw: unknown): AtlassianError {
  const parsed = TokenErrorSchema.safeParse(raw);
  const error = parsed.success ? parsed.data.error : undefined;
  const description = parsed.success ? parsed.data.error_description : undefined;
  const said = [error, description].filter(Boolean).join(": ") || `HTTP ${status}`;
  if (error === "invalid_client" || error === "access_denied") {
    return new AtlassianAuthError(`Atlassian rejected the OAuth app's client ID or secret (${said})`, 401, "oauth_invalid_client");
  }
  if (grant === "refresh_token" && (error === "invalid_grant" || error === "unauthorized_client" || status === 403)) {
    return new AtlassianAuthError(
      `The saved Atlassian sign-in has expired or was revoked (${said}). It lapses after 90 days without use, on a password change, or when access is removed.`,
      401,
      "oauth_session_expired"
    );
  }
  if (grant === "authorization_code" && error === "invalid_grant") {
    return new AtlassianAuthError(`Atlassian rejected the authorization code (${said})`, 401, "oauth_code_rejected");
  }
  return new AtlassianError(`Atlassian's token endpoint refused the request (${said})`, "oauth_token_error", status, raw);
}

async function postToken(grant: Grant, body: Record<string, string>, now: Date): Promise<TokenResponse> {
  const res = await fetch(ATLASSIAN_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ grant_type: grant, ...body }),
  });
  const raw: unknown = await res.json().catch(() => null);
  if (!res.ok) throw tokenError(grant, res.status, raw);
  const parsed = TokenResponseSchema.safeParse(raw);
  if (!parsed.success) {
    throw new AtlassianError("Atlassian's token endpoint returned an unexpected response", "oauth_token_error", res.status);
  }
  return { ...parsed.data, receivedAt: now };
}

type TokenResponse = z.infer<typeof TokenResponseSchema> & { receivedAt: Date };

function toTokens(response: TokenResponse, fallback: { refreshToken?: string; scopes?: string[] } = {}): AtlassianOAuthTokens {
  const refreshToken = response.refresh_token ?? fallback.refreshToken;
  if (refreshToken === undefined) {
    throw new AtlassianAuthError(
      "Atlassian returned no refresh token, so the sign-in could not be kept",
      401,
      "oauth_no_refresh_token"
    );
  }
  return {
    accessToken: response.access_token,
    refreshToken,
    expiresAt: new Date(response.receivedAt.getTime() + response.expires_in * 1000).toISOString(),
    scopes: splitScopes(response.scope) ?? fallback.scopes ?? [],
  };
}

export interface ExchangeCodeInput {
  clientId: string;
  clientSecret: string;
  code: string;
  redirectUri: string;
  codeVerifier?: string;
  now?: Date;
}

/** Trades the code from the browser redirect for tokens. */
export async function exchangeAtlassianOAuthCode(input: ExchangeCodeInput): Promise<AtlassianOAuthTokens> {
  const response = await postToken(
    "authorization_code",
    {
      client_id: input.clientId,
      client_secret: input.clientSecret,
      code: input.code,
      redirect_uri: input.redirectUri,
      ...(input.codeVerifier !== undefined ? { code_verifier: input.codeVerifier } : {}),
    },
    input.now ?? new Date()
  );
  return toTokens(response);
}

export interface RefreshTokenInput {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  /** Kept when the response does not list scopes. */
  scopes?: string[];
  now?: Date;
}

/** Refresh tokens rotate: the one passed in stops working (after a short grace period) and the result carries its successor. */
export async function refreshAtlassianOAuthToken(input: RefreshTokenInput): Promise<AtlassianOAuthTokens> {
  const response = await postToken(
    "refresh_token",
    { client_id: input.clientId, client_secret: input.clientSecret, refresh_token: input.refreshToken },
    input.now ?? new Date()
  );
  return toTokens(response, { refreshToken: input.refreshToken, ...(input.scopes ? { scopes: input.scopes } : {}) });
}

/** The sites the token's user granted this app, one entry per cloud id. */
export async function listAtlassianAccessibleResources(accessToken: string): Promise<AtlassianAccessibleResource[]> {
  const res = await fetch(ATLASSIAN_ACCESSIBLE_RESOURCES_URL, {
    headers: { Accept: "application/json", Authorization: `Bearer ${accessToken}` },
  });
  if (res.status === 401 || res.status === 403) throw new AtlassianAuthError("Atlassian rejected the new access token", res.status);
  if (!res.ok) throw new AtlassianError(`Listing the granted sites failed with HTTP ${res.status}`, "oauth_resources_error", res.status);
  const parsed = AccessibleResourceListSchema.parse(await res.json());
  // One site can appear once per product with the same id; merge them.
  const byId = new Map<string, AtlassianAccessibleResource>();
  for (const entry of parsed) {
    const existing = byId.get(entry.id);
    const scopes = [...new Set([...(existing?.scopes ?? []), ...(entry.scopes ?? [])])];
    byId.set(entry.id, {
      id: entry.id,
      url: entry.url.replace(/\/+$/, ""),
      name: entry.name,
      scopes,
      ...(entry.avatarUrl !== undefined ? { avatarUrl: entry.avatarUrl } : {}),
    });
  }
  return [...byId.values()];
}

function hostOf(value: string): string | undefined {
  const text = value.trim().toLowerCase();
  try {
    return new URL(/^[a-z][a-z0-9+.-]*:\/\//.test(text) ? text : `https://${text}`).host;
  } catch {
    return undefined;
  }
}

/** Whether two site URLs name the same site. */
export function sameAtlassianSite(a: string, b: string): boolean {
  const left = hostOf(a);
  return left !== undefined && left === hostOf(b);
}

/** The granted site matching a URL, bare host, site name, or cloud id; undefined when none does. */
export function findAccessibleResource(
  resources: readonly AtlassianAccessibleResource[],
  wanted: string
): AtlassianAccessibleResource | undefined {
  const text = wanted.trim();
  if (text.length === 0) return undefined;
  return (
    resources.find((resource) => resource.id === text) ??
    resources.find((resource) => resource.name.toLowerCase() === text.toLowerCase()) ??
    resources.find((resource) => sameAtlassianSite(resource.url, text)) ??
    resources.find((resource) => hostOf(resource.url) === hostOf(`${text}.atlassian.net`))
  );
}

/** Scopes in `required` the grant does not carry. */
export function missingOAuthScopes(granted: readonly string[], required: readonly string[] = DEFAULT_OAUTH_SCOPES): string[] {
  const have = new Set(granted);
  return required.filter((scope) => scope !== OFFLINE_ACCESS && !have.has(scope));
}

export type AtlassianProduct = "Jira" | "Confluence";

/** The product a scope belongs to, read from its name (`read:jira-work`, `read:page:confluence`). */
export function oauthScopeProduct(scope: string): AtlassianProduct | undefined {
  if (scope.includes("confluence")) return "Confluence";
  if (scope.includes("jira")) return "Jira";
  return undefined;
}

/**
 * Products the sign-in asked for that the site granted no scope for. Atlassian lists each site's
 * scopes by the products it has, so a site without Confluence lists none of Confluence's, even though
 * the token itself carries them. An empty list says nothing, so it reports nothing.
 */
export function productsMissingFromSite(siteScopes: readonly string[], requested: readonly string[] = DEFAULT_OAUTH_SCOPES): AtlassianProduct[] {
  if (siteScopes.length === 0) return [];
  const granted = new Set(siteScopes);
  return (["Jira", "Confluence"] as const).filter((product) => {
    const wanted = requested.filter((scope) => oauthScopeProduct(scope) === product);
    return wanted.length > 0 && !wanted.some((scope) => granted.has(scope));
  });
}

export function buildOAuthSession(input: {
  tokens: AtlassianOAuthTokens;
  resource: AtlassianAccessibleResource;
  clientId: string;
  now?: Date;
}): AtlassianOAuthSession {
  return {
    version: 1,
    sessionId: randomUUID(),
    clientId: input.clientId,
    cloudId: input.resource.id,
    siteUrl: input.resource.url,
    siteName: input.resource.name,
    ...input.tokens,
    createdAt: (input.now ?? new Date()).toISOString(),
  };
}

/** Supplies the bearer token for each request. */
export interface AccessTokenProvider {
  /** A usable access token. `forceRefresh` asks for a new one after the API rejected the current one. */
  getAccessToken(options?: { forceRefresh?: boolean }): Promise<string>;
}

export interface OAuthSessionManagerOptions {
  session: AtlassianOAuthSession;
  clientSecret: string;
  /** Defaults to the session's client id. */
  clientId?: string;
  /**
   * Where the session is kept. Rotated tokens are written back, and the stored copy is read before each
   * refresh so processes sharing one sign-in (the CLI and an MCP server) pick up each other's rotation.
   * Null keeps the session in memory only.
   */
  store?: SecretStore | null;
  now?: () => Date;
}

/** Hands out the session's access token and refreshes it when it is about to expire or was rejected. */
export class AtlassianOAuthSessionManager implements AccessTokenProvider {
  private current: AtlassianOAuthSession;
  private refreshing: Promise<AtlassianOAuthSession> | undefined;

  constructor(private readonly options: OAuthSessionManagerOptions) {
    this.current = options.session;
  }

  get session(): AtlassianOAuthSession {
    return this.current;
  }

  async getAccessToken(options: { forceRefresh?: boolean } = {}): Promise<string> {
    if (!options.forceRefresh && !this.expiring(this.current)) return this.current.accessToken;
    const rejected = options.forceRefresh ? this.current.accessToken : undefined;
    // Requests running in parallel share one refresh, so the rotated token is not spent twice.
    this.refreshing ??= this.refresh(rejected).finally(() => {
      this.refreshing = undefined;
    });
    return (await this.refreshing).accessToken;
  }

  private now(): Date {
    return this.options.now?.() ?? new Date();
  }

  private expiring(session: AtlassianOAuthSession): boolean {
    const expiresAt = Date.parse(session.expiresAt);
    return Number.isNaN(expiresAt) || expiresAt - this.now().getTime() <= REFRESH_MARGIN_MS;
  }

  /** The stored session; null when it was removed (signed out); undefined when the store cannot be read. */
  private async readStored(store: SecretStore): Promise<AtlassianOAuthSession | null | undefined> {
    try {
      const raw = await store.get(OAUTH_SESSION_KEY);
      return raw ? parseOAuthSession(raw) : null;
    } catch {
      return undefined;
    }
  }

  private async refresh(rejected: string | undefined): Promise<AtlassianOAuthSession> {
    const store = this.options.store ?? null;
    if (store !== null) {
      const stored = await this.readStored(store);
      if (stored === null) {
        throw new AtlassianAuthError("Signed out of Atlassian: the saved sign-in was removed", 401, "oauth_signed_out");
      }
      if (stored !== undefined && (stored.sessionId !== this.current.sessionId || stored.refreshToken !== this.current.refreshToken)) {
        if (stored.cloudId !== this.current.cloudId) {
          throw new AtlassianAuthError(
            `The saved sign-in is now for ${stored.siteUrl}, not ${this.current.siteUrl}. Restart this process to use it.`,
            401,
            "oauth_session_changed"
          );
        }
        // Another process refreshed, or the user signed in again: its token is newer than ours.
        this.current = stored;
        if (!this.expiring(stored) && stored.accessToken !== rejected) return stored;
      }
    }

    const tokens = await refreshAtlassianOAuthToken({
      clientId: this.options.clientId ?? this.current.clientId,
      clientSecret: this.options.clientSecret,
      refreshToken: this.current.refreshToken,
      scopes: this.current.scopes,
      now: this.now(),
    });
    this.current = { ...this.current, ...tokens };
    if (store !== null) {
      try {
        await store.set(OAUTH_SESSION_KEY, JSON.stringify(this.current));
      } catch {
        // This process keeps working with the new token. Others still hold the old refresh token, which
        // Atlassian accepts for a short grace period; after that they need a fresh sign-in.
      }
    }
    return this.current;
  }
}
