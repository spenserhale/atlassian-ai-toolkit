import { buildCommand } from "@stricli/core";
import {
  AtlassianConfigError,
  bunSecretStore,
  DEFAULT_OAUTH_CALLBACK_PORT,
  DEFAULT_OAUTH_SCOPES,
  KEYCHAIN_SWITCH,
  listAtlassianAccessibleResources,
  loadCredentials,
  oauthCallbackUrl,
  SECRET_CREDENTIAL_KEYS,
  type AtlassianAccessibleResource,
} from "@atlassian-ai-toolkit/sdk";
import { runCommand, UsageError } from "../../errors.js";
import { setCredentials } from "../../lib/auth.js";
import {
  authorizeInBrowser,
  chooseSite,
  openBrowser,
  saveOAuthLogin,
  severalSitesError,
} from "../../lib/oauth-login.js";
import { promptLine, stdinIsInteractive } from "../../lib/prompt.js";
import { jsonFlag } from "./shared.js";

interface AuthLoginFlags {
  readonly site?: string;
  readonly port: number;
  readonly scopes?: string;
  readonly timeout: number;
  readonly "no-browser": boolean;
  readonly json: boolean;
}

const APP_KEYS = ["ATLASSIAN_OAUTH_CLIENT_ID", "ATLASSIAN_OAUTH_CLIENT_SECRET"] as const;

function parsePort(raw: string): number {
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new UsageError(`--port must be a port number from 1 to 65535: ${raw}`);
  return port;
}

function parseSeconds(raw: string): number {
  const seconds = Number(raw);
  if (!Number.isFinite(seconds) || seconds <= 0) throw new UsageError(`--timeout must be a positive number of seconds: ${raw}`);
  return seconds;
}

function parseScopes(raw: string | undefined): readonly string[] {
  if (raw === undefined) return DEFAULT_OAUTH_SCOPES;
  const scopes = raw.split(/[\s,]+/).filter((scope) => scope.length > 0);
  if (scopes.length === 0) throw new UsageError("--scopes must name at least one scope");
  return scopes;
}

async function promptForSite(resources: readonly AtlassianAccessibleResource[]): Promise<AtlassianAccessibleResource> {
  process.stderr.write("You granted the app these sites:\n");
  resources.forEach((resource, index) => process.stderr.write(`  ${index + 1}. ${resource.name}  ${resource.url}\n`));
  const answer = (await promptLine(`Site to use [1-${resources.length}]: `, { echo: true })).trim();
  const chosen = resources[Number(answer) - 1];
  if (!/^\d+$/.test(answer) || chosen === undefined) {
    throw new UsageError(`Not a site number: ${answer}`, "Run `atlassian auth login --site <url>` to name the site instead.");
  }
  return chosen;
}

export const authLoginCommand = buildCommand({
  docs: {
    brief: "Sign in with your own Atlassian OAuth app in the browser",
    fullDescription:
      "Opens Atlassian's consent screen, takes the redirect back on http://localhost:<port>/callback, and " +
      "keeps the sign-in in the OS keychain, where it refreshes itself (it lapses after 90 days unused). " +
      "Needs an OAuth 2.0 app you register at https://developer.atlassian.com/console/myapps, with that " +
      "callback URL and the scopes the README lists. The first run prompts for the app's client ID and " +
      "secret (the secret is hidden) and stores them; scripts store them beforehand with `auth set oauth`. " +
      "An API token set through env or ./.env still wins over the sign-in. `auth logout` removes it.",
  },
  parameters: {
    flags: {
      site: {
        kind: "parsed",
        parse: String,
        brief: "Site to use when you granted several (URL, name, or cloud id)",
        optional: true,
      },
      port: {
        kind: "parsed",
        parse: parsePort,
        brief: `Callback port; must match the app's callback URL (default ${DEFAULT_OAUTH_CALLBACK_PORT})`,
        default: String(DEFAULT_OAUTH_CALLBACK_PORT),
      },
      scopes: {
        kind: "parsed",
        parse: String,
        brief: "Scopes to request, space or comma separated (default: every scope the toolkit uses)",
        optional: true,
      },
      timeout: { kind: "parsed", parse: parseSeconds, brief: "Seconds to wait for the browser", default: "300" },
      // Its own flag rather than a negated `browser`: Stricli misreads `--no-<kebab>` negations.
      "no-browser": { kind: "boolean", brief: "Print the sign-in URL instead of opening a browser", default: false },
      ...jsonFlag,
    },
  },
  async func(this: void, flags: AuthLoginFlags) {
    await runCommand(flags.json, async () => {
      const store = bunSecretStore();
      const credentials = await loadCredentials({ secretStore: store });
      if (credentials.keychain.status !== "ok") {
        throw new AtlassianConfigError(
          credentials.keychain.status === "disabled"
            ? `The OS keychain is turned off (${KEYCHAIN_SWITCH}), and a sign-in is only kept there`
            : "The OS keychain is unavailable, and a sign-in is only kept there",
          credentials.keychain.status === "disabled"
            ? `Unset ${KEYCHAIN_SWITCH}, or use an API token through env or .env instead.`
            : "Unlock the keychain (or start a Secret Service daemon on Linux) and run it again, or use an API token through env or op run.",
          credentials.keychain.error
        );
      }
      const scopes = parseScopes(flags.scopes);

      const missingApp = APP_KEYS.filter((key) => credentials.values[key] === undefined);
      const app: Record<string, string> = {};
      if (missingApp.length > 0) {
        if (!stdinIsInteractive()) {
          throw new UsageError(
            `No OAuth app is set up: ${missingApp.join(" and ")} ${missingApp.length === 1 ? "is" : "are"} missing`,
            "Run `atlassian auth set oauth` on a terminal, or pipe each value: ... | atlassian auth set oauth --key ATLASSIAN_OAUTH_CLIENT_SECRET --stdin. The README's OAuth section shows how to register the app."
          );
        }
        process.stderr.write(
          "Sign-in uses your own OAuth app. Register one at https://developer.atlassian.com/console/myapps\n" +
            `with callback URL ${oauthCallbackUrl(flags.port)}, then paste its client ID and secret.\n`
        );
        await setCredentials({
          resource: "oauth",
          keys: missingApp,
          readValue: async (key) => {
            const value = await promptLine(`${key}: `, { echo: !SECRET_CREDENTIAL_KEYS.includes(key) });
            app[key] = value.trim();
            return value;
          },
          store,
          credentials,
          dryRun: false,
        });
      }
      const clientId = credentials.values.ATLASSIAN_OAUTH_CLIENT_ID ?? app.ATLASSIAN_OAUTH_CLIENT_ID ?? "";
      const clientSecret = credentials.values.ATLASSIAN_OAUTH_CLIENT_SECRET ?? app.ATLASSIAN_OAUTH_CLIENT_SECRET ?? "";

      const tokens = await authorizeInBrowser({
        clientId,
        clientSecret,
        port: flags.port,
        scopes,
        timeoutMs: flags.timeout * 1000,
        present: (url) => {
          if (!flags["no-browser"]) {
            process.stderr.write(`Opening your browser to sign in. If it does not open, visit:\n\n  ${url}\n\n`);
            openBrowser(url);
          } else {
            process.stderr.write(
              `Open this URL in a browser on this machine (over SSH, forward the port first: ssh -L ${flags.port}:localhost:${flags.port} <host>):\n\n  ${url}\n\n`
            );
          }
          process.stderr.write("Waiting for the browser. Press Ctrl-C to cancel.\n");
        },
      });

      const resources = await listAtlassianAccessibleResources(tokens.accessToken);
      let resource = chooseSite(resources, flags.site, credentials.values.ATLASSIAN_SITE_URL);
      if (resource === "ask") {
        if (!stdinIsInteractive()) throw severalSitesError(resources);
        resource = await promptForSite(resources);
      }

      const result = await saveOAuthLogin({
        tokens,
        resource,
        clientId,
        clientSecret,
        requestedScopes: scopes,
        store,
        credentials,
      });
      if (flags.json) {
        console.log(JSON.stringify(result, null, 2));
        return;
      }
      const who = result.display_name
        ? ` as ${result.display_name}${result.account_id ? ` (${result.account_id})` : ""}`
        : "";
      const lines = [
        `Signed in to ${result.site_url}${result.site_name ? ` (${result.site_name})` : ""}${who}.`,
        `The sign-in is in ${result.store} and refreshes itself; it lapses after 90 days without use.`,
        ...result.warnings.map((warning) => `warning: ${warning}`),
      ];
      console.log(lines.join("\n"));
    });
  },
});
