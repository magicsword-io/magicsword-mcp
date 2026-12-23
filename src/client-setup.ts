import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { homedir, platform } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

export const CLIENTS = ['claude-desktop', 'codex', 'claude-code', 'cursor', 'manual'] as const;
export type SetupClient = typeof CLIENTS[number];
export interface ServerDefinition { command: string; args: string[]; env: Record<string, string> }

export function serverDefinition(credentialPath: string, baseUrl: string): ServerDefinition {
  return {
    command: process.execPath,
    args: [fileURLToPath(new URL('./index.js', import.meta.url))],
    env: { MAGICSWORD_CONFIG: resolve(credentialPath), MAGICSWORD_BASE_URL: baseUrl },
  };
}

export function clientConfigPath(client: SetupClient): string {
  if (client === 'cursor') return join(homedir(), '.cursor', 'mcp.json');
  if (client === 'codex') return join(process.env.CODEX_HOME ?? join(homedir(), '.codex'), 'config.toml');
  if (client === 'claude-code') return process.env.CLAUDE_CONFIG_DIR ? join(process.env.CLAUDE_CONFIG_DIR, '.claude.json') : join(homedir(), '.claude.json');
  if (platform() === 'darwin') return join(homedir(), 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json');
  if (platform() === 'win32') return join(process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming'), 'Claude', 'claude_desktop_config.json');
  return join(homedir(), '.config', 'Claude', 'claude_desktop_config.json');
}

export function atomicPrivateWrite(target: string, contents: string): void {
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  const temporary = `${target}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, contents, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    renameSync(temporary, target);
    if (platform() !== 'win32') chmodSync(target, 0o600);
  } finally { rmSync(temporary, { force: true }); }
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function existingFile(target: string): string | undefined {
  if (!existsSync(target)) return undefined;
  if (!lstatSync(target).isFile()) throw new Error('Client configuration must be a regular file.');
  return readFileSync(target, 'utf8');
}

function backup(target: string, contents: string | undefined): void {
  if (contents !== undefined) atomicPrivateWrite(`${target}.magicsword-backup.${randomUUID()}`, contents);
}

/** Variables setup writes itself; anything else in a client entry (such as profile key variables) is kept. */
const SERVER_OWNED_ENV = new Set(['MAGICSWORD_API_KEY', 'MAGICSWORD_BASE_URL', 'MAGICSWORD_CONFIG']);

/**
 * Whether a CLI-managed client (Codex, Claude Code) already has a magicsword server. Their `mcp add`
 * replaces the whole entry, so profile setup leaves an existing one alone instead of re-adding it.
 */
export function hasCliRegistration(client: SetupClient): boolean {
  return cliRegistration(client) !== undefined;
}

/**
 * The existing CLI-managed registration, with the MAGICSWORD_CONFIG it sets (undefined when it sets
 * none, so the server uses the default path). Returns undefined when there is no registration.
 */
export function cliRegistration(client: SetupClient): { configPath?: string; unknownConfigPath?: boolean } | undefined {
  if (client !== 'codex' && client !== 'claude-code') return undefined;
  const contents = existingFile(clientConfigPath(client));
  if (contents === undefined) return undefined;
  if (client === 'codex') {
    // Table headers may carry a trailing `# comment`.
    if (!/^\s*\[mcp_servers\.(?:magicsword|"magicsword")(?:\.[^\]]*)?\]\s*(?:#.*)?$/m.test(contents)) return undefined;
    const section = contents.split(/^\s*\[mcp_servers\.(?:magicsword|"magicsword")(?:\.env)?\]\s*(?:#.*)?$/m).slice(1).map((part) => part.split(/^\s*\[/m)[0]).join('\n');
    // Bare, "quoted" or 'literal' keys, basic or literal string values, in an env table or inline `env = { ... }`.
    // Multi-line (triple-quoted) and empty values fall through to "unknown".
    const match = /(?:^|[\s{,])(?:MAGICSWORD_CONFIG|"MAGICSWORD_CONFIG"|'MAGICSWORD_CONFIG')\s*=\s*(?:"(?!"")((?:[^"\\]|\\.)+)"|'(?!'')([^']+)')/m.exec(section);
    if (match) return { configPath: match[1] !== undefined ? match[1].replace(/\\(.)/g, '$1') : match[2] };
    // Mentioned in a form this light reader does not understand: do not guess the default path.
    return section.includes('MAGICSWORD_CONFIG') ? { unknownConfigPath: true } : {};
  }
  try {
    const parsed: unknown = JSON.parse(contents);
    if (!object(parsed) || !object(parsed.mcpServers) || !object(parsed.mcpServers.magicsword)) return undefined;
    const env = parsed.mcpServers.magicsword.env;
    return { configPath: object(env) && typeof env.MAGICSWORD_CONFIG === 'string' ? env.MAGICSWORD_CONFIG : undefined };
  } catch { return undefined; }
}

export interface RegisterOptions {
  /**
   * Keep every variable in an existing magicsword entry, including a host-only MAGICSWORD_API_KEY or
   * MAGICSWORD_BASE_URL, and only point MAGICSWORD_CONFIG at the saved file. Used when adding an org
   * profile, which must not change or drop the org the client already serves.
   */
  keepMagicSwordEnv?: boolean;
}

export function registerClient(client: SetupClient, definition: ServerDefinition, customPath?: string, options: RegisterOptions = {}): string | undefined {
  if (client === 'manual') return undefined;
  const target = customPath ? resolve(customPath) : clientConfigPath(client);
  const old = existingFile(target);
  let claudeConfig: Record<string, unknown> | undefined;
  if (client === 'claude-code' && old !== undefined) {
    let parsed: unknown;
    try { parsed = JSON.parse(old); } catch { throw new Error('Client configuration contains invalid JSON; no client settings were changed.'); }
    if (!object(parsed) || (parsed.mcpServers !== undefined && !object(parsed.mcpServers))) {
      throw new Error('Client configuration must contain an object with an optional mcpServers object.');
    }
    claudeConfig = parsed;
  }
  if (client === 'claude-desktop' || client === 'cursor') {
    let parsed: unknown;
    try { parsed = old === undefined ? {} : JSON.parse(old); }
    catch { throw new Error('Client configuration contains invalid JSON; no client settings were changed.'); }
    if (!object(parsed) || (parsed.mcpServers !== undefined && !object(parsed.mcpServers))) {
      throw new Error('Client configuration must contain an object with an optional mcpServers object.');
    }
    // Keep host-provided variables (for example keys that apiKeyEnv profiles read). First-time setup
    // rewrites MagicSword's own settings, as before; adding a profile keeps them too.
    const previous = object(parsed.mcpServers) ? parsed.mcpServers.magicsword : undefined;
    const previousEnv = object(previous) && object(previous.env)
      ? Object.entries(previous.env).filter(([, value]) => typeof value === 'string') as [string, string][]
      : [];
    const env = options.keepMagicSwordEnv
      ? { ...definition.env, ...Object.fromEntries(previousEnv), MAGICSWORD_CONFIG: definition.env.MAGICSWORD_CONFIG }
      : { ...Object.fromEntries(previousEnv.filter(([key]) => !SERVER_OWNED_ENV.has(key))), ...definition.env };
    // Adding a profile keeps the rest of the entry (cwd, disabled, approvals, ...); first-time setup replaces it.
    const entry = options.keepMagicSwordEnv && object(previous) ? { ...previous, ...definition, env } : { ...definition, env };
    backup(target, old);
    atomicPrivateWrite(target, `${JSON.stringify({ ...parsed, mcpServers: { ...(parsed.mcpServers as object ?? {}), magicsword: entry } }, null, 2)}\n`);
    return target;
  }
  backup(target, old);
  const envArgs = Object.entries(definition.env).flatMap(([key, value]) => ['--env', `${key}=${value}`]);
  const cli = client === 'codex' ? 'codex' : 'claude';
  const args = client === 'codex'
    ? ['mcp', 'add', 'magicsword', ...envArgs, '--', definition.command, ...definition.args]
    : ['mcp', 'add', '--scope', 'user', '--transport', 'stdio', 'magicsword', ...envArgs, '--', definition.command, ...definition.args];
  // Never forward CLI output: it can contain existing configuration or secrets.
  const result = spawnSync(cli, args, { encoding: 'utf8', timeout: 30_000, windowsHide: true, maxBuffer: 1024 * 1024 });
  if (result.status !== 0) {
    if (old !== undefined) atomicPrivateWrite(target, old);
    else rmSync(target, { force: true });
    throw new Error(`Could not register with ${client}. Ensure its CLI is installed and the magicsword name is available, then retry. Existing client settings were restored.`);
  }
  if (client === 'claude-code' && claudeConfig) {
    // Preserve unrelated fields that the CLI may otherwise discard during migration.
    try {
      const updated: unknown = JSON.parse(readFileSync(target, 'utf8'));
      if (!object(updated) || !object(updated.mcpServers) || !object(updated.mcpServers.magicsword)) throw new Error('Invalid CLI registration.');
      atomicPrivateWrite(target, `${JSON.stringify({ ...updated, ...claudeConfig, mcpServers: { ...(claudeConfig.mcpServers as object ?? {}), magicsword: updated.mcpServers.magicsword } }, null, 2)}\n`);
    } catch {
      atomicPrivateWrite(target, old!);
      throw new Error('Could not verify Claude Code registration; existing client settings were restored.');
    }
  }
  return target;
}
