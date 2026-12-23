import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { stdin, stdout } from 'node:process';
import {
  configPath, DEFAULT_BASE_URL, isValidEnvName, isValidMagicSwordApiKey, isValidProfileName, LEGACY_PROFILE, normalizeBaseUrl,
  type StoredMagicSwordConfig, type StoredProfile,
} from './config.js';
import { atomicPrivateWrite, CLIENTS, cliRegistration, registerClient, serverDefinition, type SetupClient } from './client-setup.js';
import { allTools } from './tools/index.js';

interface ConfigureOptions {
  apiKey?: string;
  apiKeyEnv?: string;
  baseUrl?: string;
  nonInteractive?: boolean;
  client?: SetupClient;
  clientConfig?: string;
  profile?: string;
  makeDefault?: boolean;
  defaultProfile?: string;
  listProfiles?: boolean;
  removeProfile?: string;
}

const VALUE_OPTIONS = [
  '--api-key', '-k', '--base-url', '-u', '--client', '--client-config',
  '--profile', '--api-key-env', '--default-profile', '--remove-profile',
];

function profileName(value: string): string {
  const name = value.trim().toLowerCase();
  if (name === LEGACY_PROFILE) throw new Error('"default" is reserved for the top-level key. Omit --profile to configure it.');
  if (name === 'none') throw new Error('"none" is reserved: --default-profile none clears the default.');
  if (!isValidProfileName(name)) throw new Error('Profile names use lowercase letters, digits, "-" or "_" (max 64).');
  return name;
}

function parseArgs(args: string[]): ConfigureOptions {
  const opts: ConfigureOptions = {};
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === '--non-interactive' || a === '-n') { opts.nonInteractive = true; continue; }
    if (a === '--default') { opts.makeDefault = true; continue; }
    if (a === '--list-profiles') { opts.listProfiles = true; continue; }
    if (!VALUE_OPTIONS.includes(a)) throw new Error('Unknown configure option. Run magicsword-mcp --help.');
    const value = args[++i];
    if (!value || value.startsWith('--')) throw new Error('Configure option requires a value.');
    if (a === '--api-key' || a === '-k') opts.apiKey = value;
    else if (a === '--base-url' || a === '-u') opts.baseUrl = value;
    else if (a === '--client-config') opts.clientConfig = value;
    else if (a === '--profile') opts.profile = profileName(value);
    else if (a === '--remove-profile') opts.removeProfile = profileName(value);
    else if (a === '--default-profile') opts.defaultProfile = value.trim().toLowerCase();
    else if (a === '--api-key-env') {
      if (!isValidEnvName(value)) throw new Error('--api-key-env needs an environment variable name such as BOXER_MAGICSWORD_KEY.');
      opts.apiKeyEnv = value;
    } else {
      if (!(CLIENTS as readonly string[]).includes(value)) throw new Error(`Client must be one of: ${CLIENTS.join(', ')}.`);
      opts.client = value as SetupClient;
    }
  }
  if (opts.clientConfig && opts.client !== 'claude-desktop' && opts.client !== 'cursor') throw new Error('--client-config requires --client claude-desktop or cursor.');
  if ((opts.apiKeyEnv || opts.makeDefault) && !opts.profile) throw new Error('--api-key-env and --default require --profile.');
  if (opts.apiKey && opts.apiKeyEnv) throw new Error('Use either --api-key or --api-key-env, not both.');
  const actions = [opts.listProfiles, opts.removeProfile !== undefined, opts.defaultProfile !== undefined].filter(Boolean).length;
  if (actions > 1 || (actions === 1 && (opts.profile || opts.apiKey || opts.baseUrl || opts.client))) {
    throw new Error('--list-profiles, --remove-profile and --default-profile cannot be combined with other setup options.');
  }
  return opts;
}

async function prompt(question: string, hidden = false): Promise<string> {
  stdout.write(`${question}: `);
  const muted = new Writable({ write(_chunk, _encoding, callback) { callback(); } });
  const rl = createInterface({ input: stdin, output: hidden ? muted : stdout, terminal: Boolean(stdin.isTTY) });
  try {
    return (await new Promise<string>((resolve, reject) => {
      rl.once('SIGINT', () => { reject(new Error('Setup cancelled.')); rl.close(); });
      rl.once('close', () => reject(new Error('Setup cancelled.')));
      rl.question('').then(resolve, reject);
    })).trim();
  }
  finally { rl.close(); muted.destroy(); if (hidden) stdout.write('\n'); }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Read the saved config for profile edits. Unlike first-time setup, never overwrite a file we cannot parse. */
function readConfigForEdit(path: string): StoredMagicSwordConfig {
  if (!existsSync(path)) return {};
  let parsed: unknown;
  try { parsed = JSON.parse(readFileSync(path, 'utf8')); } catch { parsed = undefined; }
  if (!isObject(parsed) || (parsed.profiles !== undefined && !isObject(parsed.profiles))) {
    throw new Error(`The MagicSword config at ${path} is not valid; fix or remove it, then retry. Nothing was changed.`);
  }
  return parsed as StoredMagicSwordConfig;
}

function writeConfig(path: string, cfg: StoredMagicSwordConfig): void {
  atomicPrivateWrite(path, `${JSON.stringify(cfg, null, 2)}\n`);
}

function listProfiles(path: string): void {
  const cfg = readConfigForEdit(path);
  const entries: { name: string; detail: string }[] = [];
  const envKey = process.env.MAGICSWORD_API_KEY;
  if (envKey !== undefined || cfg.apiKey !== undefined) {
    entries.push({ name: LEGACY_PROFILE, detail: `top-level key (${envKey !== undefined ? 'env MAGICSWORD_API_KEY' : 'config file'})` });
  }
  if (entries.length === 0 && cfg.defaultProfile === LEGACY_PROFILE) {
    entries.push({ name: LEGACY_PROFILE, detail: 'top-level key provided by your MCP client (not visible here)' });
  }
  for (const [name, profile] of Object.entries(cfg.profiles ?? {})) {
    const p = (isObject(profile) ? profile : {}) as StoredProfile;
    const source = p.apiKeyEnv ? `env ${p.apiKeyEnv}` : 'config file';
    entries.push({ name, detail: `key: ${source}${p.baseUrl ? ` — portal: ${p.baseUrl}` : ''}` });
  }
  // Same rule as the server: the explicit default, else a lone legacy key.
  const effectiveDefault = cfg.defaultProfile === null
    ? undefined
    : cfg.defaultProfile ?? (entries.length === 1 && entries[0].name === LEGACY_PROFILE ? LEGACY_PROFILE : undefined);
  const rows = entries.map(({ name, detail }) => `- ${name}${name === effectiveDefault ? ' (default)' : ''} — ${detail}`);
  if (!effectiveDefault && rows.length > 0) rows.push('No default profile: tools need an org argument on every call.');
  stdout.write(rows.length ? `MagicSword org profiles in ${path}:\n${rows.join('\n')}\n` : `No MagicSword org profiles in ${path}.\n`);
}

function removeProfile(path: string, name: string): void {
  const cfg = readConfigForEdit(path);
  if (!cfg.profiles || !Object.hasOwn(cfg.profiles, name)) throw new Error(`No profile named "${name}". Run magicsword-mcp configure --list-profiles.`);
  const { [name]: _removed, ...profiles } = cfg.profiles;
  const next: StoredMagicSwordConfig = { ...cfg, profiles };
  if (Object.keys(profiles).length === 0) delete next.profiles;
  // Removing a profile never turns on a default that was not chosen: if it was the default, or none
  // was set, record an explicit "no default". The MCP client may hold a legacy key this shell cannot
  // see, which would otherwise become the default after a restart.
  const clearedDefault = next.defaultProfile === name;
  if (clearedDefault || next.defaultProfile === undefined) next.defaultProfile = null;
  writeConfig(path, next);
  stdout.write(`Removed profile "${name}" from ${path}.` +
    (clearedDefault ? ' It was the default.' : '') +
    (next.defaultProfile === null ? ' Tools need an org argument until you choose a default with --default-profile <name>.' : '') + '\n');
}

function setDefaultProfile(path: string, name: string): void {
  const cfg = readConfigForEdit(path);
  const next: StoredMagicSwordConfig = { ...cfg };
  if (name === 'none') {
    next.defaultProfile = null;
    writeConfig(path, next);
    stdout.write('Cleared the default profile. Tools need an org argument on every call.\n');
    return;
  }
  if (name !== LEGACY_PROFILE && !(cfg.profiles && Object.hasOwn(cfg.profiles, name))) {
    throw new Error(`No profile named "${name}". Run magicsword-mcp configure --list-profiles.`);
  }
  next.defaultProfile = name;
  writeConfig(path, next);
  stdout.write(`Tools now act on "${name}" when no org is named.\n`);
  // The legacy key may live only in the MCP client's settings, which this shell cannot see.
  if (name === LEGACY_PROFILE && process.env.MAGICSWORD_API_KEY === undefined && cfg.apiKey === undefined) {
    stdout.write('No top-level key is saved here, so your MCP client must provide MAGICSWORD_API_KEY; otherwise every call fails until you choose another default.\n');
  }
}

function register(client: SetupClient | undefined, baseUrl: string, clientConfig: string | undefined, keepMagicSwordEnv = false): void {
  const definition = serverDefinition(configPath(), baseUrl);
  const target = registerClient(client ?? 'manual', definition, clientConfig, { keepMagicSwordEnv });
  if (target) {
    stdout.write(`Registered magicsword with ${client} in ${target}.\nRestart the client or start a new session to load its ${allTools.length} tools.\n`);
  } else {
    stdout.write('\nChoose --client claude-desktop, codex, claude-code, or cursor to register automatically.\nFor another local stdio MCP client, merge this entry into its configuration:\n');
    stdout.write(`${JSON.stringify({ mcpServers: { magicsword: definition } }, null, 2)}\n`);
  }
}

async function configureProfile(opts: ConfigureOptions & { profile: string }): Promise<void> {
  const path = configPath();
  const cfg = readConfigForEdit(path);
  const prior = cfg.profiles && Object.hasOwn(cfg.profiles, opts.profile) && isObject(cfg.profiles[opts.profile])
    ? cfg.profiles[opts.profile]
    : undefined;
  const profile: StoredProfile = {};
  if (opts.apiKeyEnv) {
    profile.apiKeyEnv = opts.apiKeyEnv;
  } else {
    let apiKey = opts.apiKey;
    if (!apiKey && !opts.nonInteractive) {
      if (!stdin.isTTY) throw new Error('Interactive setup requires a terminal. Use --non-interactive with --api-key or --api-key-env instead.');
      apiKey = await prompt(`MagicSword API key for "${opts.profile}" (hidden${prior?.apiKey ? '; Enter keeps saved key' : ''})`, true) || undefined;
    }
    if (!apiKey && prior?.apiKeyEnv) profile.apiKeyEnv = prior.apiKeyEnv;
    else {
      apiKey ??= prior?.apiKey;
      if (!isValidMagicSwordApiKey(apiKey)) throw new Error('A valid MagicSword API key (starting with msk_) is required. Mint one in Magic Portal → Settings → API Keys.');
      profile.apiKey = apiKey.trim();
    }
  }
  const baseUrl = opts.baseUrl !== undefined ? normalizeBaseUrl(opts.baseUrl) : prior?.baseUrl;
  if (baseUrl !== undefined) profile.baseUrl = baseUrl;

  const next: StoredMagicSwordConfig = { ...cfg, profiles: { ...(cfg.profiles ?? {}), [opts.profile]: profile } };
  // Never infer a default here: the running server may also have a MAGICSWORD_API_KEY from its MCP
  // host that this shell cannot see, and quietly preferring the new org would switch tenants.
  if (opts.makeDefault) next.defaultProfile = opts.profile;
  writeConfig(path, next);
  stdout.write(`\nSaved MagicSword org profile "${opts.profile}" to ${path} (mode 600).\n`);
  if (profile.apiKeyEnv) {
    // The key is deliberately not copied into client settings, so the host has to provide it.
    stdout.write(`${process.env[profile.apiKeyEnv] ? '' : `${profile.apiKeyEnv} is not set in this shell. `}` +
      `The MCP client must start the server with ${profile.apiKeyEnv} set; GUI clients such as Claude Desktop and Cursor ` +
      'usually do not inherit your terminal environment. Until it is set, calls for this profile fail.\n');
  }
  if (next.defaultProfile === opts.profile) stdout.write(`Tools act on "${opts.profile}" when no org is named.\n`);
  else if (next.defaultProfile === undefined || next.defaultProfile === null) {
    stdout.write(`No default org is set, so tools need org on every call. Add --default to make "${opts.profile}" the default.\n`);
  }
  stdout.write(`A running magicsword server picks this up on its next tool call. Pass org: "${opts.profile}" to use it.\n`);
  const existing = opts.client ? cliRegistration(opts.client) : undefined;
  if (opts.client && existing) {
    // Re-adding would replace the entry and drop variables it provides; the server reads new profiles itself.
    const reads = resolve(existing.configPath ?? join(homedir(), '.magicsword', 'mcp.json'));
    if (existing.unknownConfigPath) {
      stdout.write(`magicsword is already registered with ${opts.client}; left unchanged. Check that its MAGICSWORD_CONFIG is ${path}, or it will not see this profile.\n`);
    } else if (reads === resolve(path)) {
      stdout.write(`magicsword is already registered with ${opts.client}; left unchanged. It reads this profile from ${path}.\n`);
    } else {
      stdout.write(`magicsword is already registered with ${opts.client}, but that registration reads ${reads}, not ${path}. ` +
        `Left unchanged: rerun with MAGICSWORD_CONFIG=${reads}, or update MAGICSWORD_CONFIG in ${opts.client}, to use this profile there.\n`);
    }
  } else if (opts.client) {
    register(opts.client, normalizeBaseUrl(cfg.baseUrl ?? DEFAULT_BASE_URL), opts.clientConfig, true);
  }
}

export async function runConfigure(rawArgs: string[]): Promise<void> {
  try {
    const opts = parseArgs(rawArgs);
    if (opts.listProfiles) { listProfiles(configPath()); return; }
    if (opts.removeProfile) { removeProfile(configPath(), opts.removeProfile); return; }
    if (opts.defaultProfile !== undefined) { setDefaultProfile(configPath(), opts.defaultProfile); return; }
    if (opts.profile) { await configureProfile(opts as ConfigureOptions & { profile: string }); return; }

    let existing: StoredMagicSwordConfig = {};
    try {
      const parsed: unknown = JSON.parse(readFileSync(configPath(), 'utf8'));
      if (isObject(parsed)) existing = parsed as StoredMagicSwordConfig;
    } catch { /* Missing credentials can be supplied below. */ }
    const existingApiKey = typeof existing.apiKey === 'string' ? existing.apiKey : undefined;

    let apiKey = opts.apiKey ?? process.env.MAGICSWORD_API_KEY;
    let client = opts.client;
    if (!opts.nonInteractive) {
      if (!apiKey) {
        if (!stdin.isTTY) throw new Error('Interactive setup requires a terminal. Use --non-interactive with MAGICSWORD_API_KEY instead.');
        apiKey = await prompt(`MagicSword API key (hidden${existingApiKey ? '; Enter keeps saved key' : ''})`, true) || existingApiKey;
      }
      if (!client) {
        stdout.write('\nWhere should MagicSword be connected?\n  1. Claude Desktop\n  2. Codex (app / CLI / IDE)\n  3. Claude Code\n  4. Cursor\n  5. Manual configuration\n');
        const choice = await prompt('Choose 1–5');
        const index = Number(choice) - 1;
        if (!Number.isInteger(index) || index < 0 || index >= CLIENTS.length) throw new Error('Choose a client from 1 to 5, or use --client.');
        client = CLIENTS[index];
      }
    } else apiKey ??= existingApiKey;

    if (!isValidMagicSwordApiKey(apiKey)) throw new Error('A valid MagicSword API key (starting with msk_) is required. Mint one in Magic Portal → Settings → API Keys.');
    const baseUrl = normalizeBaseUrl(opts.baseUrl ?? DEFAULT_BASE_URL);
    const path = configPath();
    // Keep saved org profiles; the top-level key and URL are rewritten exactly as before.
    const cfg: StoredMagicSwordConfig = {
      ...(isObject(existing.profiles) ? { profiles: existing.profiles } : {}),
      ...(typeof existing.defaultProfile === 'string' || existing.defaultProfile === null ? { defaultProfile: existing.defaultProfile } : {}),
      apiKey: apiKey.trim(),
      baseUrl,
    };
    writeConfig(path, cfg);
    stdout.write(`\nSaved private MagicSword credentials to ${path} (mode 600).\n`);
    if (!opts.baseUrl) stdout.write(`Portal: ${DEFAULT_BASE_URL}\n`);
    register(client, baseUrl, opts.clientConfig);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : 'Setup failed.'}\n`);
    process.exitCode = 2;
  }
}
