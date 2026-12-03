---
title: Configuration
description: Read this when setting up Atlassian credentials or an OAuth sign-in for the CLI or an MCP host, storing them in the OS keychain, or when the CLI works but the MCP server cannot see the same credentials.
---

## Purpose

Read this guide when configuring a machine for `atlassian-ai-toolkit`, comparing CLI and MCP setup, or debugging a credential that works in one surface but not the other.

## Settings

| Variable | Required | Where it can live | Notes |
|---|---|---|---|
| `ATLASSIAN_SITE_URL` | API token | env, `.env`, OS keychain | `https://your-site.atlassian.net` |
| `ATLASSIAN_EMAIL` | API token | env, `.env`, OS keychain | Account email the API token belongs to |
| `ATLASSIAN_API_TOKEN` | API token | env, `.env`, OS keychain | Create one at <https://id.atlassian.com/manage-profile/security/api-tokens> |
| `ATLASSIAN_OAUTH_CLIENT_ID` | OAuth | env, `.env`, OS keychain | Your OAuth app's client ID; falls back to the one the sign-in was made with |
| `ATLASSIAN_OAUTH_CLIENT_SECRET` | OAuth | env, `.env`, OS keychain | Your OAuth app's secret; every token refresh needs it |
| `ATLASSIAN_OAUTH_SESSION` | OAuth | OS keychain only | The sign-in itself (site, cloud id, tokens), written by `auth login` and token refresh |
| `ATLASSIAN_STORY_POINTS_FIELD` | No | env, `.env` | Defaults to `customfield_10105` |
| `ATLASSIAN_JIRA_PROJECT` | No | env, `.env` | Default project for `jira create` |
| `ATLASSIAN_JIRA_BOARD_ID` | No | env, `.env` | Default board for board-scoped sprint commands |
| `ATLASSIAN_KEYCHAIN` | No | env, `.env` | Set to `0`, `false`, `no`, or `off` to skip the keychain lookup |

An API token needs the first three. An OAuth sign-in (`atlassian auth login`, set up as the README's [Sign In With OAuth](../../README.md#sign-in-with-oauth) describes) needs the client secret and the session. Prefer the OS keychain (`atlassian auth set atlassian`, or `auth login`). Failing that, use a `.env` file in the folder you run the toolkit from, or export the variables.

## The shared resolver

The CLI, the MCP server, and SDK callers that use `loadConfig()` share one resolver in `packages/sdk/src/config.ts`. Precedence for each credential:

```
explicit SDK overrides
  > process environment
  > .env in the current working directory (parent folders are not read)
  > OS keychain (service "atlassian-ai-toolkit")
```

The order decides which value wins when a key is set in several places. It is not a recommendation: the keychain is the preferred place, and a `.env` or an exported value only overrides it.

Then the auth method is chosen:

- An API token from an override, the environment, or `./.env` means Basic auth. The OAuth entries are not read.
- Otherwise, an OAuth sign-in in the keychain means OAuth. Requests go to `https://api.atlassian.com/ex/{jira|confluence}/{cloudId}` with a bearer token, and the site URL comes from the sign-in. An `ATLASSIAN_SITE_URL` from an override, the environment, or `./.env` that names another site is a config error; the keychain's own `ATLASSIAN_SITE_URL` belongs to the stored API token and is ignored.
- Otherwise, Basic auth with whatever the chain found.

`config show` reports the result as `auth_method`, and `oauth` holds the sign-in's site, token expiry, and any `missing_scopes`. See [decision 0003](../decisions/0003-oauth-sign-in-with-your-own-app.md).

The keychain is only asked for credentials that the environment and `.env` files did not supply, so an explicit value never triggers a keychain prompt. The OAuth app's client ID and secret are read only once a sign-in is found. If the keychain is unavailable (no Secret Service on Linux, a locked keychain, a non-Bun runtime), the lookup is skipped and the rest of the chain works as before. See [decision 0001](../decisions/0001-os-keychain-credential-store.md).

### `.env` files

- Only `.env` in the current working directory is read. A `.env` in a parent folder is ignored: run from the folder that holds it, export the variables, or move the credentials to the keychain.
- Only the `ATLASSIAN_*` keys in the table above are taken from it. Nothing in it is copied into the process environment.
- **A site URL in `.env` only applies to credentials from the same file.** `ATLASSIAN_SITE_URL` decides where the email and API token are sent, so a `.env` may set it only when that same file also supplies `ATLASSIAN_EMAIL` and `ATLASSIAN_API_TOKEN`. If either comes from the keychain, the environment, or an explicit SDK argument, the command stops with a config error (exit code 3) before any request, and names the file, the host, and where each credential came from. Under `bun run`, the host is left out when Bun rewrote the value while loading the file, because `$VAR` there can copy another secret into it. Export `ATLASSIAN_SITE_URL`, pass it explicitly, or put both credentials in the same `.env`. Keychain credentials take their site URL from the keychain, where `auth set` stores it. This keeps a `.env` in a folder you do not control from sending your stored token to another server.

**Standalone binary.** The binary is built with Bun's own `.env` loading off, so it reads only the toolkit's keys from `./.env`. Settings the runtime reads from the environment, such as `HTTPS_PROXY`, `HTTP_PROXY`, `NO_PROXY`, and `NODE_TLS_REJECT_UNAUTHORIZED`, must be exported; a `.env` file does not set them.

**Running from source.** Under `bun run`, Bun copies the working folder's `.env`, `.env.local`, and `.env.<NODE_ENV>` variants into the process environment before the toolkit starts, including settings such as `HTTPS_PROXY`. A value Bun loaded and an exported one then look the same, so the toolkit leans toward the file:

- If one of those files sets `ATLASSIAN_SITE_URL` at all, the site URL counts as that file's (`envfile:<path>`), even if you also exported one. Bun reads quotes, `$VAR` references, and comments its own way, so the toolkit does not try to match the value.
- An email or API token counts as a file's only when the value matches the file's.

To use an exported site URL while that folder's `.env` sets another, start Bun with `--no-env-file` (the toolkit still reads `./.env` itself) or use the standalone binary. Outside `bun run` (the standalone binary, Node), an exported value always counts as exported. See [decision 0002](../decisions/0002-env-file-scope-and-endpoint.md).

Check the result at any time. Values are always redacted:

```bash
atlassian config show          # credential state, sources, keychain status
atlassian config show --json   # the same, for agents
```

## Setup options at a glance

| Option | CLI | MCP | Plaintext at rest? | When to use |
|---|---|---|---|---|
| **OS keychain (`atlassian auth set`)** | Yes | Yes, with no `env` block | No; encrypted by the OS | Default persistent setup on a desktop machine |
| **OAuth sign-in (`atlassian auth login`)** | Yes | Yes, with no `env` block | No; encrypted by the OS | No long-lived API token; needs your own OAuth app and a browser once every 90 days of disuse |
| Terminal exports (`export ATLASSIAN_...=`) | Yes | Only if the host inherited that shell | No file | Quick session |
| `op run --env-file=<op-reference-template>` | Yes | Yes, as a wrapper command | No rendered file | Credentials already in 1Password; headless machines |
| MCP host `env` block | No | Yes | Yes, in the host config | Hosts where the keychain is unavailable |
| Project `.env` | Yes, from the working folder only | Only if the server's working folder holds it | Yes | Per-project override |

Every option uses the same names (keychain entries are named by their env var), so a value moved from one option to another keeps working.

## OS keychain setup

`atlassian auth` stores credentials with `Bun.secrets`: macOS Keychain Services, Linux libsecret (GNOME Keyring, KWallet), or Windows Credential Manager. Each entry uses service `atlassian-ai-toolkit` and the env var name as the account, for example `atlassian-ai-toolkit` / `ATLASSIAN_API_TOKEN`. On macOS you can see and delete them in Keychain Access.app, or check from a shell:

```bash
security find-generic-password -s atlassian-ai-toolkit -a ATLASSIAN_API_TOKEN
```

The site URL and email are not secret, but they are stored next to the token so neither the CLI nor the MCP server needs any environment at all.

### Interactive prompt

On a terminal, `auth set` prompts for each credential. The API token is hidden as you type or paste; the site URL and email echo:

```bash
atlassian auth set atlassian
# ATLASSIAN_SITE_URL: https://your-site.atlassian.net
# ATLASSIAN_EMAIL: you@example.com
# ATLASSIAN_API_TOKEN:            (nothing is shown)
# stored ATLASSIAN_SITE_URL in os-keychain:atlassian-ai-toolkit
# ...

atlassian auth set atlassian --key ATLASSIAN_API_TOKEN   # rotate just the token
```

### Non-interactive: `--stdin`

Scripts and agents pipe one value per call with `--stdin` and name it with `--key`:

```bash
pbpaste | atlassian auth set atlassian --key ATLASSIAN_API_TOKEN --stdin     # macOS clipboard
op read 'op://Private/Atlassian/credential' | atlassian auth set atlassian --key ATLASSIAN_API_TOKEN --stdin
printf '%s\n' https://your-site.atlassian.net | atlassian auth set atlassian --key ATLASSIAN_SITE_URL --stdin
printf '%s\n' you@example.com | atlassian auth set atlassian --key ATLASSIAN_EMAIL --stdin
```

Without a terminal and without `--stdin`, `auth set` exits 2 instead of hanging; stdin is never read implicitly. A value is never accepted as an argument or flag value, because arguments land in shell history and `ps` output. Add `--dry-run` to validate without writing.

### Commands

| Command | What it does |
|---|---|
| `atlassian auth login [--site URL] [--port N] [--scopes LIST] [--timeout SECONDS] [--no-browser] [--json]` | Sign in with your OAuth app in the browser and store the sign-in. Prompts for the app's client ID and secret on the first run. |
| `atlassian auth logout [--dry-run] [--json]` | Remove the sign-in. Keeps the app's client ID and secret. No `--yes`: signing in again undoes it. |
| `atlassian auth set <resource> [--key NAME] [--stdin] [--dry-run] [--json]` | Store credentials. Validates the site URL and email. Output flags a value that an env var or `.env` still overrides (`shadowed_by`). |
| `atlassian auth list [--json \| --csv]` | Every credential with keychain `set`/`missing`/`unknown` and its active source, plus the OAuth sign-in (`unused` while an explicit API token outranks it). Never prints values. |
| `atlassian auth delete <resource> [--key NAME] --yes [--dry-run] [--json]` | Remove keychain entries; reports `deleted` or `not_found`. Refuses without `--yes`. |
| `atlassian auth migrate [--dry-run] [--overwrite] [--json]` | Copy credentials whose active source is a `.env` file into the keychain. Skips keys already stored unless `--overwrite`. Leaves process-environment values (op run, CI) alone. Does not edit files; lists them under `clean_up`. |
| `atlassian config show [--json]` | Redacted credential state, sources, `.env` files found, and `keychain.status`. |

Resources are `atlassian` (`ATLASSIAN_SITE_URL`, `ATLASSIAN_EMAIL`, `ATLASSIAN_API_TOKEN`) and `oauth` (`ATLASSIAN_OAUTH_CLIENT_ID`, `ATLASSIAN_OAUTH_CLIENT_SECRET`). The sign-in itself is managed only by `auth login` and `auth logout`.

Exit codes: `0` success, `1` runtime or upstream failure, `2` usage error (bad resource or key, missing `--yes`, no terminal), `3` configuration error (keychain unreachable).

### Moving off a plaintext `.env`

```bash
atlassian auth migrate --dry-run   # see what would move
atlassian auth migrate             # store them
# delete the listed keys from each clean_up file: a .env value keeps overriding the keychain until you do
atlassian auth list                # active source should now read "keychain"
```

### Keychain caveats

- **Access prompts (macOS).** The binary that created an entry reads it silently. A different binary may trigger a "wants to use your confidential information" dialog the first time, for example after a Bun upgrade, after `atlassian upgrade` replaces the standalone binary, or when a GUI MCP host launches the server. Choose **Always Allow**.
- **Linux** needs a running Secret Service daemon. Headless servers and CI usually have none; there, `config show` reports `keychain.status: unavailable`, and you should use env vars or `op run`.
- **Runtime.** The lookup needs Bun. The CLI, the standalone binaries, and the MCP server all run on Bun; SDK consumers on Node skip the keychain silently.
- **Threat model.** The keychain keeps credentials out of files that get committed, synced, backed up, or read by other tools. It does not protect against code already running as your user once access has been granted.

## MCP setup

The MCP server loads configuration on every tool call, so a token rotated with `atlassian auth set` applies without restarting the host. With credentials in the keychain, the host config needs no `env` block. This is the recommended setup:

```json
{
  "mcpServers": {
    "atlassian-ai-toolkit": {
      "command": "bun",
      "args": ["run", "/abs/path/atlassian-ai-toolkit/packages/mcp/src/index.ts"]
    }
  }
}
```

Call the `atlassian_config_status` tool to see whether the server found credentials and where they came from. It never returns values. The server reads `.env` only from its own working folder, and a site URL there follows the [`.env` rule](#env-files); when it refuses one, `atlassian_config_status` reports `configured: false` with the reason in `error`. The MCP server has no tool that writes or deletes keychain entries; use the CLI for that. With an OAuth sign-in, the server refreshes the access token itself and writes the rotated tokens back, so the CLI and the server keep sharing one sign-in. When the sign-in lapses, tools fail with `oauth_session_expired`; run `atlassian auth login` in a terminal and the next tool call picks it up.

If the keychain is unavailable on that machine, fall back to an `env` block or an `op run` wrapper:

```json
{
  "mcpServers": {
    "atlassian-ai-toolkit": {
      "command": "op",
      "args": ["run", "--env-file=/Users/you/.config/atlassian-ai-toolkit/op.env.tpl", "--", "bun", "run", "/abs/path/atlassian-ai-toolkit/packages/mcp/src/index.ts"]
    }
  }
}
```
