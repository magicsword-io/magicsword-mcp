#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { z } from 'zod';
import { loadProfiles } from './config.js';
import { runConfigure } from './configure.js';
import { ProfileRegistry } from './profiles.js';
import { annotationsForTool, isReadOnlyTool, listOrgsTool, orgTools } from './tools/index.js';
import { textError, type ToolResultContent } from './tools/shared.js';

function readPackageVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version?: unknown };
    return typeof pkg.version === 'string' ? pkg.version : '0.0.0';
  } catch {
    return '0.0.0';
  }
}

const VERSION = readPackageVersion();

function printVersion(): void {
  process.stdout.write(`magicsword-mcp ${VERSION}\n`);
}

function printHelp(): void {
  process.stdout.write(
    [
      'magicsword-mcp — MagicSword MCP server',
      '',
      'Usage:',
      '  magicsword-mcp                    Start the MCP server over stdio (for Claude Desktop, Cursor, etc.)',
      '  magicsword-mcp configure          Save private credentials and choose an MCP client',
      '    --client <name>                claude-desktop, codex, claude-code, cursor, or manual',
      '    --client-config <path>         Custom JSON config path (Claude Desktop / Cursor)',
      '    --base-url <origin>            Explicit custom Portal origin; setup defaults to production',
      '    --non-interactive              Use saved key or MAGICSWORD_API_KEY without prompting',
      '    --profile <name>               Save the key as a named org profile (one server, many orgs)',
      '    --api-key-env <VAR>            With --profile: read that profile\'s key from an env var instead of the file',
      '    --default                      With --profile: make it the org tools use when none is named',
      '    --default-profile <name|none>  Set or clear the default org profile',
      '    --list-profiles                List saved org profiles (never prints keys)',
      '    --remove-profile <name>        Delete a saved org profile',
      '  magicsword-mcp --version          Print version',
      '  magicsword-mcp --help             Print this help',
      '',
      'Environment:',
      '  MAGICSWORD_API_KEY   API key (msk_...)  — overrides the config file\'s top-level key ("default" profile)',
      '  MAGICSWORD_BASE_URL  Portal base URL    — defaults to https://www.magicsword.io',
      '  MAGICSWORD_CONFIG    Path to config json — defaults to ~/.magicsword/mcp.json',
      '  MAGICSWORD_REQUEST_TIMEOUT_MS  Request timeout (default 30000)',
      '  MAGICSWORD_RESPONSE_MAX_BYTES  Response cap (default 4194304)',
      '  MAGICSWORD_GET_RETRIES         Transient GET retries (default 2)',
      '',
    ].join('\n'),
  );
}

/** Prefix results with the org they came from, so transcripts show which tenant answered. */
function labelResult(result: ToolResultContent, profile: string): ToolResultContent {
  const [first, ...rest] = result.content;
  return {
    ...result,
    content: first ? [{ ...first, text: `[org: ${profile}] ${first.text}` }, ...rest] : result.content,
    ...(result.structuredContent ? { structuredContent: { ...result.structuredContent, magicsword_org: profile } } : {}),
  };
}

function orgArgument(registry: ProfileRegistry) {
  const { names, defaultProfile } = registry.snapshot();
  // Always optional in the schema: profiles and the default can change while the server runs, so
  // "org is required when several orgs have no default" is enforced per call, not at startup.
  return z.string().min(1).max(64).optional().describe(
    'MagicSword org profile to act on (a name from list_orgs, not an org ID). ' +
    (defaultProfile
      ? `Omitted means the default profile ("${defaultProfile}" at startup). `
      : 'Required: several orgs are configured and none is the default. ') +
    `Configured at startup: ${names.join(', ')}; call list_orgs for the current list.`,
  );
}

function createServer(registry: ProfileRegistry): McpServer {
  const server = new McpServer(
    { name: 'magicsword-mcp', version: VERSION },
    {
      instructions:
        'MagicSword MCP exposes EDR management as conversational tools. Start with `whoami` to confirm the organization, key, and scopes. ' +
        'One server can manage several orgs: `list_orgs` shows the configured org profiles, and every other tool takes an `org` profile name that picks the tenant. ' +
        'When several orgs are configured, name the org explicitly on every call and confirm it with the human before changes; tools that change anything reject calls without org, and results start with [org: name]. Pass the same org when confirming a preview. ' +
        'Use `find_alerts`, `triage_alert`, and `list_events` for triage; `list_audit_logs` for organization administrative activity; `list_endpoints` then `show_endpoint` to inspect a fleet; `list_agent_releases` before upgrades; `upsert_customer_intel_items` to load report IOCs; `create_policy` for an empty audit policy or `clone_policy` for an audit copy. ' +
        'Use `list_endpoint_groups` to discover groups and `apply_policy_to_endpoints` to preview assignment, then pass its server confirmation token only after human approval. Group assignment uses the preview snapshot, not future members; desired assignments replace existing protections and are not proof of installation. ' +
        'Use download_policy to save generated Windows policy files locally; it does not deploy them. Downloads default to the machine running this server. ' +
        'For Windows WDAC, do not create explicit flat file-hash policy rules; use event_ids so the Portal can derive supported rules, or use private intel feeds for hash/AuthentiHash/page-hash/TBS IOCs. ' +
        'Fleet-wide and destructive operations require an explicit confirmation; show the preview to the human first.',
    },
  );

  const org = orgArgument(registry);
  for (const tool of orgTools) {
    const shape = { ...tool.inputSchema, org };
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: 'strictInput' in tool && tool.strictInput ? z.strictObject(shape) : z.object(shape),
        annotations: annotationsForTool(tool.name),
      },
      async ({ org: requested, ...args }: Record<string, unknown>) => {
        const explicit = typeof requested === 'string' ? requested : undefined;
        const resolved = registry.resolve(explicit);
        if (!resolved.ok) return textError(resolved.error);
        const writes = !isReadOnlyTool(tool.name);
        if (writes && resolved.multiOrg && explicit === undefined) {
          // A preview and its confirm=true rerun must hit the same tenant, so changes never use the default.
          return textError(
            `Several MagicSword orgs are configured, so ${tool.name} needs an explicit org (the default "${resolved.profile}" ` +
            'is used only by read-only tools). Pass org on this call, and the same org on any confirmation.',
          );
        }
        const result = await tool.handler(args as never, {
          client: resolved.client,
          profile: resolved.profile,
          multiOrg: resolved.multiOrg,
        });
        if (!resolved.multiOrg) return result;
        const labeled = labelResult(result, resolved.profile);
        if (!writes || result.isError) return labeled;
        return {
          ...labeled,
          content: [...labeled.content, { type: 'text' as const, text: `If this needs confirmation, call ${tool.name} again with org: "${resolved.profile}".` }],
        };
      },
    );
  }

  server.registerTool(
    listOrgsTool.name,
    {
      title: listOrgsTool.title,
      description: listOrgsTool.description,
      inputSchema: z.strictObject(listOrgsTool.inputSchema),
      annotations: annotationsForTool(listOrgsTool.name),
    },
    async (args: { verify?: boolean }) => listOrgsTool.handler(args, { registry }),
  );

  return server;
}

async function startServer(): Promise<void> {
  const registry = new ProfileRegistry(loadProfiles(), `magicsword-mcp/${VERSION}`);

  const handle = serveStdio(() => createServer(registry));

  // Stay alive on SIGTERM/SIGINT so the host can request graceful shutdown.
  const shutdown = async (signal: string): Promise<void> => {
    process.stderr.write(`magicsword-mcp: received ${signal}, shutting down\n`);
    try {
      await handle.close();
    } finally {
      process.exit(0);
    }
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

async function main(): Promise<void> {
  const [, , subcommand, ...rest] = process.argv;

  if (subcommand === 'configure') {
    await runConfigure(rest);
    return;
  }
  if (subcommand === '--version' || subcommand === '-v') {
    printVersion();
    return;
  }
  if (subcommand === '--help' || subcommand === '-h') {
    printHelp();
    return;
  }
  if (subcommand && subcommand !== 'serve') {
    process.stderr.write(`Unknown subcommand: ${subcommand}\n\n`);
    printHelp();
    process.exit(2);
  }

  try {
    await startServer();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`magicsword-mcp failed to start: ${message}\n`);
    process.exit(1);
  }
}

main().catch((err) => {
  process.stderr.write(`Fatal: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
  process.exit(1);
});
