import { homedir } from 'node:os';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';

export const DEFAULT_BASE_URL = 'https://www.magicsword.io';

export interface MagicSwordConfig {
  apiKey: string;
  baseUrl: string;
  requestTimeoutMs: number;
  responseMaxBytes: number;
  getRetries: number;
}

/** Name of the profile built from the top-level apiKey or MAGICSWORD_API_KEY. */
export const LEGACY_PROFILE = 'default';

export interface StoredProfile {
  apiKey?: string;
  /** Read the key from this environment variable instead of storing it in the file. */
  apiKeyEnv?: string;
  baseUrl?: string;
}

export interface StoredMagicSwordConfig {
  apiKey?: string;
  baseUrl?: string;
  /** A profile name, or null for "no default, even with a single profile". */
  defaultProfile?: string | null;
  profiles?: Record<string, StoredProfile>;
}

export type ResolvedProfile =
  | { name: string; ok: true; apiKey: string; baseUrl: string; keySource: string }
  | { name: string; ok: false; error: string; keySource: string };

export interface MagicSwordProfiles {
  profiles: Map<string, ResolvedProfile>;
  /** Profile used when a tool call names no org: the explicit defaultProfile, or a lone legacy key. */
  defaultProfile?: string;
  /** True when defaultProfile was inferred (a lone legacy key) rather than set in the file. */
  defaultIsImplicit: boolean;
  /** Whether the config file existed when this was loaded. */
  fileFound: boolean;
  requestTimeoutMs: number;
  responseMaxBytes: number;
  getRetries: number;
}

const PROFILE_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

export function isValidProfileName(value: string | undefined): value is string {
  return typeof value === 'string' && PROFILE_NAME.test(value);
}

export function isValidEnvName(value: string | undefined): value is string {
  return typeof value === 'string' && ENV_NAME.test(value);
}

export function isValidMagicSwordApiKey(value: string | undefined): value is string {
  const trimmed = value?.trim();
  return Boolean(trimmed && /^msk_[A-Za-z0-9_-]{16,256}$/.test(trimmed));
}

export function normalizeBaseUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('MAGICSWORD_BASE_URL must be a valid absolute URL.');
  }

  const isLocalhost =
    url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]' || url.hostname === '::1';
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLocalhost)) {
    throw new Error('MAGICSWORD_BASE_URL must use HTTPS (HTTP is allowed only for localhost).');
  }
  if (url.username || url.password) {
    throw new Error('MAGICSWORD_BASE_URL must not contain credentials.');
  }
  if (url.pathname !== '/' || url.search || url.hash) {
    throw new Error('MAGICSWORD_BASE_URL must be an origin without a path, query, or fragment.');
  }
  return url.origin;
}

function envInt(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}.`);
  }
  return parsed;
}

export function configPath(): string {
  return process.env.MAGICSWORD_CONFIG ?? join(homedir(), '.magicsword', 'mcp.json');
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The config file exists but could not be read or parsed; a reload should keep the last good config. */
export class ConfigFileError extends Error {}

/**
 * Read the saved config file and whether it exists. A missing file reads as empty. An unreadable or unparsable file
 * also reads as empty at startup, as before; with `strict` it throws ConfigFileError instead,
 * so a live reload never mistakes a half-edited file for "no profiles".
 */
function readConfigFile(path: string, strict: boolean): { config: StoredMagicSwordConfig; found: boolean } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    const missing = (err as NodeJS.ErrnoException).code === 'ENOENT';
    if (missing || !strict) return { config: {}, found: !missing };
    throw new ConfigFileError('The MagicSword config file could not be read or is not valid JSON.');
  }
  if (object(parsed)) return { config: parsed as StoredMagicSwordConfig, found: true };
  // Valid JSON that is not an object is a deliberate (if wrong) config, not a half-written file: fail closed.
  if (strict) throw new Error('The MagicSword config file must contain a JSON object.');
  return { config: {}, found: true };
}

function resolveProfile(name: string, stored: unknown, inheritedBaseUrl: string): ResolvedProfile {
  if (!object(stored)) return { name, ok: false, error: `Profile "${name}" must be an object.`, keySource: 'config file' };
  const { apiKey, apiKeyEnv, baseUrl } = stored as StoredProfile;
  let keySource = 'config file';
  let key: string | undefined;
  if (apiKeyEnv !== undefined) {
    if (!isValidEnvName(apiKeyEnv)) return { name, ok: false, error: `Profile "${name}" has an invalid apiKeyEnv name.`, keySource };
    keySource = `env ${apiKeyEnv}`;
    key = process.env[apiKeyEnv];
    if (!key?.trim()) return { name, ok: false, error: `Profile "${name}" reads its key from ${apiKeyEnv}, which is not set.`, keySource };
  } else {
    key = typeof apiKey === 'string' ? apiKey : undefined;
  }
  if (!isValidMagicSwordApiKey(key)) {
    return {
      name, ok: false, keySource,
      error: `Profile "${name}" has a missing or malformed API key. Run \`magicsword-mcp configure --profile ${name}\` to set it.`,
    };
  }
  let resolvedBaseUrl: string;
  try {
    if (baseUrl !== undefined && typeof baseUrl !== 'string') throw new Error('baseUrl must be a string URL.');
    resolvedBaseUrl = baseUrl === undefined ? inheritedBaseUrl : normalizeBaseUrl(baseUrl);
  } catch (err) {
    return { name, ok: false, keySource, error: `Profile "${name}": ${err instanceof Error ? err.message : 'invalid baseUrl'}` };
  }
  return { name, ok: true, apiKey: key.trim(), baseUrl: resolvedBaseUrl, keySource };
}

/**
 * Load every org profile the server can act on.
 *
 * The legacy single key (MAGICSWORD_API_KEY, else the file's top-level apiKey) becomes the
 * "default" profile, so existing configs keep working unchanged. Named profiles come from the
 * file's `profiles` object. A broken named profile is reported when used instead of stopping
 * the server, so one bad tenant cannot take the others down.
 */
export function loadProfiles({ strict = false }: { strict?: boolean } = {}): MagicSwordProfiles {
  const { config: stored, found: fileFound } = readConfigFile(configPath(), strict);
  const envKey = process.env.MAGICSWORD_API_KEY;
  const envUrl = process.env.MAGICSWORD_BASE_URL;
  if (envUrl === undefined && stored.baseUrl !== undefined && typeof stored.baseUrl !== 'string') {
    throw new Error('MAGICSWORD_BASE_URL must be a valid absolute URL.');
  }
  const sharedBaseUrl = normalizeBaseUrl(envUrl ?? stored.baseUrl ?? DEFAULT_BASE_URL);

  const profiles = new Map<string, ResolvedProfile>();
  const legacySource = envKey ?? stored.apiKey;
  const legacyKey = typeof legacySource === 'string' ? legacySource.trim() : '';
  const legacyKeySource = envKey !== undefined ? 'env MAGICSWORD_API_KEY' : 'config file';
  const noKeyError = 'No MagicSword API key found. Run `magicsword-mcp configure` or set MAGICSWORD_API_KEY.';
  const legacyKeyError = 'MAGICSWORD_API_KEY is malformed. Mint a key in Magic Portal → Settings → API Keys.';
  if (legacySource !== undefined) {
    // A malformed or blank legacy key fails only the "default" profile, so named profiles keep
    // working, and a lone named profile is never promoted to the default in its place.
    profiles.set(LEGACY_PROFILE, isValidMagicSwordApiKey(legacyKey)
      ? { name: LEGACY_PROFILE, ok: true, apiKey: legacyKey, baseUrl: sharedBaseUrl, keySource: legacyKeySource }
      : { name: LEGACY_PROFILE, ok: false, error: legacyKey ? legacyKeyError : `The ${legacyKeySource} key is empty.`, keySource: legacyKeySource });
  }

  if (stored.profiles !== undefined) {
    if (!object(stored.profiles)) throw new Error('The "profiles" entry in the MagicSword config must be an object.');
    for (const [name, profile] of Object.entries(stored.profiles)) {
      if (name === LEGACY_PROFILE) {
        throw new Error('The profile name "default" is reserved for the top-level apiKey. Rename it in the MagicSword config.');
      }
      if (name === 'none') {
        throw new Error('The profile name "none" is reserved. Rename it in the MagicSword config.');
      }
      if (!isValidProfileName(name)) {
        throw new Error(`Invalid profile name in the MagicSword config. Use lowercase letters, digits, "-" or "_" (max 64).`);
      }
      profiles.set(name, resolveProfile(name, profile, sharedBaseUrl));
    }
  }

  if (profiles.size === 0) throw new Error(noKeyError);
  // With only a blank or malformed legacy key there is nothing to serve: fail at startup, as before.
  const legacy = profiles.get(LEGACY_PROFILE);
  if (profiles.size === 1 && legacy && !legacy.ok) {
    throw new Error(legacyKey ? legacyKeyError : noKeyError);
  }

  let defaultProfile: string | undefined;
  if (stored.defaultProfile === null) {
    // Explicitly no default: every call must name an org.
  } else if (stored.defaultProfile !== undefined) {
    if (typeof stored.defaultProfile !== 'string' || !profiles.has(stored.defaultProfile)) {
      throw new Error('defaultProfile in the MagicSword config names a profile that does not exist.');
    }
    defaultProfile = stored.defaultProfile;
  } else if (profiles.size === 1 && profiles.has(LEGACY_PROFILE)) {
    // Only the classic single-key setup gets an implicit default. Named profiles become the
    // default only when the file says so, so no edit can quietly promote a tenant.
    defaultProfile = LEGACY_PROFILE;
  }

  return {
    profiles,
    defaultProfile,
    defaultIsImplicit: defaultProfile !== undefined && stored.defaultProfile === undefined,
    fileFound,
    requestTimeoutMs: envInt('MAGICSWORD_REQUEST_TIMEOUT_MS', 30_000, 1_000, 120_000),
    responseMaxBytes: envInt('MAGICSWORD_RESPONSE_MAX_BYTES', 4 * 1024 * 1024, 64 * 1024, 16 * 1024 * 1024),
    getRetries: envInt('MAGICSWORD_GET_RETRIES', 2, 0, 3),
  };
}

/**
 * Load the single-key configuration used by the live scripts: the default profile, else the
 * legacy top-level key. Env vars beat the file so MCP clients can pin a key per-server.
 */
export function loadConfig(): MagicSwordConfig {
  const loaded = loadProfiles();
  const profile = loaded.profiles.get(loaded.defaultProfile ?? LEGACY_PROFILE);
  if (!profile) {
    throw new Error('Several MagicSword profiles are configured and none is the default. Set defaultProfile or MAGICSWORD_API_KEY.');
  }
  if (!profile.ok) throw new Error(profile.error);
  return {
    apiKey: profile.apiKey,
    baseUrl: profile.baseUrl,
    requestTimeoutMs: loaded.requestTimeoutMs,
    responseMaxBytes: loaded.responseMaxBytes,
    getRetries: loaded.getRetries,
  };
}
