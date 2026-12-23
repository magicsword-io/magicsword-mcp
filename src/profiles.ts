import { MagicSwordClient } from './client.js';
import { loadProfiles, type MagicSwordProfiles, type ResolvedProfile } from './config.js';

export type ProfileResolution =
  | { ok: true; profile: string; client: MagicSwordClient; multiOrg: boolean }
  | { ok: false; error: string };

export interface ProfileSummary {
  name: string;
  isDefault: boolean;
  keySource: string;
  baseUrl?: string;
  error?: string;
}

/**
 * Hands each tool call the client for the org profile it names.
 *
 * The config is re-read on every call so a profile added with `magicsword-mcp configure --profile`
 * (or a rotated key) takes effect without restarting the MCP client. If a re-read fails, the last
 * good config keeps serving and the problem is logged to stderr.
 */
export class ProfileRegistry {
  private current: MagicSwordProfiles;
  private readonly clients = new Map<string, MagicSwordClient>();

  constructor(
    initial: MagicSwordProfiles,
    private readonly userAgent: string,
    private readonly load: () => MagicSwordProfiles = loadProfiles,
  ) {
    this.current = initial;
  }

  private refresh(): MagicSwordProfiles {
    try {
      this.current = this.load();
    } catch (err) {
      process.stderr.write(`magicsword-mcp: keeping the previous config; reload failed: ${err instanceof Error ? err.message : String(err)}\n`);
    }
    return this.current;
  }

  /** Profile names and default as of the last load, for tool descriptions at startup. */
  snapshot(): { names: string[]; defaultProfile?: string } {
    return { names: [...this.current.profiles.keys()], defaultProfile: this.current.defaultProfile };
  }

  list(): ProfileSummary[] {
    const loaded = this.refresh();
    return [...loaded.profiles.values()].map((p) => ({
      name: p.name,
      isDefault: p.name === loaded.defaultProfile,
      keySource: p.keySource,
      ...(p.ok ? { baseUrl: p.baseUrl } : { error: p.error }),
    }));
  }

  resolve(requested: string | undefined): ProfileResolution {
    const loaded = this.refresh();
    const names = [...loaded.profiles.keys()];
    const multiOrg = names.length > 1;
    const name = requested?.trim().toLowerCase() || loaded.defaultProfile;
    if (!name) {
      return {
        ok: false,
        error: `Several MagicSword orgs are configured and none is the default. Pass org as one of: ${names.join(', ')}. ` +
          'Call list_orgs to see them.',
      };
    }
    const profile = loaded.profiles.get(name);
    if (!profile) {
      return {
        ok: false,
        error: `Unknown MagicSword org profile ${JSON.stringify(name.slice(0, 64))}. Configured profiles: ${names.join(', ')}. ` +
          'Pass a profile name from list_orgs, not an organization ID.',
      };
    }
    if (!profile.ok) return { ok: false, error: profile.error };
    return { ok: true, profile: name, client: this.clientFor(profile, loaded), multiOrg };
  }

  private clientFor(profile: Extract<ResolvedProfile, { ok: true }>, loaded: MagicSwordProfiles): MagicSwordClient {
    const cacheKey = [profile.name, profile.apiKey, profile.baseUrl, loaded.requestTimeoutMs, loaded.responseMaxBytes, loaded.getRetries].join('\0');
    let client = this.clients.get(cacheKey);
    if (!client) {
      // Drop clients for an older key or URL of this profile so a rotated key is not kept in memory.
      for (const key of this.clients.keys()) if (key.startsWith(`${profile.name}\0`)) this.clients.delete(key);
      client = new MagicSwordClient({
        apiKey: profile.apiKey,
        baseUrl: profile.baseUrl,
        userAgent: this.userAgent,
        requestTimeoutMs: loaded.requestTimeoutMs,
        responseMaxBytes: loaded.responseMaxBytes,
        getRetries: loaded.getRetries,
      });
      this.clients.set(cacheKey, client);
    }
    return client;
  }
}
