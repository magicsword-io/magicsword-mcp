import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/client';
import { ProfileRegistry } from '../dist/profiles.js';
import { policyDownloadDirectory } from '../dist/policy-download.js';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

// One server, several org profiles: each tool call picks the key with its `org` argument.
const server = fileURLToPath(new URL('../dist/index.js', import.meta.url));
const keys = {
  legacy: 'msk_fixture_legacy_0123456789abcdef',
  boxer: 'msk_fixture_boxer_0123456789abcdef',
  workshop: 'msk_fixture_workshop_0123456789abcdef',
  added: 'msk_fixture_added_0123456789abcdef',
  failing: 'msk_fixture_failing_0123456789abcdef',
};
const orgFor = Object.fromEntries(Object.entries(keys).map(([name, key], i) => [key, { id: `00000000-0000-4000-8000-00000000000${i + 1}`, name: `Org ${name}` }]));
const policyId = '00000000-0000-4000-8000-000000000101';
const token = 'msac_' + 'a'.repeat(43);

async function portal(t) {
  const seen = [];
  const http = createServer(async (request, response) => {
    let raw = '';
    for await (const chunk of request) raw += chunk;
    const key = request.headers.authorization?.replace(/^Bearer /, '');
    const path = new URL(request.url, 'http://localhost').pathname.replace('/api/public/v1', '');
    seen.push({ key, method: request.method, path, body: raw ? JSON.parse(raw) : undefined });
    response.setHeader('content-type', 'application/json');
    if (!orgFor[key]) { response.statusCode = 401; response.end(JSON.stringify({ error: `Invalid API key ${key}` })); return; }
    if (key === keys.failing && path === '/me') { response.statusCode = 500; response.end(JSON.stringify({ error: `boom for ${key}` })); return; }
    if (path === '/me') { response.end(JSON.stringify({ org: orgFor[key], key_id: `kid-${orgFor[key].name}`, scopes: ['policies:read'] })); return; }
    if (path === '/policies') { response.end(JSON.stringify({ policies: [] })); return; }
    if (path === `/policies/${policyId}/assign` && request.method === 'POST') {
      response.end(JSON.stringify({ policy_id: policyId, assigned_endpoint_ids: [], endpoint_count: 0, committed: true })); return;
    }
    response.statusCode = 404;
    response.end(JSON.stringify({ error: 'not found' }));
  });
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  t.after(() => http.close());
  return { url: `http://127.0.0.1:${http.address().port}`, seen };
}

function home(t, config) {
  const root = mkdtempSync(join(tmpdir(), 'magicsword-profiles-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, '.magicsword', 'mcp.json');
  mkdirSync(join(root, '.magicsword'), { recursive: true });
  if (config) writeFileSync(path, JSON.stringify(config));
  return { root, path, write: (next) => writeFileSync(path, JSON.stringify(next)) };
}

function cleanEnv(extra) {
  const env = { ...process.env };
  for (const name of Object.keys(env)) if (name.startsWith('MAGICSWORD_')) delete env[name];
  return { ...env, ...extra };
}

async function connect(t, { path, root }, baseUrl, extraEnv = {}) {
  const client = new Client({ name: 'profiles-test', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: process.execPath, args: [server], stderr: 'ignore',
    env: cleanEnv({ HOME: root, USERPROFILE: root, MAGICSWORD_CONFIG: path, MAGICSWORD_BASE_URL: baseUrl, ...extraEnv }),
  });
  await client.connect(transport);
  t.after(() => client.close());
  return {
    tools: async () => (await client.listTools()).tools,
    call: (name, args = {}) => client.callTool({ name, arguments: args }),
  };
}

const text = (result) => result.content[0].text;

test('legacy top-level key in the config file still works without an org argument', async (t) => {
  const api = await portal(t);
  const h = home(t, { apiKey: keys.legacy, baseUrl: 'https://www.magicsword.io' });
  const mcp = await connect(t, h, api.url);
  const result = await mcp.call('whoami');
  assert.equal(result.isError, undefined);
  assert.match(text(result), /^Org: Org legacy/);
  assert.equal(api.seen.at(-1).key, keys.legacy);
  const whoami = (await mcp.tools()).find(tool => tool.name === 'whoami');
  assert.deepEqual(whoami.inputSchema.required ?? [], [], 'org stays optional for a single key');
});

test('named profiles route each call to its own key and label the result', async (t) => {
  const api = await portal(t);
  const h = home(t, { profiles: { boxer: { apiKey: keys.boxer }, workshop: { apiKey: keys.workshop } } });
  const mcp = await connect(t, h, api.url);

  const whoami = (await mcp.tools()).find(tool => tool.name === 'whoami');
  assert.deepEqual(whoami.inputSchema.required ?? [], [], 'org stays optional in the schema; the server enforces it per call');
  assert.match(whoami.inputSchema.properties.org.description, /Required: several orgs/);

  const missing = await mcp.call('whoami');
  assert.equal(missing.isError, true);
  assert.match(text(missing), /none is the default.*boxer, workshop/);
  assert.equal(api.seen.length, 0, 'no API call without an org');

  for (const [org, key] of [['boxer', keys.boxer], ['workshop', keys.workshop], ['BOXER', keys.boxer]]) {
    const result = await mcp.call('whoami', { org });
    assert.equal(result.isError, undefined, text(result));
    assert.equal(api.seen.at(-1).key, key);
    assert.match(text(result), new RegExp(`^\\[org: ${org.toLowerCase()}\\] Org: Org ${org.toLowerCase()}`));
    assert.equal(result.structuredContent.magicsword_org, org.toLowerCase());
  }

  const unknown = await mcp.call('list_policies', { org: '00000000-0000-4000-8000-000000000001' });
  assert.equal(unknown.isError, true);
  assert.match(text(unknown), /not an organization ID/);

  const orgs = await mcp.call('list_orgs', { verify: true });
  assert.deepEqual(orgs.structuredContent.profiles.map(row => [row.name, row.status, row.org?.name]),
    [['boxer', 'verified', 'Org boxer'], ['workshop', 'verified', 'Org workshop']]);
  assert.equal(orgs.structuredContent.default_profile, null);
  assert.ok(!JSON.stringify(orgs).includes('msk_'), 'list_orgs never shows keys');
});

test('strict tools accept org and still commit with only policy_id and the token', async (t) => {
  const api = await portal(t);
  const h = home(t, { profiles: { boxer: { apiKey: keys.boxer }, workshop: { apiKey: keys.workshop } } });
  const mcp = await connect(t, h, api.url);
  await mcp.call('apply_policy_to_endpoints', { org: 'workshop', policy_id: policyId, confirmation_token: token });
  const request = api.seen.at(-1);
  assert.equal(request.key, keys.workshop);
  assert.deepEqual(request.body, { confirmation_token: token }, 'org is not forwarded to the Portal');
});

test('list_orgs verify never relays Portal error text, which could echo a key', async (t) => {
  const api = await portal(t);
  const echoedKey = 'msk_fixture_revoked_0123456789abcdef';
  const h = home(t, { profiles: { revoked: { apiKey: echoedKey }, broken: { apiKey: keys.failing }, boxer: { apiKey: keys.boxer } } });
  const mcp = await connect(t, h, api.url);
  const orgs = await mcp.call('list_orgs', { verify: true });
  const rows = Object.fromEntries(orgs.structuredContent.profiles.map(row => [row.name, row]));
  assert.match(rows.revoked.error, /rejected this key/);
  assert.match(rows.broken.error, /HTTP 500/);
  assert.equal(rows.boxer.status, 'verified');
  const serialized = JSON.stringify(orgs);
  assert.ok(!serialized.includes('msk_'), 'no key, even one echoed by the Portal, appears in the result');
});

test('with several orgs, changes need an explicit org so a confirmation cannot land in the default', async (t) => {
  const api = await portal(t);
  const h = home(t, { defaultProfile: 'boxer', profiles: { boxer: { apiKey: keys.boxer }, workshop: { apiKey: keys.workshop } } });
  const mcp = await connect(t, h, api.url);

  const preview = await mcp.call('upgrade_endpoints', { org: 'workshop', platform: 'windows' });
  assert.equal(preview.isError, undefined, text(preview));
  assert.match(text(preview), /^\[org: workshop\] PREVIEW/);
  assert.match(preview.content.at(-1).text, /call upgrade_endpoints again with org: "workshop"/);

  // Following "re-run with confirm=true" without org must not queue upgrades in the default org.
  for (const args of [{ platform: 'windows', confirm: true }, { platform: 'windows' }]) {
    const rejected = await mcp.call('upgrade_endpoints', args);
    assert.equal(rejected.isError, true);
    assert.match(text(rejected), /needs an explicit org/);
  }
  assert.equal(api.seen.length, 0, 'no write request without an explicit org');

  // Read-only tools still use the default.
  assert.equal((await mcp.call('list_policies')).isError, undefined);
  assert.equal(api.seen.at(-1).key, keys.boxer);
});

test('legacy key, named profiles, defaultProfile and apiKeyEnv work together', async (t) => {
  const api = await portal(t);
  const h = home(t, {
    apiKey: keys.legacy,
    defaultProfile: 'workshop',
    profiles: { boxer: { apiKeyEnv: 'BOXER_FIXTURE_KEY' }, workshop: { apiKey: keys.workshop } },
  });
  const mcp = await connect(t, h, api.url, { BOXER_FIXTURE_KEY: keys.boxer });
  const whoami = (await mcp.tools()).find(tool => tool.name === 'whoami');
  assert.deepEqual(whoami.inputSchema.required ?? [], []);

  assert.match(text(await mcp.call('whoami')), /^\[org: workshop\]/);
  assert.equal(api.seen.at(-1).key, keys.workshop);
  const before = api.seen.length;
  const blank = await mcp.call('whoami', { org: '   ' });
  assert.equal(blank.isError, true, 'a blank org never falls back to the default');
  assert.match(text(blank), /org is blank/);
  assert.equal(api.seen.length, before);
  await mcp.call('whoami', { org: 'default' });
  assert.equal(api.seen.at(-1).key, keys.legacy);
  await mcp.call('whoami', { org: 'boxer' });
  assert.equal(api.seen.at(-1).key, keys.boxer);

  const orgs = await mcp.call('list_orgs');
  assert.deepEqual(orgs.structuredContent.profiles.map(row => [row.name, row.default, row.key_source]),
    [['default', false, 'config file'], ['boxer', false, 'env BOXER_FIXTURE_KEY'], ['workshop', true, 'config file']]);
});

test('MAGICSWORD_API_KEY still overrides the file key as the default profile', async (t) => {
  const api = await portal(t);
  const h = home(t, { apiKey: keys.boxer, profiles: { workshop: { apiKey: keys.workshop } } });
  const mcp = await connect(t, h, api.url, { MAGICSWORD_API_KEY: keys.legacy });
  await mcp.call('whoami', { org: 'default' });
  assert.equal(api.seen.at(-1).key, keys.legacy);
});

test('a broken profile fails alone and a profile added later works without a restart', async (t) => {
  const api = await portal(t);
  const h = home(t, { profiles: { boxer: { apiKey: keys.boxer }, workshop: { apiKeyEnv: 'UNSET_FIXTURE_KEY' } } });
  const mcp = await connect(t, h, api.url);

  const broken = await mcp.call('whoami', { org: 'workshop' });
  assert.equal(broken.isError, true);
  assert.match(text(broken), /UNSET_FIXTURE_KEY, which is not set/);
  assert.equal((await mcp.call('whoami', { org: 'boxer' })).isError, undefined);

  h.write({ profiles: { boxer: { apiKey: keys.boxer }, added: { apiKey: keys.added } } });
  const added = await mcp.call('whoami', { org: 'added' });
  assert.equal(added.isError, undefined, text(added));
  assert.equal(api.seen.at(-1).key, keys.added);

  writeFileSync(h.path, '{ broken');
  assert.equal((await mcp.call('whoami', { org: 'added' })).isError, undefined, 'a bad edit keeps the last good config');
});

test('removing the last profile revokes it on the next call', async (t) => {
  const api = await portal(t);
  const h = home(t, { profiles: { boxer: { apiKey: keys.boxer } } });
  const mcp = await connect(t, h, api.url);
  assert.equal((await mcp.call('whoami', { org: 'boxer' })).isError, undefined);
  const calls = api.seen.length;

  h.write({});
  for (const args of [{}, { org: 'boxer' }]) {
    const revoked = await mcp.call('whoami', args);
    assert.equal(revoked.isError, true);
    assert.match(text(revoked), /config error: No MagicSword API key found/);
  }
  assert.equal((await mcp.call('list_orgs')).isError, true);
  assert.equal(api.seen.length, calls, 'a removed key is never used again');

  for (const replacement of [null, [], 'text']) {
    h.write(replacement);
    const revoked = await mcp.call('whoami', { org: 'boxer' });
    assert.equal(revoked.isError, true, `${JSON.stringify(replacement)} must not keep the old key`);
    assert.match(text(revoked), /must contain a JSON object/);
  }
  assert.equal(api.seen.length, calls, 'a removed key is never used again');

  h.write({ profiles: { workshop: { apiKey: keys.workshop } } });
  assert.equal((await mcp.call('whoami', { org: 'workshop' })).isError, undefined, 'a fixed config serves again');
  assert.equal(api.seen.at(-1).key, keys.workshop);
});

test('an unparsable file keeps the last good profiles instead of falling back to MAGICSWORD_API_KEY', async (t) => {
  const api = await portal(t);
  const h = home(t, { defaultProfile: 'boxer', profiles: { boxer: { apiKey: keys.boxer }, workshop: { apiKey: keys.workshop } } });
  const mcp = await connect(t, h, api.url, { MAGICSWORD_API_KEY: keys.legacy });
  await mcp.call('whoami');
  assert.equal(api.seen.at(-1).key, keys.boxer);

  writeFileSync(h.path, '{ "profiles": { "boxer": ');
  const result = await mcp.call('whoami');
  assert.equal(result.isError, undefined, text(result));
  assert.match(text(result), /^\[org: boxer\]/);
  assert.equal(api.seen.at(-1).key, keys.boxer, 'org-omitted calls stay on the named default');
  await mcp.call('whoami', { org: 'workshop' });
  assert.equal(api.seen.at(-1).key, keys.workshop);
});

test('an explicit null default keeps org required even with one profile', async (t) => {
  const api = await portal(t);
  const h = home(t, { defaultProfile: null, profiles: { workshop: { apiKey: keys.workshop } } });
  const mcp = await connect(t, h, api.url);
  const omitted = await mcp.call('whoami');
  assert.equal(omitted.isError, true);
  assert.match(text(omitted), /none is the default/);
  assert.equal(api.seen.length, 0);
  assert.equal((await mcp.call('whoami', { org: 'workshop' })).isError, undefined);
});

test('a lone named profile needs org unless the file names it the default', async (t) => {
  const api = await portal(t);
  const h = home(t, { profiles: { boxer: { apiKey: keys.boxer } } });
  const mcp = await connect(t, h, api.url);
  assert.match(text(await mcp.call('whoami')), /none is the default/);
  assert.equal(api.seen.length, 0);
  h.write({ profiles: { boxer: { apiKey: keys.boxer } }, defaultProfile: 'boxer' });
  assert.equal((await mcp.call('whoami')).isError, undefined);
});

test('a live edit that leaves only the legacy key does not make it the default', async (t) => {
  const api = await portal(t);
  const h = home(t, { apiKey: keys.legacy, profiles: { boxer: { apiKey: keys.boxer } } });
  const mcp = await connect(t, h, api.url);
  assert.equal((await mcp.call('whoami')).isError, true);
  h.write({ apiKey: keys.legacy });
  const omitted = await mcp.call('whoami');
  assert.equal(omitted.isError, true, 'org stays required until a default is set or the client restarts');
  assert.equal(api.seen.length, 0);
  assert.equal((await mcp.call('whoami', { org: 'default' })).isError, undefined);
  h.write({ apiKey: keys.legacy, defaultProfile: 'default' });
  assert.equal((await mcp.call('whoami')).isError, undefined);
});

test('per-org download folders avoid Windows device names', () => {
  for (const [org, folder] of [['boxer', 'boxer'], ['con', 'con_'], ['nul', 'nul_'], ['com1', 'com1_'], ['lpt9', 'lpt9_'], ['console', 'console']]) {
    assert.equal(policyDownloadDirectory(undefined, org).split(/[\\/]/).at(-1), folder);
  }
});

test('re-registering a JSON client keeps host variables that profiles read', (t) => {
  const existing = { mcpServers: { magicsword: { command: 'old', args: [], env: {
    BOXER_KEY: keys.boxer, MAGICSWORD_API_KEY: keys.legacy, MAGICSWORD_BASE_URL: 'https://old.example',
    MAGICSWORD_CONFIG: '/old/path.json', NOT_A_STRING: 7,
  } }, other: { command: 'x' } } };

  // Adding a profile keeps the client's own org, including a host-only MAGICSWORD_API_KEY.
  const f = configure(t);
  const clientConfig = join(f.root, 'cursor-mcp.json');
  writeFileSync(clientConfig, JSON.stringify(existing));
  let result = f.run(['--profile', 'boxer', '--api-key-env', 'BOXER_KEY', '--client', 'cursor', '--client-config', clientConfig]);
  assert.equal(result.status, 0, result.output);
  let env = JSON.parse(readFileSync(clientConfig, 'utf8')).mcpServers.magicsword.env;
  assert.deepEqual(env, { BOXER_KEY: keys.boxer, MAGICSWORD_API_KEY: keys.legacy, MAGICSWORD_BASE_URL: 'https://old.example', MAGICSWORD_CONFIG: f.path });
  assert.deepEqual(JSON.parse(readFileSync(clientConfig, 'utf8')).mcpServers.other, { command: 'x' });

  // First-time setup rewrites only the variables it owns, as before, and keeps the rest,
  // including profile key variables that happen to start with MAGICSWORD_.
  const legacy = configure(t, { apiKey: keys.legacy });
  writeFileSync(clientConfig, JSON.stringify({ mcpServers: { magicsword: { ...existing.mcpServers.magicsword,
    env: { ...existing.mcpServers.magicsword.env, MAGICSWORD_BOXER_KEY: keys.boxer } } } }));
  result = legacy.run(['--client', 'cursor', '--client-config', clientConfig]);
  assert.equal(result.status, 0, result.output);
  env = JSON.parse(readFileSync(clientConfig, 'utf8')).mcpServers.magicsword.env;
  assert.deepEqual(env, { BOXER_KEY: keys.boxer, MAGICSWORD_BOXER_KEY: keys.boxer, MAGICSWORD_CONFIG: legacy.path, MAGICSWORD_BASE_URL: 'https://www.magicsword.io' });
});

test('--default-profile default works when the legacy key lives only in the MCP client', (t) => {
  const f = configure(t, { profiles: { boxer: { apiKey: keys.boxer } } });
  const result = f.run(['--default-profile', 'default']);
  assert.equal(result.status, 0, result.output);
  assert.equal(f.saved().defaultProfile, 'default');
  assert.match(result.stdout, /MCP client must provide MAGICSWORD_API_KEY/);
  const listed = f.run(['--list-profiles']).stdout;
  assert.match(listed, /- default \(default\) — top-level key provided by your MCP client/);
  assert.match(listed, /- boxer — key: config file/);
});

test('adding a profile keeps the rest of a JSON client entry', (t) => {
  const f = configure(t);
  const clientConfig = join(f.root, 'claude_desktop_config.json');
  writeFileSync(clientConfig, JSON.stringify({ mcpServers: { magicsword: { command: 'old', args: [], cwd: '/work', disabled: false, alwaysAllow: ['whoami'], env: {} } } }));
  const result = f.run(['--profile', 'boxer', '--api-key', keys.boxer, '--client', 'claude-desktop', '--client-config', clientConfig]);
  assert.equal(result.status, 0, result.output);
  const entry = JSON.parse(readFileSync(clientConfig, 'utf8')).mcpServers.magicsword;
  assert.equal(entry.cwd, '/work');
  assert.equal(entry.disabled, false);
  assert.deepEqual(entry.alwaysAllow, ['whoami']);
  assert.equal(entry.command, process.execPath);
  assert.equal(entry.env.MAGICSWORD_CONFIG, f.path);
});

test('adding a profile warns when a CLI registration reads a different config file', (t) => {
  for (const [form, env, expected] of [
    ['env table', '\n[mcp_servers.magicsword.env]\nMAGICSWORD_CONFIG = "/elsewhere/mcp.json"\n', /reads .*elsewhere.*mcp\.json, not /],
    ['quoted inline key', 'env = { "MAGICSWORD_CONFIG" = "/custom/mcp.json" }\n', /reads .*custom.*mcp\.json, not /],
    ['literal string', "env = { MAGICSWORD_CONFIG = '/literal/mcp.json' }\n", /reads .*literal.*mcp\.json, not /],
    ['multi-line string', 'env = { MAGICSWORD_CONFIG = \"\"\"/multi/line.json\"\"\" }\n', /Check that its MAGICSWORD_CONFIG is/],
    ['empty string', 'env = { MAGICSWORD_CONFIG = "" }\n', /Check that its MAGICSWORD_CONFIG is/],
  ]) {
    const f = configure(t);
    const target = join(f.root, '.codex', 'config.toml');
    mkdirSync(join(target, '..'), { recursive: true });
    const contents = `[mcp_servers.magicsword]\ncommand = "node"\n${env}`;
    writeFileSync(target, contents);
    const result = f.run(['--profile', 'boxer', '--api-key', keys.boxer, '--client', 'codex'], { CODEX_HOME: join(f.root, '.codex') });
    assert.equal(result.status, 0, `${form}: ${result.output}`);
    assert.match(result.stdout, expected, form);
    assert.doesNotMatch(result.stdout, /It reads this profile/, form);
    assert.equal(readFileSync(target, 'utf8'), contents);
  }
});

test('adding a profile leaves an existing Codex or Claude Code registration untouched', (t) => {
  for (const [client, relative, contents] of [
    ['codex', ['.codex', 'config.toml'], `[mcp_servers.magicsword]\ncommand = "node"\n\n[mcp_servers.magicsword.env]\nMAGICSWORD_API_KEY = "${keys.legacy}"\n`],
    ['codex', ['.codex', 'config.toml'], `[mcp_servers.magicsword] # local server\ncommand = "node"\n\n[mcp_servers.magicsword.env]   # keys\nMAGICSWORD_API_KEY = "${keys.legacy}"\n`],
    ['claude-code', ['.claude', '.claude.json'], JSON.stringify({ mcpServers: { magicsword: { command: 'node', env: { MAGICSWORD_API_KEY: keys.legacy } } } })],
  ]) {
    const f = configure(t);
    const target = join(f.root, ...relative);
    mkdirSync(join(target, '..'), { recursive: true });
    writeFileSync(target, contents);
    const result = f.run(['--profile', 'boxer', '--api-key', keys.boxer, '--client', client],
      { CODEX_HOME: join(f.root, '.codex'), CLAUDE_CONFIG_DIR: join(f.root, '.claude') });
    assert.equal(result.status, 0, `${client}: ${result.output}`);
    assert.match(result.stdout, new RegExp(`already registered with ${client}; left unchanged`));
    assert.equal(readFileSync(target, 'utf8'), contents, `${client} settings are not rewritten`);
    assert.ok(!result.output.includes(keys.legacy));
  }
});

test('a default set while the server runs makes org optional without a restart', async (t) => {
  const api = await portal(t);
  const profiles = { boxer: { apiKey: keys.boxer }, workshop: { apiKey: keys.workshop } };
  const h = home(t, { profiles });
  const mcp = await connect(t, h, api.url);
  assert.equal((await mcp.call('whoami')).isError, true);

  h.write({ profiles, defaultProfile: 'workshop' });
  const result = await mcp.call('whoami');
  assert.equal(result.isError, undefined, text(result));
  assert.equal(api.seen.at(-1).key, keys.workshop);
});

test('legacy: an unreadable config file with MAGICSWORD_API_KEY keeps working across calls', async (t) => {
  const api = await portal(t);
  const h = home(t);
  writeFileSync(h.path, 'not json');
  const mcp = await connect(t, h, api.url, { MAGICSWORD_API_KEY: keys.legacy });
  for (let i = 0; i < 2; i++) {
    const result = await mcp.call('whoami');
    assert.equal(result.isError, undefined, text(result));
    assert.equal(api.seen.at(-1).key, keys.legacy);
  }
});

test('deleting the config file revokes its profiles instead of rerouting to MAGICSWORD_API_KEY', async (t) => {
  const api = await portal(t);
  const h = home(t, { defaultProfile: 'boxer', profiles: { boxer: { apiKey: keys.boxer } } });
  const mcp = await connect(t, h, api.url, { MAGICSWORD_API_KEY: keys.legacy });
  await mcp.call('whoami');
  assert.equal(api.seen.at(-1).key, keys.boxer);
  const calls = api.seen.length;

  rmSync(h.path);
  for (const args of [{}, { org: 'default' }, { org: 'boxer' }]) {
    const result = await mcp.call('whoami', args);
    assert.equal(result.isError, true);
    assert.match(text(result), /config file was removed/);
  }
  assert.equal(api.seen.length, calls, 'no call reaches the environment key tenant');

  h.write({ defaultProfile: 'boxer', profiles: { boxer: { apiKey: keys.boxer } } });
  assert.equal((await mcp.call('whoami')).isError, undefined, 'restoring the file recovers');
  assert.equal(api.seen.at(-1).key, keys.boxer);
});

test('a malformed legacy key fails only the default profile', async (t) => {
  const api = await portal(t);
  const h = home(t, { apiKey: 'msk_bad', profiles: { boxer: { apiKey: keys.boxer } } });
  const mcp = await connect(t, h, api.url);
  const legacy = await mcp.call('whoami', { org: 'default' });
  assert.equal(legacy.isError, true);
  assert.match(text(legacy), /malformed/);
  assert.equal((await mcp.call('whoami', { org: 'boxer' })).isError, undefined);
  assert.equal(api.seen.at(-1).key, keys.boxer);
});

test('a blank MAGICSWORD_API_KEY never promotes a lone named profile to the default', async (t) => {
  const api = await portal(t);
  const h = home(t, { apiKey: keys.legacy, profiles: { boxer: { apiKey: keys.boxer } } });
  const mcp = await connect(t, h, api.url, { MAGICSWORD_API_KEY: '' });
  const omitted = await mcp.call('whoami');
  assert.equal(omitted.isError, true, 'org-omitted calls fail closed');
  assert.match(text(omitted), /none is the default/);
  assert.match(text(await mcp.call('whoami', { org: 'default' })), /key is empty/);
  assert.equal(api.seen.length, 0);
  assert.equal((await mcp.call('whoami', { org: 'boxer' })).isError, undefined);
});

test('a non-string baseUrl is rejected instead of falling back to production', async (t) => {
  const api = await portal(t);
  const shared = home(t, { apiKey: keys.legacy, baseUrl: 42 });
  const result = spawnSync(process.execPath, [server], { env: cleanEnv({ MAGICSWORD_CONFIG: shared.path }), encoding: 'utf8', input: '', timeout: 10_000 });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /must be a valid absolute URL/);

  const h = home(t, { profiles: { boxer: { apiKey: keys.boxer }, odd: { apiKey: keys.workshop, baseUrl: [api.url] } } });
  const mcp = await connect(t, h, api.url);
  const odd = await mcp.call('whoami', { org: 'odd' });
  assert.equal(odd.isError, true);
  assert.match(text(odd), /baseUrl must be a string URL/);
});

test('legacy: a blank key on its own still stops startup with the same message', () => {
  const root = mkdtempSync(join(tmpdir(), 'magicsword-profiles-'));
  try {
    const result = spawnSync(process.execPath, [server], {
      env: cleanEnv({ MAGICSWORD_CONFIG: join(root, 'missing.json'), MAGICSWORD_API_KEY: '' }), encoding: 'utf8', input: '', timeout: 10_000,
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /No MagicSword API key found/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('legacy: a malformed key on its own still stops startup with the same message', () => {
  const root = mkdtempSync(join(tmpdir(), 'magicsword-profiles-'));
  try {
    const result = spawnSync(process.execPath, [server], {
      env: cleanEnv({ MAGICSWORD_CONFIG: join(root, 'missing.json'), MAGICSWORD_API_KEY: 'msk_bad' }), encoding: 'utf8', input: '', timeout: 10_000,
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /MAGICSWORD_API_KEY is malformed/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('every successful reload drops cached clients for removed profiles and rotated keys', () => {
  const profile = (name, apiKey) => [name, { name, ok: true, apiKey, baseUrl: 'https://www.magicsword.io', keySource: 'config file' }];
  const config = (...entries) => ({ profiles: new Map(entries), defaultProfile: entries[0][0], fileFound: true, requestTimeoutMs: 1000, responseMaxBytes: 65536, getRetries: 0 });
  let next = config(profile('boxer', keys.boxer), profile('workshop', keys.workshop));
  const registry = new ProfileRegistry(next, 'test', () => next);
  const cached = () => [...registry['clients'].keys()].map(key => key.split('\0').slice(0, 2).join(':'));
  registry.resolve('boxer');
  registry.resolve('workshop');
  assert.deepEqual(cached().sort(), [`boxer:${keys.boxer}`, `workshop:${keys.workshop}`]);

  // Rotate boxer and remove workshop; a call that touches neither still prunes both.
  next = config(profile('boxer', keys.added), profile('legacy', keys.legacy));
  registry.resolve('legacy');
  assert.deepEqual(cached(), [`legacy:${keys.legacy}`]);
});

test('startup rejects the reserved profile names default and none', () => {
  const root = mkdtempSync(join(tmpdir(), 'magicsword-profiles-'));
  try {
    const path = join(root, 'mcp.json');
    for (const name of ['default', 'none']) {
      writeFileSync(path, JSON.stringify({ profiles: { [name]: { apiKey: keys.boxer } } }));
      const result = spawnSync(process.execPath, [server], { env: cleanEnv({ MAGICSWORD_CONFIG: path }), encoding: 'utf8', input: '', timeout: 10_000 });
      assert.equal(result.status, 1);
      assert.match(result.stderr, new RegExp(`"${name}" is reserved`));
      assert.ok(!result.stderr.includes('msk_'));
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

function configure(t, initial) {
  const h = home(t, initial);
  const run = (args, extraEnv = {}) => {
    const result = spawnSync(process.execPath, [server, 'configure', '--non-interactive', ...args], {
      env: cleanEnv({ HOME: h.root, USERPROFILE: h.root, MAGICSWORD_CONFIG: h.path, PATH: '', ...extraEnv }), encoding: 'utf8', timeout: 10_000,
    });
    return { ...result, output: result.stdout + result.stderr };
  };
  const saved = () => JSON.parse(readFileSync(h.path, 'utf8'));
  return { ...h, run, saved };
}

test('configure --profile adds org profiles without touching the legacy key', (t) => {
  const f = configure(t, { apiKey: keys.legacy, baseUrl: 'https://www.magicsword.io' });
  let result = f.run(['--profile', 'Boxer', '--api-key', keys.boxer]);
  assert.equal(result.status, 0, result.output);
  result = f.run(['--profile', 'workshop', '--api-key-env', 'WORKSHOP_KEY', '--default']);
  assert.equal(result.status, 0, result.output);
  assert.deepEqual(f.saved(), {
    apiKey: keys.legacy, baseUrl: 'https://www.magicsword.io', defaultProfile: 'workshop',
    profiles: { boxer: { apiKey: keys.boxer }, workshop: { apiKeyEnv: 'WORKSHOP_KEY' } },
  });
  if (process.platform !== 'win32') assert.equal(statSync(f.path).mode & 0o777, 0o600);

  const listed = f.run(['--list-profiles']);
  assert.equal(listed.status, 0, listed.output);
  assert.match(listed.stdout, /- default — top-level key/);
  assert.match(listed.stdout, /- workshop \(default\) — key: env WORKSHOP_KEY/);
  for (const key of Object.values(keys)) assert.ok(!listed.output.includes(key), 'listing never prints keys');

  // Re-running legacy setup keeps the profiles.
  result = f.run(['--api-key', keys.added]);
  assert.equal(result.status, 0, result.output);
  assert.equal(f.saved().apiKey, keys.added);
  assert.deepEqual(Object.keys(f.saved().profiles), ['boxer', 'workshop']);
  assert.equal(f.saved().defaultProfile, 'workshop');

  result = f.run(['--default-profile', 'default']);
  assert.equal(result.status, 0, result.output);
  assert.equal(f.saved().defaultProfile, 'default');

  result = f.run(['--remove-profile', 'boxer']);
  assert.equal(result.status, 0, result.output);
  assert.deepEqual(Object.keys(f.saved().profiles), ['workshop']);
  result = f.run(['--remove-profile', 'workshop']);
  assert.equal(result.status, 0, result.output);
  assert.equal(f.saved().profiles, undefined);

  // Removing the active default with one other profile left keeps org required instead of promoting it.
  const promoted = configure(t, { defaultProfile: 'boxer', profiles: { boxer: { apiKey: keys.boxer }, workshop: { apiKey: keys.workshop } } });
  result = promoted.run(['--remove-profile', 'boxer']);
  assert.equal(result.status, 0, result.output);
  assert.match(result.stdout, /need an org argument/);
  assert.equal(promoted.saved().defaultProfile, null);
  assert.doesNotMatch(promoted.run(['--list-profiles']).stdout, /\(default\)/);
  assert.equal(promoted.run(['--api-key', keys.legacy]).status, 0, 'legacy setup keeps the explicit no-default');
  assert.equal(promoted.saved().defaultProfile, null);
  result = promoted.run(['--default-profile', 'workshop']);
  assert.equal(promoted.saved().defaultProfile, 'workshop');
  result = promoted.run(['--default-profile', 'none']);
  assert.equal(promoted.saved().defaultProfile, null);

  // Same when several profiles had no default and a removal leaves one.
  const noDefault = configure(t, { profiles: { boxer: { apiKey: keys.boxer }, workshop: { apiKey: keys.workshop } } });
  assert.equal(noDefault.run(['--remove-profile', 'boxer']).status, 0);
  assert.equal(noDefault.saved().defaultProfile, null);
  const withLegacy = configure(t, { apiKey: keys.legacy, profiles: { boxer: { apiKey: keys.boxer } } });
  assert.equal(withLegacy.run(['--remove-profile', 'boxer']).status, 0);
  assert.equal(withLegacy.saved().defaultProfile, null, 'the legacy key counts as a profile');
  // Even with no other profile visible here (the client may hold a legacy key), removal records no default.
  const sole = configure(t, { profiles: { boxer: { apiKey: keys.boxer } } });
  assert.equal(sole.run(['--remove-profile', 'boxer']).status, 0);
  assert.equal(sole.saved().defaultProfile, null);
  const single = configure(t, { profiles: { boxer: { apiKey: keys.boxer }, workshop: { apiKey: keys.workshop } }, defaultProfile: 'workshop' });
  assert.equal(single.run(['--remove-profile', 'boxer']).status, 0);
  assert.equal(single.saved().defaultProfile, 'workshop', 'an existing explicit default is kept');

  // An env-backed profile always explains that the MCP host must provide the variable.
  const envBacked = configure(t);
  result = envBacked.run(['--profile', 'boxer', '--api-key-env', 'BOXER_KEY'], { BOXER_KEY: keys.boxer });
  assert.equal(result.status, 0, result.output);
  assert.match(result.stdout, /must start the server with BOXER_KEY set/);
  assert.ok(!result.output.includes(keys.boxer));

  // A lone named profile is not a default unless the file says so; the listing matches the server.
  const lone = configure(t, { profiles: { boxer: { apiKey: keys.boxer } } });
  const loneListing = lone.run(['--list-profiles']).stdout;
  assert.match(loneListing, /- boxer — key: config file/);
  assert.match(loneListing, /No default profile/);

  // Adding a profile never picks a default on its own: the server may have a host-only key this
  // shell cannot see. --default is the only way to choose one.
  const first = configure(t);
  result = first.run(['--profile', 'boxer', '--api-key', keys.boxer]);
  assert.equal(result.status, 0, result.output);
  assert.equal(first.saved().defaultProfile, undefined);
  assert.match(result.stdout, /Add --default to make "boxer" the default/);
  assert.equal(first.run(['--profile', 'boxer', '--default']).status, 0);
  assert.equal(first.saved().defaultProfile, 'boxer');
  assert.equal(first.run(['--profile', 'workshop', '--api-key', keys.workshop]).status, 0);
  assert.equal(first.saved().defaultProfile, 'boxer', 'later profiles do not move the default');
  assert.equal(f.saved().defaultProfile, 'default');
});

test('configure --profile validates input and refuses to overwrite an unreadable config', (t) => {
  const f = configure(t);
  for (const [args, message] of [
    [['--profile', 'default', '--api-key', keys.boxer], /reserved/],
    [['--profile', 'bad name', '--api-key', keys.boxer], /lowercase letters/],
    [['--profile', 'none', '--api-key', keys.boxer], /"none" is reserved/],
    [['--default-profile', 'constructor'], /No profile named "constructor"/],
    [['--remove-profile', 'tostring'], /No profile named "tostring"/],
    [['--profile', 'boxer'], /valid MagicSword API key/],
    [['--profile', 'boxer', '--api-key', keys.boxer, '--api-key-env', 'X'], /either --api-key or --api-key-env/],
    [['--default'], /require --profile/],
    [['--remove-profile', 'nope'], /No profile named "nope"/],
    [['--default-profile', 'nope'], /No profile named "nope"/],
    [['--list-profiles', '--profile', 'boxer'], /cannot be combined/],
  ]) {
    const result = f.run(args);
    assert.equal(result.status, 2, `${args.join(' ')}: ${result.output}`);
    assert.match(result.stderr, message);
  }
  writeFileSync(f.path, '{ not json');
  const result = f.run(['--profile', 'boxer', '--api-key', keys.boxer]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /not valid; fix or remove it/);
  assert.equal(readFileSync(f.path, 'utf8'), '{ not json');
});
