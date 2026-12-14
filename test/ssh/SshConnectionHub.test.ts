import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Client, ClientChannel, ConnectConfig, SFTPWrapper } from 'ssh2';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RemoteCommandExecutor } from '../../src/agent/RemoteCommandExecutor';
import { SftpAgentService } from '../../src/agent/SftpAgentService';
import type { ServerConfig } from '../../src/config/schema';
import {
  MAX_CONCURRENT_CHANNELS,
  SshConnectionHub,
  SSH_CONNECTION_IDLE_TTL_MS,
  sshConnectionFingerprint
} from '../../src/ssh/SshConnectionHub';
import type { SshConnectionProvider } from '../../src/ssh/SshConnectionConfig';
import { SftpSession } from '../../src/sftp/SftpSession';
import { TerminalContextRegistry } from '../../src/terminal/TerminalContext';

type Listener = (...args: unknown[]) => void;

function createExecStream() {
  const stream = new EventEmitter() as EventEmitter & {
    stderr: EventEmitter;
    close(): void;
  };
  stream.stderr = new EventEmitter();
  stream.close = vi.fn();
  return stream;
}

class FakeSftpWrapper extends EventEmitter {
  readonly fastPutCallbackHolder: { callback?: (error?: Error) => void } = {};
  readonly realpath = vi.fn((path: string, callback: (error: Error | undefined, resolved?: string) => void) => {
    callback(undefined, path === '.' ? '/home/deploy' : path);
  });
  readonly stat = vi.fn((_path: string, callback: (error: Error | undefined, stats?: unknown) => void) => {
    const error = new Error('No such file') as Error & { code: number };
    error.code = 2;
    callback(error);
  });
  readonly fastPut = vi.fn(
    (
      _localPath: string,
      _remotePath: string,
      _options: unknown,
      callback: (error?: Error) => void
    ): void => {
      this.fastPutCallbackHolder.callback = callback;
    }
  );
  readonly destroy = vi.fn((): void => {
    const callback = this.fastPutCallbackHolder.callback;
    this.fastPutCallbackHolder.callback = undefined;
    callback?.(new Error('SFTP channel destroyed'));
    this.emit('close');
  });
  readonly end = vi.fn((): void => this.destroy());
}

/**
 * A structural `ssh2.Client` double.
 *
 * `connect` emits `ready` synchronously (after the listener was attached by the hub), which
 * makes every acquisition resolve on the next microtask turn. The `keyboard` mode instead
 * asks for a keyboard-interactive response first, proving the hub forwards the prompt.
 */
class FakeClient extends EventEmitter {
  readonly connectConfigs: ConnectConfig[] = [];
  readonly execStreams: Array<ReturnType<typeof createExecStream>> = [];
  readonly sftpWrappers: FakeSftpWrapper[] = [];
  readonly keyboardResponses: string[][] = [];

  constructor(private readonly mode: 'ready' | 'keyboard' | 'error' = 'ready') {
    super();
  }

  readonly connect = vi.fn((config: ConnectConfig): void => {
    this.connectConfigs.push(config);
    if (this.mode === 'error') {
      this.emit('error', new Error('All configured authentication methods failed'));
      return;
    }
    if (this.mode === 'keyboard') {
      this.emit(
        'keyboard-interactive',
        'Authentication',
        'Enter the verification code',
        '',
        [{ prompt: 'Code', echo: false }],
        (responses: string[]) => {
          this.keyboardResponses.push(responses);
          this.emit('ready');
        }
      );
      return;
    }
    this.emit('ready');
  });

  readonly end = vi.fn((): void => {
    this.emit('end');
  });

  readonly exec = vi.fn((_command: string, callback: (error: Error | undefined, stream: ClientChannel) => void): void => {
    const stream = createExecStream();
    this.execStreams.push(stream);
    callback(undefined, stream as unknown as ClientChannel);
  });

  readonly sftp = vi.fn((callback: (error: Error | undefined, sftp: SFTPWrapper) => void): void => {
    const wrapper = new FakeSftpWrapper();
    this.sftpWrappers.push(wrapper);
    callback(undefined, wrapper as unknown as SFTPWrapper);
  });
}

function server(overrides: Partial<ServerConfig> = {}): ServerConfig {
  return {
    id: 'server-1',
    label: 'Production',
    host: 'example.com',
    port: 22,
    username: 'deploy',
    authType: 'password',
    keepAliveInterval: 30,
    encoding: 'utf-8',
    createdAt: 1,
    updatedAt: 1,
    ...overrides
  };
}

function providerFor(): SshConnectionProvider {
  return {
    getPassword: async () => 'secret',
    getServer: async () => undefined
  };
}

const hostKeyVerifier = { verify: async () => true };

function makeHub(options: { idleTtlMs?: number; modes?: Array<FakeClient['mode']> } = {}) {
  const clients: FakeClient[] = [];
  const modes = [...(options.modes ?? [])];
  const hub = new SshConnectionHub(providerFor(), hostKeyVerifier, {
    ...(options.idleTtlMs === undefined ? {} : { idleTtlMs: options.idleTtlMs }),
    clientFactory: () => {
      const client = new FakeClient(modes.shift() ?? 'ready');
      clients.push(client);
      return client as unknown as Client;
    }
  });
  return { hub, clients };
}

async function flushMicrotasks(turns = 12): Promise<void> {
  for (let turn = 0; turn < turns; turn += 1) {
    await Promise.resolve();
  }
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('sshConnectionFingerprint', () => {
  it('includes every field that changes how the background connection is built', () => {
    expect(
      sshConnectionFingerprint(
        server({
          id: 'server-1',
          host: 'example.com',
          port: 2222,
          username: 'deploy',
          authType: 'privateKey',
          privateKeyPath: '/keys/id_ed25519',
          jumpHostId: 'jump-1',
          keepAliveInterval: 45
        })
      )
    ).toBe(
      JSON.stringify(['server-1', 'example.com', 2222, 'deploy', 'privateKey', '/keys/id_ed25519', 'jump-1', 45])
    );
  });
});

describe('SshConnectionHub', () => {
  it('shares one Client between mixed exec and sftp leases and keeps it until the idle TTL', async () => {
    const { hub, clients } = makeHub();
    const execLease = await hub.acquire(server());
    const sftpLease = await hub.acquire(server());

    expect(clients).toHaveLength(1);
    expect(execLease.client).toBe(sftpLease.client);
    expect(execLease.reused).toBe(false);
    // The second caller borrowed the live connection; only that lease may be retried on a
    // fresh connection after a pre-stream failure.
    expect(sftpLease.reused).toBe(true);
    expect(clients[0].connect).toHaveBeenCalledTimes(1);
    expect(clients[0].connectConfigs[0]).toMatchObject({ host: 'example.com', username: 'deploy' });

    execLease.release();
    sftpLease.release();
    expect(clients[0].end).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(SSH_CONNECTION_IDLE_TTL_MS - 1);
    expect(clients[0].end).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(clients[0].end).toHaveBeenCalledTimes(1);
    expect(hub.size).toBe(0);
  });

  it('caps channels per connection and queues the excess in FIFO order', async () => {
    const { hub } = makeHub();
    const lease = await hub.acquire(server());

    const slots: Array<() => void> = [];
    for (let index = 0; index < MAX_CONCURRENT_CHANNELS; index += 1) {
      slots.push(await lease.acquireChannel());
    }
    let ninthResolved = false;
    const ninth = lease.acquireChannel().then(() => {
      ninthResolved = true;
    });
    await flushMicrotasks();
    expect(ninthResolved).toBe(false);

    slots[0]();
    await ninth;
    expect(ninthResolved).toBe(true);
    slots[0](); // idempotent: a second release must not hand out another slot
    for (let index = 1; index < slots.length; index += 1) {
      slots[index]();
    }
    lease.release();
  });

  it('removes an aborted waiter from the channel queue immediately', async () => {
    const { hub } = makeHub();
    const lease = await hub.acquire(server());
    const slots: Array<() => void> = [];
    for (let index = 0; index < MAX_CONCURRENT_CHANNELS; index += 1) {
      slots.push(await lease.acquireChannel());
    }
    const controller = new AbortController();
    const queued = lease.acquireChannel(controller.signal);
    controller.abort();

    await expect(queued).rejects.toThrow('aborted');
    for (const release of slots) {
      release();
    }
    lease.release();
  });

  it('rebuilds the connection when the configuration fingerprint changes', async () => {
    const { hub, clients } = makeHub();
    const first = await hub.acquire(server({ host: 'old.example.com' }));
    first.release();

    const second = await hub.acquire(server({ host: 'new.example.com' }));
    expect(clients).toHaveLength(2);
    expect(clients[0].end).toHaveBeenCalledTimes(1);
    expect(clients[1].end).not.toHaveBeenCalled();
    expect(hub.size).toBe(1);
    second.release();
  });

  it('closes a superseded connection as soon as its last in-flight lease returns', async () => {
    const { hub, clients } = makeHub();
    const oldLease = await hub.acquire(server({ host: 'old.example.com' }));
    const newLease = await hub.acquire(server({ host: 'new.example.com' }));

    expect(clients).toHaveLength(2);
    // The old connection is still serving a command; it must not be cut off mid-flight.
    expect(clients[0].end).not.toHaveBeenCalled();

    oldLease.release();
    expect(clients[0].end).toHaveBeenCalledTimes(1);
    newLease.release();
  });

  it('treats a configuration that flips back as current again', async () => {
    const { hub, clients } = makeHub();
    const first = await hub.acquire(server({ host: 'first.example.com' }));
    const second = await hub.acquire(server({ host: 'second.example.com' }));
    const firstAgain = await hub.acquire(server({ host: 'first.example.com' }));

    expect(firstAgain.client).toBe(first.client);
    first.release();
    // One lease from `firstAgain` still holds the first client: it must not be closed as
    // stale merely because the configuration passed through a different value.
    expect(clients[0].end).not.toHaveBeenCalled();

    second.release();
    expect(clients[1].end).toHaveBeenCalledTimes(1);
    firstAgain.release();
  });

  it('keeps one Client alive while the reference count is above zero', async () => {
    const { hub, clients } = makeHub();
    const first = await hub.acquire(server());
    const second = await hub.acquire(server());

    first.release();
    await vi.advanceTimersByTimeAsync(SSH_CONNECTION_IDLE_TTL_MS * 2);
    expect(clients[0].end).not.toHaveBeenCalled();

    second.release();
    await vi.advanceTimersByTimeAsync(SSH_CONNECTION_IDLE_TTL_MS);
    expect(clients[0].end).toHaveBeenCalledTimes(1);
  });

  it('evicts by server id on a configuration change', async () => {
    const { hub, clients } = makeHub();
    const lease = await hub.acquire(server());
    lease.release();

    hub.evictByServer('server-1');
    expect(clients[0].end).toHaveBeenCalledTimes(1);
    expect(hub.size).toBe(0);
  });

  it('drops a connection that emits close and rebuilds on the next acquire', async () => {
    const { hub, clients } = makeHub();
    const first = await hub.acquire(server());
    first.release();

    clients[0].emit('close');
    const second = await hub.acquire(server());
    expect(clients).toHaveLength(2);
    expect(second.client).toBe(clients[1]);
    second.release();
  });

  it('disposes every client, is idempotent, and refuses new leases afterwards', async () => {
    const { hub, clients } = makeHub();
    const first = await hub.acquire(server({ id: 'server-1' }));
    const second = await hub.acquire(server({ id: 'server-2' }));

    hub.dispose();
    expect(clients[0].end).toHaveBeenCalledTimes(1);
    expect(clients[1].end).toHaveBeenCalledTimes(1);
    hub.dispose();
    expect(clients[0].end).toHaveBeenCalledTimes(1);

    first.release();
    second.release();
    await expect(hub.acquire(server({ id: 'server-1' }))).rejects.toThrow(
      'The SSH connection hub has been disposed.'
    );
  });

  it('forwards keyboard-interactive prompts to the background handshake', async () => {
    const { hub } = makeHub({ modes: ['keyboard'] });
    const prompt = vi.fn(async () => ['123456']);

    const lease = await hub.acquire(server(), { keyboardInteractivePrompt: prompt });
    expect(prompt).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'Authentication', prompts: [{ prompt: 'Code', echo: false }] })
    );
    // The fake client records what `finish()` was handed; a wrong prompt pipeline would
    // leave the handshake waiting for its ready timeout instead.
    expect((lease.client as unknown as FakeClient).keyboardResponses).toEqual([['123456']]);
    lease.release();
  });

  it('fails closed when keyboard-interactive is requested without a prompt', async () => {
    const { hub } = makeHub({ modes: ['keyboard'] });
    await expect(hub.acquire(server())).rejects.toThrow('no interactive prompt is available');
  });
});

describe('SshConnectionHub with agent services', () => {
  it('shares one Client between a running Agent exec and a background Agent SFTP session', async () => {
    const { hub, clients } = makeHub();
    const config = server({ backgroundConnectionAllowed: true, agentCommandTrust: 'full' });
    const executor = new RemoteCommandExecutor({ getPassword: async () => 'secret' } as never, hostKeyVerifier, hub);

    const execPromise = executor.execute(config, {
      command: 'sleep 60',
      timeoutMs: 0,
      maxOutputBytes: 1024
    });
    await flushMicrotasks();
    expect(clients).toHaveLength(1);
    expect(clients[0].exec).toHaveBeenCalledTimes(1);

    // The SFTP service acquires a lease from the same hub; no second handshake is paid.
    const session = new SftpSession(config, providerFor(), hostKeyVerifier, {
      allowSudoFallback: false,
      lease: await hub.acquire(config)
    });
    await session.connect();
    expect(clients).toHaveLength(1);
    expect(clients[0].sftp).toHaveBeenCalledTimes(1);
    session.dispose();

    const stream = clients[0].execStreams[0];
    stream.emit('data', Buffer.from('still running\n'));
    stream.emit('close', 0, undefined);
    await expect(execPromise).resolves.toMatchObject({ stdout: 'still running\n', exitCode: 0 });
    executor.dispose();
    hub.dispose();
  });

  it('aborts a timed-out upload by destroying only its SFTP channel, leaving a shared exec command alive', async () => {
    const { hub, clients } = makeHub();
    const config = server({ backgroundConnectionAllowed: true, agentCommandTrust: 'full' });
    const executor = new RemoteCommandExecutor({ getPassword: async () => 'secret' } as never, hostKeyVerifier, hub);
    const directory = mkdtempSync(join(tmpdir(), 'at-terminal-hub-'));
    const localPath = join(directory, 'payload.bin');
    writeFileSync(localPath, Buffer.alloc(128, 7));
    // The upload path's local stat is real filesystem I/O; stubbing it keeps this test on
    // fake timers deterministic while still exercising every remote-side handoff.
    const statLocalSpy = vi
      .spyOn(SftpSession.prototype, 'statLocalFile')
      .mockResolvedValue({ size: 128, isFile: true, realPath: localPath });

    const service = new SftpAgentService({
      terminalContext: new TerminalContextRegistry(),
      hub,
      createSession: ({ server: sftpServer, lease }) =>
        new SftpSession(sftpServer, providerFor(), hostKeyVerifier, {
          allowSudoFallback: false,
          ...(lease === undefined ? {} : { lease })
        }),
      authorizer: {
        requireWrite: async () => undefined,
        requireDelete: async () => undefined,
        requireUpload: async () => undefined
      },
      resolveBackgroundServer: async (serverId) => (serverId === config.id ? config : undefined)
    });

    try {
      const execPromise = executor.execute(config, {
        command: 'sleep 60',
        timeoutMs: 0,
        maxOutputBytes: 1024
      });
      await flushMicrotasks();
      expect(clients).toHaveLength(1);
      const client = clients[0];
      expect(client.execStreams).toHaveLength(1);

      const upload = service.writeFile({
        serverId: config.id,
        path: '/home/deploy/payload.bin',
        localPath
      });
      upload.catch(() => undefined);
      // Let the local stat + remote stat preflight reach `fastPut`, which never completes.
      for (let turn = 0; turn < 10; turn += 1) {
        await vi.advanceTimersByTimeAsync(0);
      }
      await flushMicrotasks();
      const wrapper = client.sftpWrappers[0];
      expect(wrapper.fastPut).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(300_000);
      await expect(upload).rejects.toThrow('the transfer was aborted');

      // The upload's only cancellation is destroying its own SFTP channel; the shared
      // client must survive so the exec command is not killed with it.
      expect(wrapper.destroy).toHaveBeenCalledTimes(1);
      expect(client.end).not.toHaveBeenCalled();
      expect(hub.size).toBe(1);

      client.execStreams[0].emit('data', Buffer.from('alive\n'));
      client.execStreams[0].emit('close', 0, undefined);
      await expect(execPromise).resolves.toMatchObject({ stdout: 'alive\n', exitCode: 0 });
    } finally {
      statLocalSpy.mockRestore();
      service.dispose();
      executor.dispose();
      hub.dispose();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('marks concurrent waiters on an in-flight connection as reused: false and evicts on clean close', async () => {
    const clients: FakeClient[] = [];
    let releaseJumpLookup: (() => void) | undefined;
    const provider: SshConnectionProvider = {
      getPassword: async () => 'secret',
      getServer: async (id) => {
        if (id === 'bastion-1') {
          await new Promise<void>((resolve) => {
            releaseJumpLookup = resolve;
          });
        }
        return undefined;
      }
    };
    const hub = new SshConnectionHub(provider, hostKeyVerifier, {
      clientFactory: () => {
        const client = new FakeClient();
        // Hold handshake open until the test explicitly emits 'ready' or 'end'.
        client.connect.mockImplementation((cfg: ConnectConfig) => {
          client.connectConfigs.push(cfg);
        });
        clients.push(client);
        return client as unknown as Client;
      }
    });
    const config = server();

    const first = hub.acquire(config);
    const second = hub.acquire(config);
    await flushMicrotasks();
    expect(clients).toHaveLength(1);

    clients[0].emit('ready');
    const [lease1, lease2] = await Promise.all([first, second]);
    expect(lease1.reused).toBe(false);
    expect(lease2.reused).toBe(false);
    lease1.release();
    lease2.release();

    // A third acquire after ready is genuinely reused.
    const third = await hub.acquire(config);
    expect(third.reused).toBe(true);
    third.release();

    // Evicting an in-flight connection during handshake rejects cleanly when ended.
    const connectingConfig = server({ id: 'server-3' });
    const connectingPending = hub.acquire(connectingConfig);
    const connectingRejected = expect(connectingPending).rejects.toThrow();
    await flushMicrotasks();
    expect(clients).toHaveLength(2);
    hub.evictByServer('server-3');
    await connectingRejected;

    // Evicting by upstream bastion-1 while jump-host lookup is in flight drops the entry immediately.
    const jumpConfig = server({ id: 'server-2', jumpHostId: 'bastion-1' });
    const pending = hub.acquire(jumpConfig);
    const rejected = expect(pending).rejects.toThrow();
    await flushMicrotasks();
    expect(hub.size).toBe(2);
    hub.evictByServer('bastion-1');
    expect(hub.size).toBe(1);
    releaseJumpLookup?.();
    await rejected;

    hub.dispose();
  });
});
