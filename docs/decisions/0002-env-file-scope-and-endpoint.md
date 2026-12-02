---
title: "0002: Read .env from the working folder only, and let it redirect only its own credentials"
description: "A .env site URL is honored only when the same file supplies the email and API token; parent folders are not read."
status: accepted
date: 2026-12-01
decision-makers: "Spenser Hale"
---

## Context

[Decision 0001](./0001-os-keychain-credential-store.md) made the resolver walk up from the working directory and read every `.env` on the way, nearest first, with precedence `overrides > process env > .env > keychain`. Each credential is picked on its own, so `ATLASSIAN_SITE_URL` could come from a `.env` while the email and API token came from the keychain or the environment. Running the toolkit inside a folder someone else controls, such as a cloned repository, then sent the stored token to whatever host that folder's `.env`, or a parent folder's, named. The standalone binary also let Bun load `.env` into the process environment, where runtime settings such as `HTTPS_PROXY` and `NODE_TLS_REJECT_UNAUTHORIZED` take effect.

## Options considered

1. **Allow-list Atlassian hosts.** Rejected: `ATLASSIAN_SITE_URL` differs per site and may be a custom domain.
2. **Stop reading `.env` entirely.** Rejected: a per-project `.env` is a supported setup.
3. **Keep the precedence, but let a `.env` choose the endpoint only for credentials it supplies.** Chosen.

## Decision

- The keychain is the preferred place for credentials, then a `.env` in the working folder, then exported variables. "Preferred" is about what the docs, `--help`, and the missing-credentials error recommend; which source wins is unchanged.
- Only `<cwd>/.env` is read, and only the toolkit's own keys from it. Nothing is copied into `process.env`.
- `ATLASSIAN_SITE_URL` from `.env` is used only when `ATLASSIAN_EMAIL` and `ATLASSIAN_API_TOKEN` both come from that same file. Otherwise `loadConfig()` throws `AtlassianConfigError` before any request; there is no silent fallback to another host, so a sandbox URL never turns into a production write. The message names the setting, the file, the host, and each credential's source, never its value.
- Under `bun run`, Bun copies the working folder's dotenv files into `process.env` first. A process value equal to one of those files' values counts as coming from that file. This is best effort for source runs.
- Standalone binaries are compiled with `--no-compile-autoload-dotenv` as well as `--no-compile-autoload-bunfig`, and CI checks the Linux binary with `scripts/check-binary-isolation.sh`.

## Consequences

- A `.env` in a parent folder no longer applies. This breaks setups that relied on it.
- Keychain credentials need their site URL from the keychain (which `auth set` and `auth migrate` already store), the environment, or an override.
- `HTTPS_PROXY` and similar settings must be exported for the standalone binary.
- Source runs, including the MCP server under `bun run`, still get Bun's own `.env` and `bunfig.toml` loading.

## Links

- Guides: [Configuration](../guides/configuration.md), [Security](../guides/security.md)
