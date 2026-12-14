import type { Thenable } from '../core/ports';
import { parseServerConfig, parseServerConfigList, type ServerConfig } from './schema';

const SERVERS_KEY = 'sshManager.servers';
const PASSWORD_PREFIX = 'sshManager.password.';
const PASSPHRASE_PREFIX = 'sshManager.passphrase.';

/**
 * Stable default reference for "no server list stored yet".
 *
 * `globalState.get(key, [])` allocates a fresh array on every call, which would defeat the
 * reference-identity cache below for an untouched profile. One frozen sentinel keeps that
 * case a cache hit too.
 */
const EMPTY_SERVERS: readonly ServerConfig[] = Object.freeze([]);

export interface ExtensionMemento {
  get<T>(key: string, defaultValue: T): T;
  update(key: string, value: unknown): Thenable<void>;
}

export interface SecretStore {
  get(key: string): Thenable<string | undefined>;
  store(key: string, value: string): Thenable<void>;
  delete(key: string): Thenable<void>;
}

export class ConfigManager {
  /**
   * Reference-identity cache. `globalState.get(SERVERS_KEY)` returns the same array object
   * until a write replaces it (the DSH state store JSON-round-trips on `put`), so comparing
   * the array reference is enough to know the parsed list is still current. This removes a
   * zod parse of every record and two `JSON.stringify()` calls from every `listServers()`
   * hit — `getServer()` and jump-host resolution call it several times per command.
   */
  private cachedRaw: unknown;
  private cachedRawLength: number | undefined;
  private cachedServers: ServerConfig[] | undefined;
  private cachedById: Map<string, ServerConfig> | undefined;

  constructor(
    private readonly globalState: ExtensionMemento,
    private readonly secrets: SecretStore
  ) {}

  async listServers(): Promise<ServerConfig[]> {
    const raw = this.readRawServers();
    const { servers } = await this.resolveServers(raw);
    // A fresh top-level array: callers may sort/filter/push the result without touching the
    // cache. Elements are frozen by `storeCache`, so they cannot be edited in place either.
    return [...servers];
  }

  async getServer(id: string): Promise<ServerConfig | undefined> {
    const raw = this.readRawServers();
    // Resolve from the local snapshot returned by `resolveServers`, not mutable `this.cachedById`
    // which a concurrent `saveServer`/`deleteServer` could invalidate across the await.
    const { byId } = await this.resolveServers(raw);
    return byId.get(id);
  }

  async findJumpHostReferences(id: string): Promise<ServerConfig[]> {
    return (await this.listServers()).filter((server) => server.jumpHostId === id);
  }

  async saveServer(server: ServerConfig, password?: string, passphrase?: string): Promise<void> {
    const parsed = parseServerConfig(server);
    const servers = await this.listServers();
    const next = [...servers.filter((entry) => entry.id !== parsed.id), parsed].sort((a, b) =>
      a.label.localeCompare(b.label)
    );
    await this.globalState.update(SERVERS_KEY, next);
    // The memento is allowed to store a clone, so never trust the previous reference after a
    // write. Invalidate explicitly instead of waiting for identity comparison to notice.
    this.invalidateCache();
    if (password !== undefined) {
      await this.secrets.store(this.passwordKey(parsed.id), password);
    }
    if (passphrase !== undefined) {
      await this.secrets.store(this.passphraseKey(parsed.id), passphrase);
    }
  }

  async deleteServer(id: string): Promise<void> {
    const servers = await this.listServers();
    await this.globalState.update(
      SERVERS_KEY,
      servers.filter((server) => server.id !== id)
    );
    this.invalidateCache();
    await this.secrets.delete(this.passwordKey(id));
    await this.secrets.delete(this.passphraseKey(id));
  }

  private readRawServers(): unknown {
    return this.globalState.get<unknown>(SERVERS_KEY, EMPTY_SERVERS);
  }

  /**
   * Recompute the parsed list and index only when the stored raw reference changed. Also
   * guards the test/double case where `get()` keeps returning the same array and a caller
   * pushes into it in place: a length change still forces a re-read.
   */
  private async resolveServers(
    raw: unknown
  ): Promise<{ servers: ServerConfig[]; byId: ReadonlyMap<string, ServerConfig> }> {
    const cached = this.matchingCache(raw);
    if (cached !== undefined) return cached;

    const servers = parseServerConfigList(raw);
    // Persist the canonical shape (e.g. a backfilled encoding) only when every
    // raw record survived migration. Writing only on an actual change avoids an
    // update on every list call. If any entry was dropped (corrupt, or written
    // by a newer version), leave the raw data on disk: a read must never
    // permanently delete a server record.
    const losslessMigration = Array.isArray(raw) && servers.length === raw.length;
    if (losslessMigration && JSON.stringify(servers) !== JSON.stringify(raw)) {
      await this.globalState.update(SERVERS_KEY, servers);
      // The memento may keep the exact array we wrote (tests) or a clone (DSH state
      // store); caching the written value keeps the former a hit, while the latter
      // simply re-parses once on the next read.
      return this.storeCache(servers, servers);
    }
    return this.storeCache(raw, servers);
  }

  private matchingCache(
    raw: unknown
  ): { servers: ServerConfig[]; byId: ReadonlyMap<string, ServerConfig> } | undefined {
    if (this.cachedServers === undefined || this.cachedById === undefined || raw !== this.cachedRaw) {
      return undefined;
    }
    if (
      Array.isArray(raw) &&
      this.cachedRawLength !== undefined &&
      raw.length !== this.cachedRawLength
    ) {
      return undefined;
    }
    return { servers: this.cachedServers, byId: this.cachedById };
  }

  private storeCache(
    raw: unknown,
    servers: ServerConfig[]
  ): { servers: ServerConfig[]; byId: ReadonlyMap<string, ServerConfig> } {
    // Freezing the cached elements (not just returning copies of the array) is what stops a
    // caller from editing `(await listServers())[0].host` and silently corrupting every later
    // read. All in-repo consumers spread the record before changing it.
    const cached = servers.map((server) => Object.freeze(server) as ServerConfig);
    const byId = new Map(cached.map((server) => [server.id, server]));
    this.cachedRaw = raw;
    this.cachedRawLength = Array.isArray(raw) ? raw.length : undefined;
    this.cachedServers = cached;
    this.cachedById = byId;
    return { servers: cached, byId };
  }

  private invalidateCache(): void {
    this.cachedRaw = undefined;
    this.cachedRawLength = undefined;
    this.cachedServers = undefined;
    this.cachedById = undefined;
  }

  async getPassword(id: string): Promise<string | undefined> {
    return this.secrets.get(this.passwordKey(id));
  }

  async getPassphrase(id: string): Promise<string | undefined> {
    return this.secrets.get(this.passphraseKey(id));
  }

  passwordKey(id: string): string {
    return `${PASSWORD_PREFIX}${id}`;
  }

  passphraseKey(id: string): string {
    return `${PASSPHRASE_PREFIX}${id}`;
  }
}
