import type { Client } from 'ssh2';
import type { ServerConfig } from '../config/schema';
import { attachKeyboardInteractive, type KeyboardInteractivePrompt } from './KeyboardInteractive';
import {
  buildSshConnectionHandle,
  type HostKeyVerifier,
  type SshConnectionHandle,
  type SshConnectionProvider,
  type SshConnectOptions
} from './SshConnectionConfig';
import { getSsh2 } from './ssh2Loader';

/**
 * How long a pooled background connection may sit unused before it is closed. Long enough
 * to cover the pauses in a conversation with an agent, short enough that an abandoned chat
 * does not hold a server-side session all day.
 */
export const SSH_CONNECTION_IDLE_TTL_MS = 5 * 60_000;

/**
 * How many `exec` channels may be open on one pooled connection at once. OpenSSH's
 * `MaxSessions` defaults to 10; staying below it leaves room for the SFTP subsystem channel
 * and any forwarding channels a server may already hold while still letting an agent fan out.
 */
export const MAX_CONCURRENT_CHANNELS = 8;

/**
 * Background connections have no UI watching them, so a hung handshake must fail faster
 * than ssh2's 20 s default, and a NAT-dropped socket should be noticed after two
 * unanswered keepalives instead of three.
 */
export const BACKGROUND_READY_TIMEOUT_MS = 10_000;
export const BACKGROUND_KEEPALIVE_COUNT_MAX = 2;

/**
 * The configuration fields that make two `ServerConfig` records *not* interchangeable.
 *
 * `keepAliveInterval` changes how a live socket is watched, `privateKeyPath` changes the
 * authentication material (and is kept even though the file contents are not read here),
 * and `jumpHostId` changes the whole transport path. A change in any of them must rebuild
 * the connection instead of silently reusing one built for the old configuration.
 */
export function sshConnectionFingerprint(server: ServerConfig): string {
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

interface ChannelWaiter {
  resolve: (release: () => void) => void;
  reject: (error: Error) => void;
  signal: AbortSignal | undefined;
  onAbort: (() => void) | undefined;
}

/**
 * FIFO counting semaphore for channels on one connection.
 *
 * `ssh2` happily opens channel after channel until the server's `MaxSessions` rejects the
 * excess, and that rejection surfaces as a per-command failure the caller cannot retry
 * safely. Queueing locally turns the excess into a wait instead. The queue is abortable so
 * a command that times out or is cancelled while waiting leaves immediately: otherwise its
 * slot would be handed to a command whose promise nobody is listening to any more.
 */
class ChannelSemaphore {
  private active = 0;
  private readonly waiters: ChannelWaiter[] = [];

  constructor(private readonly limit: number) {}

  acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) {
      return Promise.reject(abortReason(signal));
    }
    if (this.active < this.limit) {
      this.active += 1;
      return Promise.resolve(this.slot());
    }

    return new Promise<() => void>((resolve, reject) => {
      const waiter: ChannelWaiter = { resolve, reject, signal, onAbort: undefined };
      if (signal) {
        waiter.onAbort = () => {
          if (this.remove(waiter)) {
            reject(abortReason(signal));
          }
        };
        signal.addEventListener('abort', waiter.onAbort, { once: true });
      }
      this.waiters.push(waiter);
    });
  }

  /** Rejects every queued acquire; called when the underlying connection dies. */
  failAll(error: Error): void {
    while (this.waiters.length > 0) {
      const waiter = this.waiters.shift()!;
      this.cleanup(waiter);
      waiter.reject(error);
    }
  }

  private slot(): () => void {
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      this.release();
    };
  }

  private release(): void {
    const next = this.waiters.shift();
    if (!next) {
      this.active = Math.max(0, this.active - 1);
      return;
    }
    // Hand the slot straight to the next waiter without dropping the count, so FIFO order
    // is preserved even while the previous command's stream is still closing.
    this.cleanup(next);
    next.resolve(this.slot());
  }

  private remove(waiter: ChannelWaiter): boolean {
    const index = this.waiters.indexOf(waiter);
    if (index === -1) {
      return false;
    }
    this.waiters.splice(index, 1);
    this.cleanup(waiter);
    return true;
  }

  private cleanup(waiter: ChannelWaiter): void {
    if (waiter.onAbort && waiter.signal) {
      waiter.signal.removeEventListener('abort', waiter.onAbort);
      waiter.onAbort = undefined;
    }
  }
}

function abortReason(signal: AbortSignal): Error {
  const reason = (signal as { reason?: unknown }).reason;
  return reason instanceof Error ? reason : new Error('Remote command was aborted.');
}

interface HubEntry {
  readonly key: string;
  readonly serverId: string;
  readonly fingerprint: string;
  chainIds: ReadonlySet<string>;
  readonly channels: ChannelSemaphore;
  ready: Promise<Client>;
  client: Client | undefined;
  handle: SshConnectionHandle | undefined;
  /** Leases holding (or queued for) this connection. */
  refCount: number;
  idleTimer: ReturnType<typeof setTimeout> | undefined;
  connected: boolean;
  closed: boolean;
  /** True when a newer fingerprint superseded this entry; close it once its leases drain. */
  stale: boolean;
}

/**
 * One reference on a shared background `Client`.
 *
 * The lease does **not** own the TCP/SSH connection: `release()` only returns this
 * reference to {@link SshConnectionHub}. The hub keeps the client for the idle TTL, closes
 * it when the reference count reaches zero and the TTL expires, or immediately when
 * `evict()` is called (a half-dead socket before a retry).
 *
 * `acquireChannel()` is the per-connection concurrency gate. Callers must release the
 * returned slot exactly once; the returned release function is idempotent.
 */
export class SshClientLease {
  private released = false;
  private evicted = false;

  constructor(
    readonly client: Client,
    /** True when this lease borrowed an existing pooled connection rather than opening one. */
    readonly reused: boolean,
    readonly connectionKey: string,
    private readonly channels: ChannelSemaphore,
    private readonly onRelease: () => void,
    private readonly onEvict: () => void,
    private readonly isConnectionClosed: () => boolean
  ) {}

  get isReleased(): boolean {
    return this.released;
  }

  /**
   * Waits for a free channel slot. A released/closed lease never resolves a new slot: the
   * caller would otherwise open a channel on a connection it no longer has a reference to.
   */
  acquireChannel(signal?: AbortSignal): Promise<() => void> {
    if (this.released || this.evicted || this.isConnectionClosed()) {
      return Promise.reject(new Error('SSH connection closed before a channel could be opened.'));
    }
    return this.channels.acquire(signal);
  }

  /** Drops a half-dead connection from the hub so a retry cannot pick up the same client. */
  evict(): void {
    if (this.evicted) {
      return;
    }
    this.evicted = true;
    this.onEvict();
  }

  release(): void {
    if (this.released) {
      return;
    }
    this.released = true;
    this.onRelease();
  }
}

export interface SshConnectionHubOptions {
  /** Idle TTL override; tests use a shorter value and production keeps five minutes. */
  idleTtlMs?: number;
  /** Client constructor override. Production omits it and uses `ssh2`'s `Client`. */
  clientFactory?: () => Client;
  /** Handshake deadline override for every connection this hub opens. */
  readyTimeout?: number;
  /** Keepalive count override for every connection this hub opens. */
  keepaliveCountMax?: number;
}

/**
 * Shares one SSH `Client` per `serverId + configuration fingerprint` between the agent's
 * command executor and its SFTP sessions.
 *
 * Before this hub existed, `RemoteCommandExecutor` and `SftpAgentService` each kept their
 * own five-minute pool, so a background server paid two full TCP/KEX/auth handshakes and
 * held two server-side sessions. The hub is deliberately **not** used by the interactive
 * panel (`SshSession`): a user closing a terminal tab must never tear down an agent command.
 *
 * Lifetime rules:
 * - `lease.release()` decrements the reference count; at zero an unref'd five-minute idle
 *   timer ends the client.
 * - `error` / `close` / `end` on the client evicts it immediately, so the next request
 *   rebuilds instead of being handed a dead socket.
 * - A configuration fingerprint change marks the old entry stale: idle entries are evicted
 *   immediately, and an entry still in use is closed as soon as its last lease returns.
 * - `evictByServer()` is the explicit configuration-change hook; `dispose()` is the plugin
 *   teardown hook.
 */
export class SshConnectionHub {
  private readonly entries = new Map<string, HubEntry>();
  private readonly idleTtlMs: number;
  private readonly clientFactory: (() => Client) | undefined;
  private readonly readyTimeout: number;
  private readonly keepaliveCountMax: number;
  private disposed = false;

  constructor(
    private readonly provider: SshConnectionProvider,
    private readonly hostKeyVerifier: HostKeyVerifier,
    options: SshConnectionHubOptions = {}
  ) {
    this.idleTtlMs = options.idleTtlMs ?? SSH_CONNECTION_IDLE_TTL_MS;
    this.clientFactory = options.clientFactory;
    this.readyTimeout = options.readyTimeout ?? BACKGROUND_READY_TIMEOUT_MS;
    this.keepaliveCountMax = options.keepaliveCountMax ?? BACKGROUND_KEEPALIVE_COUNT_MAX;
  }

  /** Number of live pooled clients; diagnostics and tests, not connection policy. */
  get size(): number {
    return this.entries.size;
  }

  /**
   * Take one reference on the shared client for `server`, opening it on first use.
   *
   * `options.keyboardInteractivePrompt` is passed to both the target handshake and (through
   * `buildSshConnectionHandle`) any jump-host handshake that has to be built. Host key
   * verification is never bypassed: the hub always goes through
   * `buildSshConnectionHandle` with the verifier it was constructed with.
   */
  async acquire(server: ServerConfig, options: SshConnectOptions = {}): Promise<SshClientLease> {
    if (this.disposed) {
      throw new Error('The SSH connection hub has been disposed.');
    }

    const fingerprint = sshConnectionFingerprint(server);
    const key = `${server.id}\u0000${fingerprint}`;
    // A changed fingerprint means the old client was built from a different host,
    // credential or keepalive policy. Do not wait five minutes to stop using it, even if
    // the configuration flips back and forth between two records.
    this.markStaleEntries(server.id, key);
    let entry = this.entries.get(key);
    const reused = entry !== undefined && !entry.closed && entry.connected;
    if (entry === undefined || entry.closed) {
      entry = this.openEntry(server, key, fingerprint, options);
      this.entries.set(key, entry);
    }

    entry.refCount += 1;
    this.clearIdleTimer(entry);
    try {
      const client = await entry.ready;
      if (this.disposed || entry.closed) {
        throw new Error('The SSH connection closed before a lease could be handed out.');
      }
      const lease = new SshClientLease(
        client,
        reused,
        key,
        entry.channels,
        () => this.releaseEntry(entry!),
        () => this.evictEntry(entry!),
        () => entry!.closed
      );
      return lease;
    } catch (error) {
      this.releaseEntry(entry);
      throw error;
    }
  }

  /**
   * Drop every pooled connection that depends on `serverId`, including clients whose jump
   * chain rides through it. Called when a server record is saved or deleted.
   */
  evictByServer(serverId: string): void {
    for (const entry of [...this.entries.values()]) {
      if (entry.serverId === serverId || entry.chainIds.has(serverId)) {
        this.evictEntry(entry);
      }
    }
  }

  /** End every shared client and stop accepting new leases. Idempotent. */
  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    for (const entry of [...this.entries.values()]) {
      this.evictEntry(entry);
    }
    this.entries.clear();
  }

  private openEntry(
    server: ServerConfig,
    key: string,
    fingerprint: string,
    options: SshConnectOptions
  ): HubEntry {
    const entry: HubEntry = {
      key,
      serverId: server.id,
      fingerprint,
      chainIds: new Set<string>(server.jumpHostId ? [server.jumpHostId] : []),
      channels: new ChannelSemaphore(MAX_CONCURRENT_CHANNELS),
      ready: Promise.resolve(undefined as unknown as Client),
      client: undefined,
      handle: undefined,
      refCount: 0,
      idleTimer: undefined,
      connected: false,
      closed: false,
      stale: false
    };

    entry.ready = this.openConnection(entry, server, options);
    // `acquire` awaits and rethrows. This handler only keeps Node from reporting an
    // unhandled rejection if every acquirer was itself already gone (timeout/dispose).
    entry.ready.catch(() => undefined);
    return entry;
  }

  private async openConnection(
    entry: HubEntry,
    server: ServerConfig,
    options: SshConnectOptions
  ): Promise<Client> {
    const handle = await buildSshConnectionHandle(server, this.provider, this.hostKeyVerifier, {
      readyTimeout: options.readyTimeout ?? this.readyTimeout,
      keepaliveCountMax: options.keepaliveCountMax ?? this.keepaliveCountMax,
      ...(options.keyboardInteractivePrompt === undefined
        ? {}
        : { keyboardInteractivePrompt: options.keyboardInteractivePrompt }),
      ...(options.jumpHostPool === undefined ? {} : { jumpHostPool: options.jumpHostPool })
    });
    if (this.disposed || entry.closed) {
      handle.dispose();
      throw new Error('The SSH connection hub was disposed while the connection was being built.');
    }
    entry.handle = handle;
    entry.chainIds = new Set([...entry.chainIds, ...(handle.chainIds ?? [])]);

    let client: Client;
    try {
      client = this.clientFactory === undefined ? new (await getSsh2()).Client() : this.clientFactory();
    } catch (error) {
      handle.dispose();
      this.evictEntry(entry);
      throw error;
    }
    if (this.disposed || entry.closed) {
      try {
        client.end();
      } catch {}
      handle.dispose();
      this.evictEntry(entry);
      throw new Error('The SSH connection hub was disposed while the connection was being built.');
    }
    entry.client = client;
    // Every in-flight command attaches its own error/close listeners, so the default
    // ceiling of 10 would warn once a handful of channels run at once.
    if (typeof (client as { setMaxListeners?: unknown }).setMaxListeners === 'function') {
      client.setMaxListeners(64);
    }
    const drop = (): void => this.evictEntry(entry);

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
        const onClose = (): void => fail(new Error('SSH connection closed before becoming ready.'));
        client.once('ready', ready);
        client.once('error', fail);
        client.once('close', onClose);
        client.once('end', onClose);
        client.on('error', drop);
        client.on('close', drop);
        client.on('end', drop);
        attachKeyboardInteractive(client, options.keyboardInteractivePrompt, fail);
        try {
          client.connect(handle.config);
        } catch (error) {
          fail(error);
        }
      });
    } catch (error) {
      if (entry.closed) {
        try {
          client.end();
        } catch {}
        try {
          handle.dispose();
        } catch {}
      } else {
        this.evictEntry(entry);
      }
      throw error;
    }

    if (this.disposed || entry.closed) {
      if (entry.closed) {
        try {
          client.end();
        } catch {}
        try {
          handle.dispose();
        } catch {}
      } else {
        this.evictEntry(entry);
      }
      throw new Error(
        this.disposed
          ? 'The SSH connection hub has been disposed.'
          : 'The SSH connection closed before it could be shared.'
      );
    }
    entry.connected = true;
    return client;
  }

  private markStaleEntries(serverId: string, keepKey: string): void {
    for (const entry of [...this.entries.values()]) {
      if (entry.serverId !== serverId) {
        continue;
      }
      if (entry.key === keepKey) {
        // Flipping back to a previous configuration makes that entry current again; a stale
        // flag left from the excursion must not close it when its last lease returns.
        entry.stale = false;
        continue;
      }
      if (entry.refCount === 0) {
        this.evictEntry(entry);
      } else {
        entry.stale = true;
      }
    }
  }

  private releaseEntry(entry: HubEntry): void {
    if (entry.closed) {
      return;
    }
    entry.refCount = Math.max(0, entry.refCount - 1);
    if (entry.refCount > 0) {
      return;
    }
    if (entry.stale) {
      this.evictEntry(entry);
      return;
    }
    this.startIdleTimer(entry);
  }

  private startIdleTimer(entry: HubEntry): void {
    this.clearIdleTimer(entry);
    const timer = setTimeout(() => {
      entry.idleTimer = undefined;
      this.evictEntry(entry);
    }, this.idleTtlMs);
    // Never keep the dsh host alive just because a server may be reused later.
    (timer as unknown as { unref?: () => void }).unref?.();
    entry.idleTimer = timer;
  }

  private clearIdleTimer(entry: HubEntry): void {
    if (entry.idleTimer === undefined) {
      return;
    }
    clearTimeout(entry.idleTimer);
    entry.idleTimer = undefined;
  }

  private evictEntry(entry: HubEntry): void {
    if (entry.closed) {
      return;
    }
    entry.closed = true;
    this.clearIdleTimer(entry);
    // Wake commands queued for a channel before the socket goes away: `client.end()` may
    // never emit a per-channel callback for an exec that was not sent yet.
    entry.channels.failAll(new Error('SSH connection closed while waiting for a channel.'));
    if (this.entries.get(entry.key) === entry) {
      this.entries.delete(entry.key);
    }
    try {
      entry.client?.end();
    } catch {
      // The socket may already be gone; the connection handle still has to be disposed.
    }
    try {
      entry.handle?.dispose();
    } catch {
      // Teardown must not turn one dead socket into an uncaught throw.
    }
  }
}
