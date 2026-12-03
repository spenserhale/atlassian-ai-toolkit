import { spawn } from "node:child_process";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import {
  AtlassianAuthError,
  AtlassianClient,
  AtlassianOAuthSessionManager,
  buildAuthorizeUrl,
  buildOAuthSession,
  createOAuthState,
  createPkcePair,
  exchangeAtlassianOAuthCode,
  findAccessibleResource,
  listAtlassianAccessibleResources,
  missingOAuthScopes,
  productsMissingFromSite,
  OAUTH_SESSION_KEY,
  oauthCallbackUrl,
  parseOAuthSession,
  sameAtlassianSite,
  type AtlassianAccessibleResource,
  type AtlassianOAuthTokens,
  type CredentialResolution,
  type SecretStore,
} from "@atlassian-ai-toolkit/sdk";
import { UsageError } from "../errors.js";

/** Where users revoke an app's access; Atlassian documents no revocation endpoint for 3LO apps. */
export const CONNECTED_APPS_URL = "https://id.atlassian.com/manage-profile/apps";

export interface CallbackServer {
  /** The port listened on. It equals the requested port unless 0 was requested (tests). */
  port: number;
  redirectUri: string;
  /** The authorization code from the first redirect that carries this login's state. */
  waitForCode(timeoutMs: number): Promise<string>;
  close(): Promise<void>;
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}

function page(res: ServerResponse, status: number, title: string, body: string): void {
  res.writeHead(status, { "Content-Type": "text/html; charset=utf-8", Connection: "close", "Cache-Control": "no-store" });
  res.end(
    `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(title)}</title></head>` +
      `<body style="font-family:system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem">` +
      `<h1 style="font-size:1.4rem">${escapeHtml(title)}</h1><p>${escapeHtml(body)}</p></body></html>`
  );
}

function listen(server: Server, port: number, host: string): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });
}

/**
 * Listens on the loopback interface for Atlassian's redirect back from the consent screen. Only a
 * request carrying this login's `state` is accepted, so a stale tab or another page cannot finish it.
 */
export async function startCallbackServer(input: { port: number; state: string; path?: string }): Promise<CallbackServer> {
  const path = input.path ?? "/callback";
  let settled = false;
  let settle!: { resolve: (code: string) => void; reject: (error: Error) => void };
  const result = new Promise<string>((resolve, reject) => {
    settle = { resolve, reject };
  });
  // A declined consent can arrive before waitForCode is called; it still sees the rejection.
  result.catch(() => undefined);

  const handler = (req: IncomingMessage, res: ServerResponse): void => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname !== path) {
      res.writeHead(404, { "Content-Type": "text/plain", Connection: "close" }).end("Not found");
      return;
    }
    if (settled) {
      page(res, 200, "Sign-in finished", "This sign-in has already finished. You can close this tab.");
      return;
    }
    if (url.searchParams.get("state") !== input.state) {
      page(res, 400, "Sign-in not recognized", "This page does not belong to the sign-in running in your terminal. Run atlassian auth login again.");
      return;
    }
    const error = url.searchParams.get("error");
    if (error !== null) {
      const description = url.searchParams.get("error_description");
      settled = true;
      page(res, 400, "Sign-in cancelled", description ?? error);
      settle.reject(
        new AtlassianAuthError(
          `Atlassian did not authorize the app (${error}${description ? `: ${description}` : ""})`,
          401,
          error === "access_denied" ? "oauth_access_denied" : "oauth_authorize_error"
        )
      );
      return;
    }
    const code = url.searchParams.get("code");
    if (!code) {
      page(res, 400, "Sign-in incomplete", "Atlassian sent no authorization code. Run atlassian auth login again.");
      return;
    }
    settled = true;
    page(res, 200, "Signed in", "Return to your terminal. You can close this tab.");
    settle.resolve(code);
  };

  const servers: Server[] = [];
  const primary = createServer(handler);
  try {
    await listen(primary, input.port, "127.0.0.1");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EADDRINUSE") {
      throw new UsageError(
        `Port ${input.port} is already in use, so the browser cannot come back to this sign-in`,
        `Stop what is using it, or pass --port <n> after adding the callback URL http://localhost:<n>/callback to the app in the developer console.`
      );
    }
    throw err;
  }
  servers.push(primary);
  const port = (primary.address() as AddressInfo).port;
  // Browsers may resolve localhost to ::1 first; listen there too when the machine has IPv6 loopback.
  const secondary = createServer(handler);
  try {
    await listen(secondary, port, "::1");
    servers.push(secondary);
  } catch {
    // No IPv6 loopback, or the port is taken there; 127.0.0.1 is enough.
  }

  return {
    port,
    redirectUri: oauthCallbackUrl(port),
    async waitForCode(timeoutMs: number): Promise<string> {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new UsageError(
                `Timed out after ${Math.round(timeoutMs / 1000)} seconds waiting for the browser sign-in`,
                "Run `atlassian auth login` again, or pass --timeout <seconds> for more time."
              )
            ),
          timeoutMs
        );
      });
      try {
        return await Promise.race([result, timeout]);
      } finally {
        clearTimeout(timer);
      }
    },
    async close(): Promise<void> {
      await Promise.all(
        servers.map(
          (server) =>
            new Promise<void>((resolve) => {
              server.close(() => resolve());
              server.closeAllConnections?.();
            })
        )
      );
    },
  };
}

/** Opens the URL in the default browser. Failure is not an error: the URL is printed as well. */
export function openBrowser(url: string): void {
  const [command, args] =
    process.platform === "darwin"
      ? ["open", [url]]
      : process.platform === "win32"
        ? ["rundll32", ["url.dll,FileProtocolHandler", url]]
        : ["xdg-open", [url]];
  try {
    const child = spawn(command, args as string[], { stdio: "ignore", detached: true });
    child.on("error", () => undefined);
    child.unref();
  } catch {
    // The printed URL is the fallback.
  }
}

export interface AuthorizeInput {
  clientId: string;
  clientSecret: string;
  port: number;
  scopes: readonly string[];
  timeoutMs: number;
  /** Shows or opens the consent URL once the callback server is listening. */
  present: (url: string) => void;
}

/** The browser half of the sign-in: consent, the redirect back, and the code exchange. */
export async function authorizeInBrowser(input: AuthorizeInput): Promise<AtlassianOAuthTokens> {
  const state = createOAuthState();
  const pkce = createPkcePair();
  const server = await startCallbackServer({ port: input.port, state });
  try {
    const url = buildAuthorizeUrl({
      clientId: input.clientId,
      redirectUri: server.redirectUri,
      scopes: input.scopes,
      state,
      codeChallenge: pkce.challenge,
    });
    input.present(url);
    const code = await server.waitForCode(input.timeoutMs);
    return await exchangeAtlassianOAuthCode({
      clientId: input.clientId,
      clientSecret: input.clientSecret,
      code,
      redirectUri: server.redirectUri,
      codeVerifier: pkce.verifier,
    });
  } finally {
    await server.close();
  }
}

function siteList(resources: readonly AtlassianAccessibleResource[]): string[] {
  return resources.map((resource) => resource.url);
}

/**
 * The granted site to use: the one --site names, the only one, or the one the configured site URL
 * names. `ask` when several were granted and nothing picks one.
 */
export function chooseSite(
  resources: readonly AtlassianAccessibleResource[],
  wanted: string | undefined,
  preferred: string | undefined
): AtlassianAccessibleResource | "ask" {
  if (resources.length === 0) {
    throw new AtlassianAuthError(
      "The sign-in did not grant the app any Atlassian site",
      401,
      "oauth_no_site"
    );
  }
  if (wanted !== undefined) {
    const match = findAccessibleResource(resources, wanted);
    if (match === undefined) {
      throw new UsageError(`--site ${wanted} is not one of the sites you granted the app`, "Pass one of the valid values, or sign in again and pick that site on the consent screen.", siteList(resources));
    }
    return match;
  }
  if (resources.length === 1) return resources[0] as AtlassianAccessibleResource;
  const preferredMatch = preferred === undefined ? undefined : resources.find((resource) => sameAtlassianSite(resource.url, preferred));
  return preferredMatch ?? "ask";
}

export function severalSitesError(resources: readonly AtlassianAccessibleResource[]): UsageError {
  return new UsageError(
    `You have granted the app ${resources.length} sites; name one with --site`,
    "Run `atlassian auth login --site <url>` with one of the valid values.",
    siteList(resources)
  );
}

export interface OAuthLoginResult {
  status: "signed_in";
  site_url: string;
  site_name?: string;
  cloud_id: string;
  account_id?: string;
  display_name?: string;
  access_token_expires_at: string;
  scopes: string[];
  missing_scopes: string[];
  /** Products requested that the chosen site granted nothing for, usually because it lacks them. */
  missing_products: string[];
  store: string;
  warnings: string[];
}

function isExplicitSource(source: string | undefined): boolean {
  return source === "override" || source === "env" || (source?.startsWith("envfile:") ?? false);
}

/**
 * Saves the sign-in for the chosen site after checking it works. A failed check is a warning, not an
 * error: the tokens are valid, and the usual cause is a scope the app lacks, which `missing_scopes` names.
 */
export async function saveOAuthLogin(input: {
  tokens: AtlassianOAuthTokens;
  resource: AtlassianAccessibleResource;
  clientId: string;
  clientSecret: string;
  requestedScopes: readonly string[];
  store: SecretStore;
  credentials: CredentialResolution;
}): Promise<OAuthLoginResult> {
  const session = buildOAuthSession({ tokens: input.tokens, resource: input.resource, clientId: input.clientId });
  const warnings: string[] = [];
  const missing = missingOAuthScopes(session.scopes, input.requestedScopes);
  if (missing.length > 0) {
    warnings.push(`Atlassian did not grant ${missing.join(", ")}; commands that need ${missing.length === 1 ? "it" : "them"} will fail. Add ${missing.length === 1 ? "it" : "them"} to the app in the developer console and sign in again.`);
  }
  const missingProducts = productsMissingFromSite(input.resource.scopes, input.requestedScopes);
  for (const product of missingProducts) {
    warnings.push(`${session.siteUrl} granted no ${product} access, so ${product.toLowerCase()} commands will fail; the site may not have ${product}.`);
  }

  let user: { accountId?: string; displayName?: string } = {};
  try {
    const client = new AtlassianClient({
      siteUrl: session.siteUrl,
      oauth: { cloudId: session.cloudId, tokens: new AtlassianOAuthSessionManager({ session, clientSecret: input.clientSecret, store: null }) },
    });
    const me = await client.whoami();
    user = { accountId: me.accountId, ...(me.displayName !== undefined ? { displayName: me.displayName } : {}) };
  } catch (err) {
    warnings.push(`Signed in, but looking up your Jira user failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  await input.store.set(OAUTH_SESSION_KEY, JSON.stringify(session));

  const tokenSource = input.credentials.sources.ATLASSIAN_API_TOKEN;
  if (isExplicitSource(tokenSource)) {
    warnings.push(`ATLASSIAN_API_TOKEN from ${tokenSource === "env" ? "the environment" : tokenSource} still takes precedence; unset it to use this sign-in.`);
  }
  const site = input.credentials.values.ATLASSIAN_SITE_URL;
  const siteSource = input.credentials.sources.ATLASSIAN_SITE_URL;
  if (site !== undefined && isExplicitSource(siteSource) && !sameAtlassianSite(site, session.siteUrl)) {
    warnings.push(`ATLASSIAN_SITE_URL from ${siteSource === "env" ? "the environment" : siteSource} names another site; commands fail until you unset it or it names ${session.siteUrl}.`);
  }

  return {
    status: "signed_in",
    site_url: session.siteUrl,
    ...(session.siteName !== undefined ? { site_name: session.siteName } : {}),
    cloud_id: session.cloudId,
    ...(user.accountId !== undefined ? { account_id: user.accountId } : {}),
    ...(user.displayName !== undefined ? { display_name: user.displayName } : {}),
    access_token_expires_at: session.expiresAt,
    scopes: session.scopes,
    missing_scopes: missing,
    missing_products: missingProducts,
    store: input.store.description,
    warnings,
  };
}

export interface OAuthLogoutResult {
  status: "signed_out" | "would_sign_out" | "not_signed_in";
  site_url?: string;
  store: string;
}

/** Removes the sign-in from the keychain. The app's client ID and secret stay for the next login. */
export async function signOut(store: SecretStore, dryRun: boolean): Promise<OAuthLogoutResult> {
  const raw = await store.get(OAUTH_SESSION_KEY);
  if (!raw) return { status: "not_signed_in", store: store.description };
  const siteUrl = parseOAuthSession(raw)?.siteUrl;
  const site = siteUrl === undefined ? {} : { site_url: siteUrl };
  if (dryRun) return { status: "would_sign_out", ...site, store: store.description };
  await store.delete(OAUTH_SESSION_KEY);
  return { status: "signed_out", ...site, store: store.description };
}
