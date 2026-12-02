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
}

export type ResolvedConfig = AtlassianConfig & {
  credentialSources: Record<string, string>;
  /** Whether the OS keychain was consulted for credentials. */
  keychain: KeychainState;
  envFiles: string[];
};

interface EnvFileData {
  files: string[];
  values: Env;
  sources: Record<string, string>;
  /** Other dotenv files Bun loads into `process.env` under `bun run`; used only to label such values. */
  autoloaded: Array<{ file: string; values: Env }>;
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
 * Dotenv files besides `.env` that Bun copies into `process.env` before code runs under `bun run`.
 * They are never read as a source; a process value equal to one is labeled as coming from that file,
 * so a value Bun loaded is not mistaken for an exported one.
 */
const BUN_AUTOLOADED_ENV_FILES = [
  ".env.local",
  ".env.development",
  ".env.production",
  ".env.test",
  ".env.development.local",
  ".env.production.local",
  ".env.test.local",
];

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
 * Process env first, then the working folder's `.env`. Under `bun run`, Bun loads the working
 * folder's dotenv files into `process.env` on its own, so a process value equal to one of those
 * files' values is reported as coming from that file, not as exported.
 */
function picker(env: Env, envFile: EnvFileData): (name: string) => Picked | undefined {
  return (name) => {
    const fromProcess = nonEmpty(env[name]);
    const fromFile = nonEmpty(envFile.values[name]);
    if (fromFile !== undefined && (fromProcess === undefined || fromProcess === fromFile)) {
      return { value: fromFile, source: `envfile:${envFile.sources[name] ?? "unknown"}` };
    }
    if (fromProcess === undefined) return undefined;
    const loadedBy = envFile.autoloaded.find((entry) => nonEmpty(entry.values[name]) === fromProcess);
    return { value: fromProcess, source: loadedBy === undefined ? "env" : `envfile:${loadedBy.file}` };
  };
}

function describeSource(source: string | undefined): string {
  if (source === "env") return "the environment";
  if (source === "keychain") return "the OS keychain";
  if (source === "override") return "an explicit argument";
  if (source?.startsWith("envfile:")) return source.slice("envfile:".length);
  return source ?? "nowhere";
}

function hostOf(value: string | undefined): string {
  if (value === undefined) return "an unknown host";
  try {
    return new URL(value).host || value;
  } catch {
    return value;
  }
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
  return new AtlassianConfigError(
    `${ENDPOINT_KEY} in ${file} points at ${hostOf(credentials.values[ENDPOINT_KEY])}, but ${origins}.`,
    `A .env file can only redirect credentials it supplies itself. Export ${ENDPOINT_KEY} or pass it explicitly, ` +
      `or put ${foreign.join(" and ")} in the same .env. If you did not write that file, do not run the toolkit in this folder.`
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
  const value = env[KEYCHAIN_SWITCH] ?? envFile.values[KEYCHAIN_SWITCH] ?? "";
  return ["0", "false", "no", "off"].includes(value.trim().toLowerCase());
}

/**
 * Resolve each credential without validating it, so `auth` and `config show` work while credentials
 * are still incomplete. Precedence: overrides > process env > nearest `.env` > keychain.
 */
export function resolveCredentials(overrides: Partial<AtlassianConfig> = {}, options: ResolveConfigOptions = {}): CredentialResolution {
  const cwd = resolve(options.cwd ?? process.cwd());
  const env = options.env ?? process.env;
  const envFile = readEnvFiles(cwd);
  const pick = picker(env, envFile);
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
  return { values, sources, keychain: options.keychain ?? { status: "disabled" }, envFiles: envFile.files, cwd };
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
  const pick = picker(env, readEnvFiles(credentials.cwd));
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
  const pick = picker(env, envFile);
  const overrides = options.overrides ?? {};
  const missing = CREDENTIAL_KEYS.filter((key) => overrideFor(key, overrides) === undefined && pick(key) === undefined);
  if (missing.length === 0) return { keychainValues: {}, keychain: { status: "ok" } };

  const result = await readKeychainValues(options.secretStore ?? bunSecretStore(), missing);
  return {
    keychainValues: result.values,
    keychain: result.error === undefined ? { status: result.status } : { status: result.status, error: result.error },
  };
}

/** Only this toolkit's keys from `<cwd>/.env`. Parent folders are not searched, and nothing is copied into `process.env`. */
function readEnvFiles(cwd: string): EnvFileData {
  const file = join(cwd, ".env");
  const files = existsSync(file) ? [file] : [];
  const values: Env = {};
  const sources: Record<string, string> = {};
  for (const path of files) {
    for (const [key, value] of Object.entries(parseEnvFile(path))) {
      values[key] = value;
      sources[key] = path;
    }
  }
  const autoloaded = BUN_AUTOLOADED_ENV_FILES.map((name) => join(cwd, name))
    .filter((path) => existsSync(path))
    .map((path) => ({ file: path, values: parseEnvFile(path) }));
  return { files, values, sources, autoloaded };
}

function parseEnvFile(path: string): Env {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return {};
  }
  const values: Env = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const unexported = line.startsWith("export ") ? line.slice("export ".length).trim() : line;
    const equals = unexported.indexOf("=");
    if (equals <= 0) continue;
    const key = unexported.slice(0, equals).trim();
    if (!ENV_FILE_KEYS.includes(key)) continue;
    let value = unexported.slice(equals + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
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
