import {
  AtlassianAuthError,
  AtlassianConfigError,
  AtlassianError,
  AtlassianFieldError,
  AtlassianMissingCredentialsError,
  AtlassianNotFoundError,
  AtlassianRateLimitError,
} from "@atlassian-ai-toolkit/sdk";

/** The snake_case code callers branch on, rather than the error message text. */
export function errorCode(err: unknown): string {
  if (err instanceof AtlassianFieldError) return err.code;
  if (err instanceof AtlassianAuthError) return err.code.startsWith("oauth_") ? err.code : "auth_error";
  if (err instanceof AtlassianConfigError) return "config_error";
  if (err instanceof AtlassianNotFoundError) return "not_found";
  if (err instanceof AtlassianRateLimitError) return "rate_limited";
  if (err instanceof AtlassianError) return "upstream_error";
  return "usage_error";
}

/**
 * What to run next, by SDK error code. The SDK is also used without this CLI, so its own messages name
 * no command.
 */
const CODE_HINTS: Record<string, (details: Record<string, unknown>) => string> = {
  resolution_required: () => "Pass --resolution with one of the allowed values.",
  field_not_on_screen: ({ issue, fields }) =>
    `Set with \`jira edit ${String(issue)} ${(fields as string[]).map((field) => `--field "${field}=<value>"`).join(" ")}\` instead.`,
  comment_not_on_screen: ({ issue }) => `Move ${String(issue)} without a comment, then run \`jira comment add ${String(issue)}\`.`,
  issue_links_not_settable: () => 'Link issues with `jira link add <key> <target-key> --type "relates to"`; `jira link types` lists the link types.',
  link_type_not_found: () => "Pass a name or phrase from details.linkTypes, or run `jira link types`.",
  user_ambiguous: () => "Pass the account id from details.candidates, or `me` for yourself (`atlassian whoami` prints your account id).",
  oauth_session_expired: () => "Run `atlassian auth login` to sign in again.",
  oauth_signed_out: () => "Run `atlassian auth login` to sign in again.",
  oauth_session_changed: () => "Start the command again; a long-running MCP server needs a restart.",
  oauth_invalid_client: () =>
    "Copy the client ID and secret from the app's Settings page in the developer console, store them with `atlassian auth set oauth`, then run `atlassian auth login`.",
  oauth_scope_missing: () =>
    "Add the scope to your OAuth app in the developer console (the README's OAuth section lists every scope), then run `atlassian auth login` so it is granted.",
  oauth_access_denied: () => "Run `atlassian auth login` again and choose Accept on the consent screen.",
  oauth_code_rejected: () => "Run `atlassian auth login` again; the code is single-use and expires within minutes.",
  oauth_authorize_error: () =>
    "Check that the app's callback URL is http://localhost:8723/callback (or matches --port) and that it has the README's scopes, then run `atlassian auth login` again.",
  oauth_no_site: () => "Run `atlassian auth login` again and pick a site on the consent screen.",
  oauth_product_unavailable: () =>
    "The signed-in site does not offer this product. To use it on another site, run `atlassian auth login --site <that site>`; an API token for that site also works.",
};

/** The keychain comes first: it is the preferred place for credentials. */
export const MISSING_CREDENTIALS_HINT =
  "Run `atlassian auth set atlassian` to store them in the OS keychain (preferred), put them in a .env file in this folder, or export them.";

/** A sign-in without its app's secret cannot refresh; that needs the `oauth` resource, not an API token. */
export const MISSING_OAUTH_SECRET_HINT =
  "Run `atlassian auth set oauth --key ATLASSIAN_OAUTH_CLIENT_SECRET` to store your OAuth app's secret, or `atlassian auth logout` to use an API token instead.";

function hintFor(err: unknown): string | undefined {
  if (err instanceof AtlassianMissingCredentialsError) {
    return err.missing.includes("ATLASSIAN_OAUTH_CLIENT_SECRET") ? MISSING_OAUTH_SECRET_HINT : MISSING_CREDENTIALS_HINT;
  }
  if (err instanceof UsageError || err instanceof AtlassianConfigError) return err.hint;
  if (err instanceof AtlassianFieldError || err instanceof AtlassianAuthError) {
    return CODE_HINTS[err.code]?.((err.details ?? {}) as Record<string, unknown>);
  }
  return undefined;
}

/** The structured form of a failure, shared by every command so `--json` errors look the same everywhere. */
export function errorPayload(err: unknown): Record<string, unknown> {
  const message = err instanceof Error ? err.message : String(err);
  const code = err instanceof UsageError ? "usage_error" : errorCode(err);
  const details = err instanceof AtlassianError && !(err instanceof AtlassianConfigError) ? err.details : undefined;
  const hint = hintFor(err);
  const reason = err instanceof AtlassianConfigError ? err.reason : undefined;
  const validValues = err instanceof UsageError ? err.validValues : undefined;
  return { status: "error", code, message, details, reason, valid_values: validValues, hint };
}

/**
 * Prints a failure and exits non-zero: 2 for usage errors, 3 for config errors, 1 otherwise. With
 * `--json` the failure goes to stdout so agents can parse it; field errors carry their recovery data
 * (issue types, required fields, settable fields, allowed values, conflicting versions) in `details`.
 */
export function handleError(err: unknown, json: boolean): never {
  const payload = errorPayload(err);
  if (json) {
    console.log(JSON.stringify(payload, null, 2));
  } else {
    console.error(`error: ${String(payload.message)}`);
    if (payload.reason) console.error(`reason: ${String(payload.reason)}`);
    if (payload.details !== undefined && payload.details !== null) console.error(`details: ${JSON.stringify(payload.details)}`);
    if (Array.isArray(payload.valid_values)) console.error(`valid values: ${payload.valid_values.join(", ")}`);
    if (payload.hint) console.error(`hint: ${String(payload.hint)}`);
  }
  process.exit(exitCodeFor(err));
}

/** Bad input the caller can fix by changing the command. Exits 2. */
export class UsageError extends Error {
  constructor(
    message: string,
    public readonly hint?: string,
    public readonly validValues?: readonly string[]
  ) {
    super(message);
    this.name = "UsageError";
  }
}

/** Exit codes: 1 for runtime and upstream failures, 2 for usage errors, 3 for config errors. */
export function exitCodeFor(err: unknown): number {
  if (err instanceof UsageError) return 2;
  if (err instanceof AtlassianConfigError) return 3;
  return 1;
}

/**
 * Runs a command body with enumerated exit codes. Errors go to stdout as JSON with `--json` so agents
 * can parse them, otherwise to stderr with the hint on its own line.
 */
export async function runCommand(json: boolean, body: () => Promise<void>): Promise<void> {
  try {
    await body();
  } catch (err) {
    handleError(err, json);
  }
}

/**
 * The plain-text failure path for commands that predate runCommand: the message and hint on stderr,
 * and the same exit codes, so a config error still exits 3.
 */
export function failPlain(err: unknown): never {
  console.error(`error: ${err instanceof Error ? err.message : err}`);
  const hint = hintFor(err);
  if (hint) console.error(`hint: ${hint}`);
  process.exit(exitCodeFor(err));
}
