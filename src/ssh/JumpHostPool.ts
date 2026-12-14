import type { Client, ClientChannel, ConnectConfig } from 'ssh2';
import type { ServerConfig } from '../config/schema';
import { attachKeyboardInteractive, type KeyboardInteractivePrompt } from './KeyboardInteractive';
import { getSsh2 } from './ssh2Loader';

/**
 * The connection to the jump host itself, as seen by the pool.
 *
 * Usually this is the handle returned by `buildSshConnectionHandleRecursive` for the jump
 * host: its `config` already carries an upstream `sock` when the jump host is itself behind
 * another bastion. Keeping the handle alive alongside the pooled client is what keeps that
 * upstream tunnel leased; disposing it when the client is evicted is what gives the refcount
 * back to the parent pool entry.
 */
export interface JumpUpstreamHandle {
  readonly config: ConnectConfig;
  /**
   * Server ids this handle depends on, including its own jump chain. Used to extend a
   * pooled client's eviction scope so editing an outer bastion also drops inner clients.
   */
  readonly chainIds?: readonly string[];
  dispose(): void;
}

export interface JumpTunnelOptions {
  /**
   * Builds a fresh connection handle for the jump host. Called **at most once per pooled
   * client**, and only when no live client exists for this jump host fingerprint.
   *
   * It is lazy on purpose: a cached jump client must not pay for a new upstream
   * `forwardOut()` on every target connection. Only the creation path builds the chain.
   */
  createUpstreamHandle?(): Promise<JumpUpstreamHandle>;
  /**
   * Direct ssh2 config for a jump host with no upstream chain. Production callers normally
   * use `createUpstreamHandle`; this exists for simple embedders and tests that already
   * hold a ready `ConnectConfig`.
   */
  connectConfig?: ConnectConfig;
  /** Answers keyboard-interactive rounds during this jump host's authentication. */
  keyboardInteractivePrompt?: KeyboardInteractivePrompt;
  /**
   * Server ids on the jump chain (`target -> jump2 -> jump1`), used by
   * {@link JumpHostPool.evictByServer} to drop every client that would use a changed server.
   */
  chainIds?: readonly string[];
}

/** How long a pooled jump client may stay idle after its last tunnel is released. */
export const JUMP_HOST_IDLE_TTL_MS = 5 * 60_000;

export interface JumpHostPoolOptions {
  /** Idle TTL override; tests use a shorter value and production keeps five minutes. */
  idleTtlMs?: number;
  /** Client constructor override. Production omits it and uses `ssh2`'s `Client`. */
  clientFactory?: () => Client;
}

/**
 * One independent forwarded channel on a shared jump client.
 *
 * The target connection owns this lease: its `SshConnectionHandle.dispose()` releases the
 * lease, which closes only this channel and decrements the pooled client's refcount. The
 * underlying jump `Client` is not ended here — other targets may still be riding it.
 */
export class JumpTunnelLease {
  private released = false;

  constructor(
    readonly channel: ClientChannel,
    private readonly onRelease: () => void,
    /**
     * Every server id this tunnel depends on, including the outer bastions of a multi-hop
     * chain. Target handles publish this upward so a hub can evict a target client when any
     * hop — not only its immediate jump host — is edited.
     */
    readonly chainIds: readonly string[] = []
  ) {}

  get isReleased(): boolean {
    return this.released;
  }

  release(): void {
    if (this.released) {
      return;
    }
    this.released = true;
    try {
      this.channel.close();
    } catch {
      try {
        this.channel.destroy();
      } catch {
        // The channel is already gone; releasing the refcount below is what matters.
      }
    }
    try {
      this.onRelease();
    } catch {
      // A pool whose entry was already evicted has nothing left to release.
    }
  }
}

interface PooledJumpHost {
  readonly key: string;
  readonly jumpHostId: string;
  readonly chainIds: ReadonlySet<string>;
  readonly client: Client;
  readonly upstreamHandle: JumpUpstreamHandle;
  refCount: number;
  idleTimer: ReturnType<typeof setTimeout> | undefined;
  closed: boolean;
}

/**
 * The jump-host fingerprint from the implementation plan.
 *
 * Deliberately includes `jumpHostId`: two records with the same address/credentials but
 * different upstream chains are *not* interchangeable, because their `sock` is built through
 * different bastions. `privateKeyPath` is folded in because a key rotated in place is still
 * a different authentication context even though the path string may look unchanged.
 */
export function jumpHostFingerprint(server: ServerConfig): string {
  return JSON.stringify([
    server.id,
    server.host,
    server.port,
    server.username,
    server.authType,
    server.privateKeyPath ?? '',
    server.jumpHostId ?? '',
    server.keepAliveInterval
  ]);
}

/**
 * Shares one SSH `Client` per jump-host fingerprint across all target connections.
 *
 * Without this pool every `buildSshConnectionHandle()` call for a target behind the same
 * bastion paid a full TCP+KEX+auth handshake to that bastion. With it, the first call opens
 * the jump client and every later call only opens an independent `forwardOut()` channel.
 *
 * Lifetime rules:
 * - `lease.release()` decrements the refcount; at zero an unref'd five-minute idle timer
 *   ends the shared client.
 * - `error` / `close` / `end` on the client evicts it immediately, so the next request
 *   rebuilds instead of being handed a dead socket. Existing leases simply become dead
 *   channels; releasing them later is a no-op for the pool.
 * - `evictByServer()` is the configuration-change hook; `dispose()` is the plugin teardown
 *   hook.
 */
interface CreatingJumpHost {
  promise: Promise<PooledJumpHost>;
  readonly jumpHostId: string;
  readonly chainIds: Set<string>;
  evicted: boolean;
}

export class JumpHostPool {
  private readonly entries = new Map<string, PooledJumpHost>();
  /** Deduplicates concurrent `openTunnel()` calls for the same not-yet-connected host. */
  private readonly creating = new Map<string, CreatingJumpHost>();
  private readonly idleTtlMs: number;
  private readonly clientFactory: (() => Client) | undefined;
  private disposed = false;

  constructor(options: JumpHostPoolOptions = {}) {
    this.idleTtlMs = options.idleTtlMs ?? JUMP_HOST_IDLE_TTL_MS;
    this.clientFactory = options.clientFactory;
  }

  /** Number of live pooled jump clients; diagnostics and tests, not connection policy. */
  get size(): number {
    return this.entries.size;
  }

  /**
   * Open one forwarded channel for `targetHost:targetPort` through a shared jump client.
   *
   * The returned lease owns exactly that channel. If the shared client died between being
   * retrieved and `forwardOut()` completing, this retries once on a fresh client: that is the
   * "bastion silently dropped and reconnected" case, and rebuilding is the only way to make
   * the target connection succeed. A `forwardOut()` refusal from a live client (destination
   * port closed, administrative prohibition) is propagated without evicting the shared
   * client, because it says nothing about the bastion's health.
   */
  async openTunnel(
    jumpHost: ServerConfig,
    targetHost: string,
    targetPort: number,
    options: JumpTunnelOptions
  ): Promise<JumpTunnelLease> {
    if (this.disposed) {
      throw new Error('The jump host pool has been disposed.');
    }
    const key = jumpHostFingerprint(jumpHost);
    let lastError: unknown;

    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (this.disposed) {
        throw new Error('The jump host pool has been disposed.');
      }
      const entry = await this.acquireEntry(key, jumpHost, options);
      // Hold a reference across the in-flight `forwardOut()` so the idle timer cannot evict
      // the bastion while a tunnel open is still waiting for the peer's reply.
      entry.refCount += 1;
      this.clearIdleTimer(entry);
      try {
        const channel = await forwardOut(entry.client, targetHost, targetPort);
        if (entry.closed) {
          // The client went away while the forward request was in flight. Close the orphan
          // channel and retry on a rebuilt client rather than handing a dead socket on.
          this.releaseEntry(entry);
          lastError = new Error('The jump host connection closed while opening the tunnel.');
          try {
            channel.close();
          } catch {
            // Already closed with its parent.
          }
          continue;
        }
        return new JumpTunnelLease(channel, () => this.releaseEntry(entry), [...entry.chainIds]);
      } catch (error) {
        this.releaseEntry(entry);
        lastError = error;
        // A live client that refuses this destination is not broken. Only a client the pool
        // already dropped (error/close/end) justifies rebuilding and trying once more.
        if (!entry.closed && this.entries.get(key) === entry) {
          throw error;
        }
      }
    }

    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }

  /**
   * Drop every pooled jump client that depends on `serverId`.
   *
   * Called when a server record is saved or deleted. Matching against `chainIds` (not just
   * the immediate jump host id) means editing an outer bastion also drops the inner clients
   * whose tunnel socket rides through it, instead of leaving them to fail one by one.
   */
  evictByServer(serverId: string): void {
    for (const entry of [...this.entries.values()]) {
      if (entry.jumpHostId === serverId || entry.chainIds.has(serverId)) {
        this.evictEntry(entry);
      }
    }
    for (const record of this.creating.values()) {
      if (record.jumpHostId === serverId || record.chainIds.has(serverId)) {
        record.evicted = true;
      }
    }
  }

  /** End every shared jump client and stop accepting new tunnels. Idempotent. */
  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    for (const entry of [...this.entries.values()]) {
      this.evictEntry(entry);
    }
    this.entries.clear();
    // In-flight creations observe `disposed` after their handshake settles and clean
    // themselves up there; there is no socket to close synchronously before that.
  }

  private async acquireEntry(
    key: string,
    jumpHost: ServerConfig,
    options: JumpTunnelOptions
  ): Promise<PooledJumpHost> {
    const existing = this.entries.get(key);
    if (existing !== undefined) {
      if (!existing.closed) {
        return existing;
      }
      this.entries.delete(key);
    }
    const inFlight = this.creating.get(key);
    if (inFlight !== undefined && !inFlight.evicted) {
      return await inFlight.promise;
    }
    const chainIds = new Set([
      ...(options.chainIds ?? []),
      jumpHost.id,
      ...(jumpHost.jumpHostId ? [jumpHost.jumpHostId] : [])
    ]);
    const record: CreatingJumpHost = {
      promise: Promise.resolve(undefined as unknown as PooledJumpHost),
      jumpHostId: jumpHost.id,
      chainIds,
      evicted: false
    };
    const creation = this.createEntry(key, jumpHost, options, record);
    record.promise = creation;
    this.creating.set(key, record);
    try {
      return await creation;
    } finally {
      if (this.creating.get(key) === record) {
        this.creating.delete(key);
      }
    }
  }

  private async createEntry(
    key: string,
    jumpHost: ServerConfig,
    options: JumpTunnelOptions,
    record: CreatingJumpHost
  ): Promise<PooledJumpHost> {
    if (this.disposed) {
      throw new Error('The jump host pool has been disposed.');
    }
    const upstreamHandle = await resolveUpstreamHandle(options);
    for (const id of upstreamHandle.chainIds ?? []) {
      record.chainIds.add(id);
    }
    if (this.disposed || record.evicted) {
      upstreamHandle.dispose();
      throw new Error(
        this.disposed
          ? 'The jump host pool has been disposed.'
          : 'The jump host connection was evicted while connecting.'
      );
    }
    let client: Client;
    try {
      client = this.clientFactory === undefined ? new (await getSsh2()).Client() : this.clientFactory();
    } catch (error) {
      upstreamHandle.dispose();
      throw error;
    }
    if (this.disposed || record.evicted) {
      try {
        client.end();
      } catch {}
      upstreamHandle.dispose();
      throw new Error(
        this.disposed
          ? 'The jump host pool has been disposed.'
          : 'The jump host connection was evicted while connecting.'
      );
    }

    const entry: PooledJumpHost = {
      key,
      jumpHostId: jumpHost.id,
      chainIds: new Set([
        ...(options.chainIds ?? []),
        ...(upstreamHandle.chainIds ?? []),
        jumpHost.id
      ]),
      client,
      upstreamHandle,
      refCount: 0,
      idleTimer: undefined,
      closed: false
    };
    const evict = (): void => this.evictEntry(entry);

    try {
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const detach = (event: string, listener: (...args: unknown[]) => void): void => {
          const target = client as unknown as {
            off?: (ev: string, fn: (...args: unknown[]) => void) => void;
            removeListener?: (ev: string, fn: (...args: unknown[]) => void) => void;
          };
          if (typeof target.off === 'function') target.off(event, listener);
          else if (typeof target.removeListener === 'function') target.removeListener(event, listener);
        };
        const cleanup = (): void => {
          detach('ready', ready);
          detach('error', fail);
          detach('close', onClose);
          detach('end', onClose);
        };
        const ready = (): void => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve();
        };
        const fail = (error: unknown): void => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(error instanceof Error ? error : new Error(String(error)));
        };
        const onClose = (): void => fail(new Error('Jump host connection closed before becoming ready.'));
        client.once('ready', ready);
        client.once('error', fail);
        client.once('close', onClose);
        client.once('end', onClose);
        // Permanent listeners registered after `once` handlers so an auth error delivers its
        // original error to `fail` before `evict` calls `client.end()` and emits `end`.
        client.on('error', evict);
        client.on('close', evict);
        client.on('end', evict);
        attachKeyboardInteractive(client, options.keyboardInteractivePrompt, fail);
        client.connect(upstreamHandle.config);
      });
    } catch (error) {
      // Authentication failure or a failed handshake must not leave a half-open client in
      // the pool. This also releases the upstream tunnel lease immediately.
      this.evictEntry(entry);
      throw error;
    }

    if (this.disposed || entry.closed || record.evicted) {
      this.evictEntry(entry);
      throw new Error(
        this.disposed
          ? 'The jump host pool has been disposed.'
          : record.evicted
            ? 'The jump host connection was evicted while connecting.'
            : 'The jump host connection closed before it could be shared.'
      );
    }

    // Insert only after `ready`: readers never observe a connecting client, and the
    // `creating` promise above is what concurrent callers wait on instead.
    this.entries.set(key, entry);
    return entry;
  }

  private releaseEntry(entry: PooledJumpHost): void {
    if (entry.closed) {
      return;
    }
    entry.refCount = Math.max(0, entry.refCount - 1);
    if (entry.refCount > 0) {
      return;
    }
    this.startIdleTimer(entry);
  }

  private startIdleTimer(entry: PooledJumpHost): void {
    this.clearIdleTimer(entry);
    const timer = setTimeout(() => {
      entry.idleTimer = undefined;
      this.evictEntry(entry);
    }, this.idleTtlMs);
    // Never keep the dsh host alive just because a bastion may be reused later.
    (timer as unknown as { unref?: () => void }).unref?.();
    entry.idleTimer = timer;
  }

  private clearIdleTimer(entry: PooledJumpHost): void {
    if (entry.idleTimer === undefined) {
      return;
    }
    clearTimeout(entry.idleTimer);
    entry.idleTimer = undefined;
  }

  private evictEntry(entry: PooledJumpHost): void {
    if (entry.closed) {
      return;
    }
    entry.closed = true;
    this.clearIdleTimer(entry);
    if (this.entries.get(entry.key) === entry) {
      this.entries.delete(entry.key);
    }
    try {
      entry.client.end();
    } catch {
      // The socket may already be gone; the upstream lease still has to be returned.
    }
    try {
      entry.upstreamHandle.dispose();
    } catch {
      // Teardown must never turn one dead tunnel into an uncaught event-listener throw.
    }
  }
}

function forwardOut(client: Client, targetHost: string, targetPort: number): Promise<ClientChannel> {
  return new Promise<ClientChannel>((resolve, reject) => {
    client.forwardOut('127.0.0.1', 0, targetHost, targetPort, (error, channel) => {
      if (error) {
        reject(error);
        return;
      }
      resolve(channel);
    });
  });
}

async function resolveUpstreamHandle(options: JumpTunnelOptions): Promise<JumpUpstreamHandle> {
  if (options.createUpstreamHandle !== undefined) {
    return await options.createUpstreamHandle();
  }
  if (options.connectConfig !== undefined) {
    return { config: options.connectConfig, dispose: () => undefined };
  }
  throw new Error('JumpTunnelOptions requires createUpstreamHandle or connectConfig.');
}
