---
title: "0003: OAuth sign-in with an app each user registers"
description: "auth login uses an OAuth 2.0 (3LO) app the user or team registers, with its secret and the sign-in in the OS keychain."
status: accepted
date: 2026-12-03
decision-makers: "Spenser Hale"
---

## Context

The toolkit authenticated only with an email and a long-lived API token. Users asked for a browser login, like `claude auth login` or `gh auth login`.

Atlassian Cloud's browser login is OAuth 2.0 authorization code ("3LO"). An app registered in the developer console gets a client ID and a client secret. The code exchange and every token refresh need the secret. Atlassian has no public-client flow, so PKCE cannot replace the secret (feature request ECO-283 is open), and it has no device flow. An app lists its callback URLs (up to 30), and the redirect must match one exactly, so a random port will not work. Access tokens last about an hour. Refresh tokens rotate on every use, with a 10-minute grace period for reuse, and lapse after 90 days without use. OAuth tokens are not accepted by the site itself: requests go to `api.atlassian.com/ex/{jira|confluence}/{cloudId}`. Jira Software endpoints and Confluence's v2 page API accept only granular scopes.

## Options considered

1. **Each user or team registers their own app.** The secret stays with whoever registered the app. No server to run. About five minutes of setup per user or team.
2. **One toolkit app, its secret compiled into the binary.** A real one-command login. But anyone can read the secret out of the binary, which breaks Atlassian's rule that the secret stays confidential. If Atlassian revokes the app, every login breaks at once, and a new secret needs a new release. On company sites it also shows up as a third-party app published by one person.
3. **One toolkit app plus a token broker** (a small server that holds the secret and does the exchange and refreshes). One-command login with the secret off users' machines, but someone has to run that service, and every user's tokens pass through it.

## Decision

We will support OAuth only with an app the user or their team registers (option 1), because it is the only option that keeps the secret confidential without running a service. A built-in default app can be added later without changing the login code.

- **Storage.** The app's client ID and secret are an `oauth` credential resource, readable from env, `.env`, or the keychain like the API token. The sign-in (site, cloud id, tokens, granted scopes, and a `sessionId`) is one keychain entry, `ATLASSIAN_OAUTH_SESSION`, written only by `auth login` and by token refresh. It is never read from env or `.env`.
- **Precedence.** An API token from an override, env, or `.env` outranks the sign-in, so `op run` and CI behave as before. Otherwise a sign-in in the keychain outranks a keychain API token, because running `auth login` means the user wants it. An explicit `ATLASSIAN_SITE_URL` for another site is a config error, not a silent switch.
- **Callback.** The default port is 8723, so the documented callback URL is `http://localhost:8723/callback`. `--port` changes it, for a port the user has also added to the app. The listener binds loopback only, checks `state`, and sends PKCE as well as the secret.
- **Refresh.** `AtlassianOAuthSessionManager` refreshes two minutes before expiry, or once after a 401 that is not a scope mismatch. Before refreshing it re-reads the stored session: it adopts a token another process already rotated, stops if the sign-in was removed, and refuses a sign-in for another site. It writes the rotated session back.
- **MCP.** The server still has no tool that writes secrets. Its token refresh writes the session back, because rotation would otherwise strand the CLI on a dead refresh token.
- **Logout** removes only the sign-in and takes no `--yes`: `auth login` undoes it. Atlassian documents no revocation endpoint for 3LO, so the output points to Connected apps.

## Consequences

- Each user, or one person per team, registers an app and ticks 16 scopes. The README walks through it.
- Each new endpoint may need a new scope, added to `OAUTH_SCOPE_GROUPS` and the README. Users then tick it in the console and sign in again; until then the call fails with `oauth_scope_missing`.
- The keychain now holds a value the toolkit rewrites about once an hour while in use. On macOS, a new binary may show one access prompt for it, as for the other entries.
- `AtlassianClient` builds every API URL from a relative `/rest/...` or `/wiki/...` path, so the gateway routing stays in one place.

## Revisit when

- Atlassian supports public clients (PKCE without a secret) or a device flow: then the toolkit can ship one app.
- Teams ask for one-command login badly enough to run a token broker.
- Users need more than one site at a time (profiles).

## Links

- Spec: [OAuth sign-in](../add/specs/2026-12-03-oauth-sign-in-design.md)
- Guides: [Configuration](../guides/configuration.md), [Security](../guides/security.md)
- Atlassian: [OAuth 2.0 (3LO) apps](https://developer.atlassian.com/cloud/jira/platform/oauth-2-3lo-apps/)
