import { MagicSwordClient } from './client.js';
import { ConfigFileError, loadProfiles, type MagicSwordProfiles, type ResolvedProfile } from './config.js';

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
 * (or a rotated key) takes effect without restarting the MCP client. Two kinds of reload failure
 * are handled differently:
 * - the file cannot be read or parsed (for example mid-edit): keep serving the last good config,
 *   rather than falling back to whatever the environment alone provides;
 * - the file is valid but leaves no usable config (the last profile was removed, a default names a
 *   missing profile): fail every call closed until it is fixed, so removing a key revokes it.
 */
export class ProfileRegistry {
  private current: MagicSwordProfiles;
  private failure: string | undefined;
  private readonly clients = new Map<string, MagicSwordClient>();

  constructor(
    initial: MagicSwordProfiles,
    private readonly userAgent: string,
    private readonly load: () => MagicSwordProfiles = () => loadProfiles({ strict: true }),
  ) {
    this.current = initial;
  }

  private refresh(): { ok: true; loaded: MagicSwordProfiles } | { ok: false; error: string } {
    try {
      let loaded = this.load();
      if (loaded.defaultIsImplicit && loaded.defaultProfile !== this.current.defaultProfile) {
        // An inferred default is only adopted at startup. A live edit that leaves just the legacy key
        // keeps the previous "name an org" rule until a default is set or the client restarts.
        loaded = { ...loaded, defaultProfile: undefined, defaultIsImplicit: false };
      }
      if (this.current.fileFound && !loaded.fileFound) {
        // The config file was deleted. Revoke its profiles rather than quietly falling back to
        // MAGICSWORD_API_KEY, which could send org-omitted calls to a different tenant.
        throw new Error('The MagicSword config file was removed. Restore it, or restart the MCP client to use only MAGICSWORD_API_KEY.');
      }
      this.current = loaded;
      this.failure = undefined;
      this.pruneClients(loaded);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (err instanceof ConfigFileError) {
        process.stderr.write(`magicsword-mcp: keeping the previous config; ${message}\n`);
      } else {
        this.failure = message;
        this.clients.clear();
        process.stderr.write(`magicsword-mcp: config has no usable profiles; failing calls until fixed: ${message}\n`);
      }
    }
    return this.failure ? { ok: false, error: this.failure } : { ok: true, loaded: this.current };
  }

  /** Profile names and default as of the last load, for tool descriptions at startup. */
  snapshot(): { names: string[]; defaultProfile?: string } {
    return { names: [...this.current.profiles.keys()], defaultProfile: this.current.defaultProfile };
  }

  list(): { ok: true; profiles: ProfileSummary[] } | { ok: false; error: string } {
    const state = this.refresh();
    if (!state.ok) return state;
    const { loaded } = state;
    return {
      ok: true,
      profiles: [...loaded.profiles.values()].map((p) => ({
        name: p.name,
        isDefault: p.name === loaded.defaultProfile,
        keySource: p.keySource,
        ...(p.ok ? { baseUrl: p.baseUrl } : { error: p.error }),
      })),
    };
  }

  resolve(requested: string | undefined): ProfileResolution {
    const state = this.refresh();
    if (!state.ok) return { ok: false, error: `MagicSword config error: ${state.error}` };
    const { loaded } = state;
    const names = [...loaded.profiles.keys()];
    const multiOrg = names.length > 1;
    // An explicit but blank org is a mistake, never a request for the default tenant.
    if (requested !== undefined && !requested.trim()) {
      return { ok: false, error: `org is blank. Pass one of: ${names.join(', ')}, or omit org to use the default.` };
    }
    const name = requested?.trim().toLowerCase() ?? loaded.defaultProfile;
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

  private static cacheKey(profile: Extract<ResolvedProfile, { ok: true }>, loaded: MagicSwordProfiles): string {
    return [profile.name, profile.apiKey, profile.baseUrl, loaded.requestTimeoutMs, loaded.responseMaxBytes, loaded.getRetries].join('\0');
  }

  /** Drop clients for removed profiles or old keys so revoked keys are not kept in memory. */
  private pruneClients(loaded: MagicSwordProfiles): void {
    const live = new Set<string>();
    for (const profile of loaded.profiles.values()) if (profile.ok) live.add(ProfileRegistry.cacheKey(profile, loaded));
    for (const key of this.clients.keys()) if (!live.has(key)) this.clients.delete(key);
  }

  private clientFor(profile: Extract<ResolvedProfile, { ok: true }>, loaded: MagicSwordProfiles): MagicSwordClient {
    const cacheKey = ProfileRegistry.cacheKey(profile, loaded);
    let client = this.clients.get(cacheKey);
    if (!client) {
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
