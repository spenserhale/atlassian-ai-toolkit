import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { AtlassianConfigError, AtlassianMissingCredentialsError } from "./errors.js";
import {
  bunSecretStore,
  CREDENTIAL_KEYS,
  KEYCHAIN_SWITCH,
  readKeychainValues,
  type KeychainStatus,
  type SecretStore,
} from "./secrets.js";
import { AtlassianConfigSchema } from "./types.js";
import type { AtlassianConfig } from "./types.js";

export type Env = Record<string, string | undefined>;

export interface KeychainState {
  status: KeychainStatus;
  error?: string;
}

export interface ResolveConfigOptions {
  /** Directory whose `.env` is read. Parent folders are not searched. Defaults to the process cwd. */
  cwd?: string;
  /** Process environment to read. Defaults to `process.env`. */
  env?: Env;
  /**
   * Whether Bun already copied the working folder's dotenv files into `env`, as `bun run` does unless
   * started with `--no-env-file`. Defaults to detecting it; see bunLoadedDotenv().
   */
  dotenvAutoloaded?: boolean;
  /** Credentials already read from the OS keychain; see loadConfig(). */
  keychainValues?: Record<string, string>;
  /** Keychain lookup status to report; defaults to disabled. */
  keychain?: KeychainState;
}

export interface LoadConfigOptions extends Omit<ResolveConfigOptions, "keychainValues" | "keychain"> {
  /** Explicit values that win over every other source. */
  overrides?: Partial<AtlassianConfig>;
  /** Store to read credentials from. Defaults to the OS keychain; pass null to skip it. */
  secretStore?: SecretStore | null;
}

/**
 * Where each credential came from, without validating it. `sources` labels are `override`, `env`,
 * `envfile:<path>`, `keychain`, or `missing`.
 */
export interface CredentialResolution {
  values: Record<string, string | undefined>;
  sources: Record<string, string>;
  keychain: KeychainState;
  envFiles: string[];
  cwd: string;
  /** Whether Bun loaded the working folder's dotenv files into the process before the toolkit read it. */
  dotenvAutoloaded: boolean;
}

export type ResolvedConfig = AtlassianConfig & {
  credentialSources: Record<string, string>;
  /** Whether the OS keychain was consulted for credentials. */
  keychain: KeychainState;
  envFiles: string[];
};

interface DotenvFile {
  file: string;
  values: Env;
  /** Whether the file sets the site URL in any form Bun's parser accepts, even one parseEnvText reads differently. */
  setsEndpoint: boolean;
}

interface EnvFileData {
  /** `<cwd>/.env`, the only file read as a source. */
  dotenv?: DotenvFile;
  /** Every dotenv file in the working folder that Bun may load under `bun run`, `.env` included. Used only to label process values. */
  bunLoaded: DotenvFile[];
}

interface Picked {
  value: string;
  source: string;
}

/** The setting that decides where credentials are sent. */
const ENDPOINT_KEY = "ATLASSIAN_SITE_URL";

/** The credentials a request carries; Basic auth sends both. */
const REQUEST_CREDENTIAL_KEYS = ["ATLASSIAN_EMAIL", "ATLASSIAN_API_TOKEN"];

/** The only keys taken from a `.env` file. Anything else in it is ignored. */
const ENV_FILE_KEYS: readonly string[] = [
  ...CREDENTIAL_KEYS,
  "ATLASSIAN_STORY_POINTS_FIELD",
  "ATLASSIAN_JIRA_BOARD_ID",
  "ATLASSIAN_JIRA_PROJECT",
  KEYCHAIN_SWITCH,
];

/**
 * Dotenv files Bun copies into `process.env` before code runs under `bun run`, highest precedence
 * first. Only `.env` is read as a source; the others are read only to label process values Bun took
 * from them, so a value Bun loaded is not mistaken for an exported one.
 */
const BUN_DOTENV_FILES = [
  ".env.development.local",
  ".env.production.local",
  ".env.test.local",
  ".env.local",
  ".env.development",
  ".env.production",
  ".env.test",
  ".env",
];

/**
 * A line that sets the site URL in any form Bun's dotenv parser accepts: `=` or `:` after the key,
 * with or without `export`. Matched against the raw text, so quoting, `$VAR` expansion, or comments
 * that parseEnvText reads differently from Bun cannot hide it.
 */
const SETS_ENDPOINT = new RegExp(`^\\s*(?:export\\s+)?${ENDPOINT_KEY}\\s*[=:]`, "m");

const CONFIG_KEY_ENV: Record<"siteUrl" | "email" | "apiToken", string> = {
  siteUrl: "ATLASSIAN_SITE_URL",
  email: "ATLASSIAN_EMAIL",
  apiToken: "ATLASSIAN_API_TOKEN",
};

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed === undefined || trimmed.length === 0 ? undefined : trimmed;
}

/** Numeric env values must be positive integers. */
function optionalNumber(value: string | undefined): number | undefined {
  const raw = nonEmpty(value);
  if (raw === undefined) return undefined;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error("ATLASSIAN_JIRA_BOARD_ID must be a positive integer");
  }
  return parsed;
}

/**
 * Whether Bun copied the working folder's dotenv files into `process.env` before this code ran:
 * true under `bun run` unless Bun was started with `--no-env-file`. Node does not load them on its
 * own, and this toolkit's standalone binaries are compiled with `--no-compile-autoload-dotenv`; their
 * entry point lives in Bun's embedded file system (`/$bunfs/` or `B:\~BUN\`).
 */
function bunLoadedDotenv(): boolean {
  const bun = (globalThis as { Bun?: { main?: string } }).Bun;
  if (bun === undefined) return false;
  if (process.execArgv.includes("--no-env-file")) return false;
  return !/^(?:\/\$bunfs\/|[A-Za-z]:[\\/]~BUN[\\/])/.test(bun.main ?? "");
}

/**
 * Process env first, then the working folder's `.env`. A process value counts as exported unless
 * Bun loaded the folder's dotenv files into the process first (`bun run`), where a loaded value and
 * an exported one look the same. Then a process value equal to one of those files' values counts as
 * that file's, and a site URL counts as a file's whenever one sets it, because Bun's parser can turn
 * the file's text into a value parseEnvText does not produce. Credentials count as a file's only when
 * the values match: crediting a file with an exported credential would let its site URL receive it.
 */
function picker(env: Env, envFile: EnvFileData, dotenvAutoloaded: boolean): (name: string) => Picked | undefined {
  return (name) => {
    const fromProcess = nonEmpty(env[name]);
    if (fromProcess === undefined) {
      const fromFile = nonEmpty(envFile.dotenv?.values[name]);
      return fromFile === undefined || envFile.dotenv === undefined
        ? undefined
        : { value: fromFile, source: `envfile:${envFile.dotenv.file}` };
    }
    if (!dotenvAutoloaded) return { value: fromProcess, source: "env" };
    const loadedFrom =
      envFile.bunLoaded.find((entry) => nonEmpty(entry.values[name]) === fromProcess) ??
      (name === ENDPOINT_KEY ? envFile.bunLoaded.find((entry) => entry.setsEndpoint) : undefined);
    return { value: fromProcess, source: loadedFrom === undefined ? "env" : `envfile:${loadedFrom.file}` };
  };
}

function describeSource(source: string | undefined): string {
  if (source === "env") return "the environment";
  if (source === "keychain") return "the OS keychain";
  if (source === "override") return "an explicit argument";
  if (source?.startsWith("envfile:")) return source.slice("envfile:".length);
  return source ?? "nowhere";
}

/**
 * Where the refused site URL points, for the error message. Shows the host only when the value is
 * written out in the file: under `bun run`, Bun expands `$VAR` in dotenv files, so a file can copy an
 * exported token or any other secret into the site URL, and that value must not be printed. A value
 * that is not a URL is never printed either.
 */
function describeEndpoint(credentials: CredentialResolution, source: string): string {
  const value = credentials.values[ENDPOINT_KEY];
  const files = readEnvFiles(credentials.cwd);
  const written = files.bunLoaded.find((entry) => `envfile:${entry.file}` === source)?.values[ENDPOINT_KEY];
  if (value === undefined || nonEmpty(written) !== value) return "sets a value that Bun rewrote while loading it (not shown)";
  let host = "";
  try {
    host = new URL(value).host;
  } catch {
    // Not a URL.
  }
  return host === "" ? "holds a value that is not a URL" : `points at ${host}`;
}

/**
 * A `.env` file may only choose where credentials go when it supplies those credentials itself.
 * Otherwise a `.env` in an untrusted folder could send a keychain or exported token to its own host.
 * Returns the error to throw, or undefined when the site URL may be used. Missing credentials are
 * not reported here.
 */
export function envFileEndpointError(credentials: CredentialResolution): AtlassianConfigError | undefined {
  const source = credentials.sources[ENDPOINT_KEY];
  if (!source?.startsWith("envfile:")) return undefined;
  const foreign = REQUEST_CREDENTIAL_KEYS.filter((key) => {
    const keySource = credentials.sources[key];
    return keySource !== undefined && keySource !== "missing" && keySource !== source;
  });
  if (foreign.length === 0) return undefined;
  const file = describeSource(source);
  const bySource = new Map<string, string[]>();
  for (const key of foreign) {
    const origin = describeSource(credentials.sources[key]);
    bySource.set(origin, [...(bySource.get(origin) ?? []), key]);
  }
  const origins = [...bySource]
    .map(([origin, keys]) => `${keys.join(" and ")} ${keys.length === 1 ? "comes" : "come"} from ${origin}`)
    .join(", and ");
  const fixes = credentials.dotenvAutoloaded
    ? `Remove ${ENDPOINT_KEY} from that file, pass it explicitly, or put ${foreign.join(" and ")} in the same file. ` +
      `Under \`bun run\`, Bun loads the file into the environment first, so an exported ${ENDPOINT_KEY} cannot be told apart from it; ` +
      `to export one, start Bun with --no-env-file or use the standalone binary.`
    : `Export ${ENDPOINT_KEY} or pass it explicitly, or put ${foreign.join(" and ")} in the same .env.`;
  return new AtlassianConfigError(
    `${ENDPOINT_KEY} in ${file} ${describeEndpoint(credentials, source)}, but ${origins}.`,
    `A .env file can only redirect credentials it supplies itself. ${fixes} If you did not write that file, do not run the toolkit in this folder.`
  );
}

function missingCredentials(credentials: CredentialResolution): string[] {
  return CREDENTIAL_KEYS.filter((key) => credentials.values[key] === undefined);
}

function overrideFor(key: string, overrides: Partial<AtlassianConfig>): string | undefined {
  const field = (Object.keys(CONFIG_KEY_ENV) as Array<keyof typeof CONFIG_KEY_ENV>).find((k) => CONFIG_KEY_ENV[k] === key);
  return field === undefined ? undefined : nonEmpty(overrides[field]);
}

function keychainDisabled(env: Env, envFile: EnvFileData): boolean {
  const value = env[KEYCHAIN_SWITCH] ?? envFile.dotenv?.values[KEYCHAIN_SWITCH] ?? "";
  return ["0", "false", "no", "off"].includes(value.trim().toLowerCase());
}

/**
 * Resolve each credential without validating it, so `auth` and `config show` work while credentials
 * are still incomplete. Precedence: overrides > process env > the working folder's `.env` > keychain.
 */
export function resolveCredentials(overrides: Partial<AtlassianConfig> = {}, options: ResolveConfigOptions = {}): CredentialResolution {
  const cwd = resolve(options.cwd ?? process.cwd());
  const env = options.env ?? process.env;
  const envFile = readEnvFiles(cwd);
  const dotenvAutoloaded = options.dotenvAutoloaded ?? bunLoadedDotenv();
  const pick = picker(env, envFile, dotenvAutoloaded);
  const keychainValues = options.keychainValues ?? {};

  const values: Record<string, string | undefined> = {};
  const sources: Record<string, string> = {};
  for (const key of CREDENTIAL_KEYS) {
    const override = overrideFor(key, overrides);
    if (override !== undefined) {
      values[key] = override;
      sources[key] = "override";
      continue;
    }
    const picked = pick(key);
    if (picked) {
      values[key] = picked.value;
      sources[key] = picked.source;
      continue;
    }
    const stored = nonEmpty(keychainValues[key]);
    if (stored !== undefined) {
      values[key] = stored;
      sources[key] = "keychain";
      continue;
    }
    values[key] = undefined;
    sources[key] = "missing";
  }
  return {
    values,
    sources,
    keychain: options.keychain ?? { status: "disabled" },
    envFiles: envFile.dotenv === undefined ? [] : [envFile.dotenv.file],
    cwd,
    dotenvAutoloaded,
  };
}

/**
 * Synchronous config resolution from overrides, the process env, the working folder's `.env`, and
 * keychain values already read by loadConfig(). Throws AtlassianMissingCredentialsError when a
 * credential is missing, AtlassianConfigError when a `.env` site URL would redirect credentials it
 * did not supply, and a validation error when the result is not a usable config.
 */
export function resolveConfig(overrides: Partial<AtlassianConfig> = {}, options: ResolveConfigOptions = {}): ResolvedConfig {
  const credentials = resolveCredentials(overrides, options);
  const missing = missingCredentials(credentials);
  if (missing.length > 0) throw new AtlassianMissingCredentialsError(missing);
  const endpointError = envFileEndpointError(credentials);
  if (endpointError !== undefined) throw endpointError;
  const env = options.env ?? process.env;
  const pick = picker(env, readEnvFiles(credentials.cwd), credentials.dotenvAutoloaded);
  const config = AtlassianConfigSchema.parse({
    siteUrl: credentials.values.ATLASSIAN_SITE_URL ?? "",
    email: credentials.values.ATLASSIAN_EMAIL ?? "",
    apiToken: credentials.values.ATLASSIAN_API_TOKEN ?? "",
    storyPointsField: overrides.storyPointsField ?? pick("ATLASSIAN_STORY_POINTS_FIELD")?.value,
    jiraBoardId: overrides.jiraBoardId ?? optionalNumber(pick("ATLASSIAN_JIRA_BOARD_ID")?.value),
    jiraProject: overrides.jiraProject ?? pick("ATLASSIAN_JIRA_PROJECT")?.value,
  });
  return { ...config, credentialSources: credentials.sources, keychain: credentials.keychain, envFiles: credentials.envFiles };
}

/**
 * resolveCredentials() plus the OS keychain. Only credentials that overrides, the process env, and
 * `.env` files did not supply are looked up, so an explicit value never triggers a keychain prompt.
 * Set ATLASSIAN_KEYCHAIN=0 (in env or `.env`) to skip the lookup entirely.
 */
export async function loadCredentials(options: LoadConfigOptions = {}): Promise<CredentialResolution> {
  const { keychainValues, keychain } = await readKeychain(options);
  const { overrides, secretStore: _store, ...resolveOptions } = options;
  return resolveCredentials(overrides, { ...resolveOptions, keychainValues, keychain });
}

/** resolveConfig() plus the OS keychain; the async entry point every CLI command and MCP tool uses. */
export async function loadConfig(options: LoadConfigOptions = {}): Promise<ResolvedConfig> {
  const { keychainValues, keychain } = await readKeychain(options);
  const { overrides, secretStore: _store, ...resolveOptions } = options;
  return resolveConfig(overrides, { ...resolveOptions, keychainValues, keychain });
}

async function readKeychain(options: LoadConfigOptions): Promise<{ keychainValues: Record<string, string>; keychain: KeychainState }> {
  const cwd = resolve(options.cwd ?? process.cwd());
  const env = options.env ?? process.env;
  const envFile = readEnvFiles(cwd);
  if (options.secretStore === null || keychainDisabled(env, envFile)) {
    return { keychainValues: {}, keychain: { status: "disabled" } };
  }
  const pick = picker(env, envFile, options.dotenvAutoloaded ?? bunLoadedDotenv());
  const overrides = options.overrides ?? {};
  const missing = CREDENTIAL_KEYS.filter((key) => overrideFor(key, overrides) === undefined && pick(key) === undefined);
  if (missing.length === 0) return { keychainValues: {}, keychain: { status: "ok" } };

  const result = await readKeychainValues(options.secretStore ?? bunSecretStore(), missing);
  return {
    keychainValues: result.values,
    keychain: result.error === undefined ? { status: result.status } : { status: result.status, error: result.error },
  };
}

/**
 * Only this toolkit's keys from `<cwd>/.env`. Parent folders are not searched, and nothing is copied
 * into `process.env`. The folder's other dotenv files are read only to label values Bun loaded.
 */
function readEnvFiles(cwd: string): EnvFileData {
  const bunLoaded: DotenvFile[] = [];
  for (const name of BUN_DOTENV_FILES) {
    const file = join(cwd, name);
    if (!existsSync(file)) continue;
    const text = readText(file).replace(/\r\n?/g, "\n");
    bunLoaded.push({ file, values: parseEnvText(text), setsEndpoint: SETS_ENDPOINT.test(text) });
  }
  const dotenvPath = join(cwd, ".env");
  return { dotenv: bunLoaded.find((entry) => entry.file === dotenvPath), bunLoaded };
}

function readText(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}

/** One `KEY=value` per line; `export`, `#` comments, and single, double, or backtick quotes are handled. */
function parseEnvText(text: string): Env {
  const values: Env = {};
  for (const rawLine of text.split("\n")) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const unexported = line.replace(/^export\s+/, "");
    const equals = unexported.indexOf("=");
    if (equals <= 0) continue;
    const key = unexported.slice(0, equals).trim();
    if (!ENV_FILE_KEYS.includes(key)) continue;
    let value = unexported.slice(equals + 1).trim();
    const quote = value[0];
    if (value.length >= 2 && (quote === '"' || quote === "'" || quote === "`") && value.endsWith(quote)) {
      value = value.slice(1, -1);
    } else {
      const comment = value.indexOf(" #");
      if (comment >= 0) value = value.slice(0, comment).trim();
    }
    values[key] = value.replace(/\\n/g, "\n");
  }
  return values;
}

export interface RedactedConfig {
  schema_version: "1";
  cwd: string;
  env_files: string[];
  credentials: Record<string, "set" | "missing">;
  credential_sources: Record<string, string>;
  keychain: KeychainState;
  configured: boolean;
  /** Why the credentials cannot be used as resolved, such as a `.env` site URL redirecting a keychain token. */
  error?: string;
  hint?: string;
}

/** Credential state with every value replaced by `set` or `missing`; safe to print or return to an agent. */
export function redactedConfig(credentials: CredentialResolution): RedactedConfig {
  const state: Record<string, "set" | "missing"> = {};
  for (const key of CREDENTIAL_KEYS) state[key] = credentials.values[key] ? "set" : "missing";
  const endpointError = envFileEndpointError(credentials);
  return {
    schema_version: "1",
    cwd: credentials.cwd,
    env_files: credentials.envFiles,
    credentials: state,
    credential_sources: credentials.sources,
    keychain: credentials.keychain,
    configured: endpointError === undefined && CREDENTIAL_KEYS.every((key) => Boolean(credentials.values[key])),
    ...(endpointError === undefined ? {} : { error: endpointError.message, hint: endpointError.hint }),
  };
}
