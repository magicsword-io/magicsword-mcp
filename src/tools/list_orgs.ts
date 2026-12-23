import { z } from 'zod';
import { DEFAULT_BASE_URL } from '../config.js';
import type { ProfileRegistry } from '../profiles.js';
import { MagicSwordApiError } from '../client.js';
import { textError, textOk, type ToolResultContent } from './shared.js';

/** Fixed wording only: Portal error text is never relayed, so a key echoed by a server cannot leak. */
function verificationError(err: unknown): string {
  if (!(err instanceof MagicSwordApiError)) return 'Could not reach the Portal for this profile.';
  if (err.isPlanGate) return 'This org needs the Enterprise plan to use MCP.';
  if (err.isAuthFailure) return 'The Portal rejected this key: it is missing, malformed, or revoked.';
  if (err.isScopeFailure) return 'This key lacks the scope needed to identify its org.';
  return `The Portal returned HTTP ${err.status} for this profile.`;
}

export const listOrgsTool = {
  name: 'list_orgs',
  title: 'List the MagicSword orgs this server can act on',
  description:
    'Lists the org profiles configured for this MagicSword MCP server, marks the default, and never shows API keys. ' +
    'Pass a profile name as the `org` argument of any other tool to choose which tenant it acts on. ' +
    'Set verify=true to look up each profile\'s real organization name and ID (one API call per profile).',
  strictInput: true,
  inputSchema: {
    verify: z.boolean().optional().describe('Call the API for each profile to confirm its key and org'),
  },
  async handler({ verify }: { verify?: boolean }, { registry }: { registry: ProfileRegistry }): Promise<ToolResultContent> {
    const listed = registry.list();
    if (!listed.ok) return textError(`MagicSword config error: ${listed.error}`);
    const summaries = listed.profiles;
    const rows = await Promise.all(summaries.map(async (summary) => {
      const row: Record<string, unknown> = {
        name: summary.name,
        default: summary.isDefault,
        key_source: summary.keySource,
        ...(summary.baseUrl ? { base_url: summary.baseUrl } : {}),
        status: summary.error ? 'error' : 'configured',
        ...(summary.error ? { error: summary.error } : {}),
      };
      if (verify && !summary.error) {
        const resolved = registry.resolve(summary.name);
        if (!resolved.ok) return { ...row, status: 'error', error: resolved.error };
        try {
          const me = await resolved.client.me();
          return { ...row, status: 'verified', org: { id: me.org.id, name: me.org.name ?? null } };
        } catch (err) {
          return { ...row, status: 'error', error: verificationError(err) };
        }
      }
      return row;
    }));

    const lines = rows.map((row) => {
      const org = row.org as { id: string; name: string | null } | undefined;
      const parts = [
        `- ${row.name}${row.default ? ' (default)' : ''}`,
        org ? `${org.name ?? '(unnamed)'} (${org.id})` : null,
        `key: ${row.key_source}`,
        row.base_url && row.base_url !== DEFAULT_BASE_URL ? `portal: ${row.base_url}` : null,
        row.error ? `ERROR: ${row.error}` : null,
      ].filter(Boolean);
      return parts.join(' — ');
    });
    const defaultRow = rows.find((row) => row.default);
    const footer = defaultRow
      ? `Tools act on "${defaultRow.name}" when org is omitted.`
      : 'No default profile: pass org on every tool call.';
    return textOk(`${rows.length} MagicSword org profile${rows.length === 1 ? '' : 's'}:\n${lines.join('\n')}\n\n${footer}`, {
      profiles: rows,
      default_profile: defaultRow?.name ?? null,
    });
  },
};
