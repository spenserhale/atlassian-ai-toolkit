# OAuth Sign-In Design

## Problem

The only way to authenticate was an email and a long-lived API token, copied from the account page into the keychain or a `.env`. Users asked for a browser login like `claude auth login`. Atlassian's OAuth 2.0 (3LO) needs a registered app whose client secret is used for every exchange and refresh, so the toolkit cannot ship one app ([decision 0003](../../decisions/0003-oauth-sign-in-with-your-own-app.md)).

## Proposal

SDK, in `packages/sdk`:

- `oauth.ts`:
  - Protocol helpers: `buildAuthorizeUrl`, `createPkcePair`, `createOAuthState`, `exchangeAtlassianOAuthCode`, `refreshAtlassianOAuthToken`, `listAtlassianAccessibleResources`, `findAccessibleResource`, `missingOAuthScopes`, `buildOAuthSession`, and `parseOAuthSession`.
  - The scope list, `OAUTH_SCOPE_GROUPS` and `DEFAULT_OAUTH_SCOPES`.
  - `AtlassianOAuthSessionManager`, an `AccessTokenProvider` that refreshes and writes rotated tokens back to a `SecretStore`.
- `AtlassianClient` takes `{ siteUrl, oauth: { cloudId, tokens } }` as an alternative to `email` + `apiToken`.
  - With OAuth, `/rest/...` goes to `https://api.atlassian.com/ex/jira/{cloudId}` and `/wiki/...` to `.../ex/confluence/{cloudId}`, with a bearer token.
  - A 401 refreshes once and retries, unless Atlassian says `scope does not match`, which becomes `oauth_scope_missing` with the path in `details`.
- `secrets.ts`: a second resource, `oauth` (`ATLASSIAN_OAUTH_CLIENT_ID`, `ATLASSIAN_OAUTH_CLIENT_SECRET`, the secret hidden at prompts), and `OAUTH_SESSION_KEY`.
- `config.ts`:
  - `CredentialResolution` gains `authMethod`, `oauthSession`, and `oauthSessionState`.
  - `resolveConfig` returns a `ResolvedConfig` union, `basic` or `oauth`. The OAuth variant's site URL is the sign-in's.
  - `oauthSessionError` refuses an explicit site URL for another site, and a client ID for another app.
  - `loadConfig` reads the session only when no explicit API token decides the method, and reads the app keys only once a session is found.
  - `redactedConfig` adds `auth_method` and `oauth`.
- `AtlassianAuthError` takes a code; OAuth failures use `oauth_*` codes.
- The error response schema accepts the gateway's numeric `code`.

CLI:

```text
atlassian auth login [--site <url|name|cloud-id>] [--port <n>] [--scopes <list>] [--timeout <seconds>] [--no-browser] [--json]
atlassian auth logout [--dry-run] [--json]
atlassian auth set oauth [--key ATLASSIAN_OAUTH_CLIENT_ID|ATLASSIAN_OAUTH_CLIENT_SECRET] [--stdin]
atlassian auth delete oauth --yes
```

`auth list` shows the session row, which reads `unused` while an explicit API token outranks it. `config show` prints `auth_method` and the `oauth.*` lines. The CLI error output reports `oauth_*` codes and hints keyed by code.

MCP: no new tools. `atlassian_config_status` reports the sign-in through `redactedConfig`, and the error hints cover `oauth_*` codes.

## Decisions

- **The app is the user's.** `auth login` asks for the client ID and secret on its first run (TTY only) and stores them. Scripts use `auth set oauth --stdin`.
- **A fixed, documented port.** The redirect must match one of the app's registered callback URLs exactly, so the port cannot be random. The default is 8723 because 8765 collides with common local tools; `--port` covers a conflict, with that port's URL added to the app as well.
- **PKCE plus the secret.** Atlassian advertises S256. Sending it costs nothing and binds the code to this process.
- **The site comes from the grant.** It is the one site granted, `--site`, the configured `ATLASSIAN_SITE_URL` if it is among the granted sites, or a numbered prompt. Without a terminal, several sites is a usage error that lists them.
- **Login checks the sign-in but saves it anyway.** It calls `/myself` through the new token. A failure becomes a warning, because the usual cause is a missing scope, which `missing_scopes` names, and the user still wants the sign-in kept.
- **Explicit API tokens win.** A token from an override, env, or `.env` decides Basic auth, and the OAuth entries are not read, so CI and `op run` behave as before.
- **Within the keychain, the sign-in wins.** Running `auth login` says which one the user wants. `auth logout` falls back to the stored token.
- **The session is shared across processes.** Before refreshing, the manager re-reads the stored session:
  - A different refresh token under the same `sessionId` means another process rotated it, so the manager uses the newer token.
  - A missing entry means the user signed out, so the manager stops rather than resurrecting the sign-in.
  - A different cloud id means the user signed in to another site, so the manager refuses rather than switching sites mid-run.
  - Write failures are swallowed, because the old refresh token still works for the grace period.
- **`--no-browser` is its own flag.** Stricli misparses negated kebab-case flags (`--no-browser` becomes `rowser`).
- **A site without a product is named, not reported as "not found".** The token carries every scope granted, but each site lists only the scopes for the products it has. `auth login` warns when the chosen site lists none for Jira or Confluence (`missing_products`). At call time, the gateway answers a route it cannot serve with its own 404 body, whose `path` starts with `/ex/`. The client turns that into `oauth_product_unavailable`, so it is not confused with a missing issue or page.
- **Logout does not revoke.** Atlassian documents no 3LO revocation endpoint. The output links to Connected apps.

## Verification

- SDK unit tests (`packages/sdk/tests/oauth.test.ts`) cover:
  - The URL and PKCE.
  - The token endpoint's body and its error codes.
  - Merging accessible resources and matching sites.
  - The manager's refresh, rotation write-back, a shared refresh, adopting another process's token, sign-out, and a site switch.
  - Gateway routing, the 401 retry, and scope errors.
  - Method precedence, a missing secret, a site or client mismatch, an invalid session, and redaction.
- CLI tests (`packages/cli/tests/oauth-login.test.ts`) cover:
  - The callback server on a real loopback port: `state`, a declined consent, the timeout, and a busy port.
  - The browser flow end to end against a mocked token endpoint.
  - Site choice, saving with warnings, logout, `auth list`, and error codes.
- An end-to-end test checks that `auth login` exits 3 when the keychain is off.
- A live sign-in against the personal test site with a real app confirms the scopes, the callback, PKCE acceptance, and the gateway calls.
