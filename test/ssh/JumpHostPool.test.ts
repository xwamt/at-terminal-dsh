import type { Client, ClientChannel, ConnectConfig } from 'ssh2';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ServerConfig } from '../../src/config/schema';
import {
  JumpHostPool,
  JUMP_HOST_IDLE_TTL_MS,
  jumpHostFingerprint
} from '../../src/ssh/JumpHostPool';
import { buildSshConnectionHandle, type SshConnectionProvider } from '../../src/ssh/SshConnectionConfig';

type Listener = (...args: unknown[]) => void;

class FakeChannel {
  closes = 0;

  close(): void {
    this.closes += 1;
  }

  destroy(): void {
    this.closes += 1;
  }
}

class FakeClient {
  private readonly listeners = new Map<string, Set<Listener>>();
  readonly connectConfigs: ConnectConfig[] = [];
  readonly forwardOutCalls: Array<{ srcIp: string; srcPort: number; dstHost: string; dstPort: number }> = [];
  readonly channels: FakeChannel[] = [];
  /** Per-client override for the next `forwardOut`; used to simulate a dead client race. */
  forwardOutImplementation: ((callback: (error: Error | undefined, channel: ClientChannel) => void) => void) | undefined;

  constructor(private readonly behaviour: 'ready' | 'error' = 'ready') {}

  readonly on = vi.fn((event: string, listener: Listener): this => {
    let set = this.listeners.get(event);
    if (set === undefined) {
      set = new Set();
      this.listeners.set(event, set);
    }
    set.add(listener);
    return this;
  });

  readonly once = vi.fn((event: string, listener: Listener): this => {
    const wrapped: Listener = (...args) => {
      this.off(event, wrapped);
      listener(...args);
    };
    return this.on(event, wrapped);
  });

  readonly off = vi.fn((event: string, listener: Listener): this => {
    this.listeners.get(event)?.delete(listener);
    return this;
  });

  readonly connect = vi.fn((config: ConnectConfig): void => {
    this.connectConfigs.push(config);
    if (this.behaviour === 'error') {
      this.emit('error', new Error('All configured authentication methods failed'));
      return;
    }
    this.emit('ready');
  });

  readonly end = vi.fn((): void => {
    this.emit('end');
  });

  readonly forwardOut = vi.fn(
    (
      srcIp: string,
      srcPort: number,
      dstHost: string,
      dstPort: number,
      callback: (error: Error | undefined, channel: ClientChannel) => void
    ): void => {
      this.forwardOutCalls.push({ srcIp, srcPort, dstHost, dstPort });
      if (this.forwardOutImplementation !== undefined) {
        this.forwardOutImplementation(callback);
        return;
      }
      const channel = new FakeChannel();
      this.channels.push(channel);
      callback(undefined, channel as unknown as ClientChannel);
    }
  );

  emit(event: string, ...args: unknown[]): void {
    for (const listener of [...(this.listeners.get(event) ?? [])]) {
      listener(...args);
    }
  }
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

function providerFor(servers: ServerConfig[]): SshConnectionProvider {
  return {
    getPassword: async () => 'secret',
    getServer: async (id: string) => servers.find((entry) => entry.id === id)
  };
}

const hostKeyVerifier = { verify: async () => true };

function makePool(options: { idleTtlMs?: number; behaviour?: Array<'ready' | 'error'> } = {}) {
  const clients: FakeClient[] = [];
  const behaviours = [...(options.behaviour ?? [])];
  const pool = new JumpHostPool({
    idleTtlMs: options.idleTtlMs ?? JUMP_HOST_IDLE_TTL_MS,
    clientFactory: () => {
      const client = new FakeClient(behaviours.shift() ?? 'ready');
      clients.push(client);
      return client as unknown as Client;
    }
  });
  return { pool, clients };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('jumpHostFingerprint', () => {
  it('includes every field that changes how a jump host authenticates and how it is reached', () => {
    expect(
      jumpHostFingerprint(
        server({
          id: 'jump-1',
          host: 'bastion.example.com',
          port: 2222,
          username: 'ops',
          authType: 'privateKey',
          privateKeyPath: '/keys/bastion.pem',
          jumpHostId: 'outer-1'
        })
      )
    ).toBe(
      JSON.stringify(['jump-1', 'bastion.example.com', 2222, 'ops', 'privateKey', '/keys/bastion.pem', 'outer-1', 30])
    );
  });
});

describe('JumpHostPool', () => {
  it('shares one jump client across multiple target connections and closes only the channels', async () => {
    const jump = server({ id: 'jump-1', host: 'bastion.example.com', username: 'ops' });
    const targetA = server({ id: 'target-a', host: '10.0.0.10', jumpHostId: 'jump-1' });
    const targetB = server({ id: 'target-b', host: '10.0.0.11', jumpHostId: 'jump-1' });
    const { pool, clients } = makePool();
    const provider = providerFor([jump]);

    const handleA = await buildSshConnectionHandle(targetA, provider, hostKeyVerifier, { jumpHostPool: pool });
    const handleB = await buildSshConnectionHandle(targetB, provider, hostKeyVerifier, { jumpHostPool: pool });

    expect(clients).toHaveLength(1);
    expect(clients[0].connect).toHaveBeenCalledTimes(1);
    expect(clients[0].connectConfigs[0]).toMatchObject({
      host: 'bastion.example.com',
      username: 'ops'
    });
    expect(clients[0].forwardOutCalls.map((call) => [call.dstHost, call.dstPort])).toEqual([
      ['10.0.0.10', 22],
      ['10.0.0.11', 22]
    ]);
    expect(pool.size).toBe(1);

    const channelA = handleA.config.sock as unknown as FakeChannel;
    const channelB = handleB.config.sock as unknown as FakeChannel;
    expect(channelA).not.toBe(channelB);

    handleA.dispose();
    expect(channelA.closes).toBe(1);
    expect(clients[0].end).not.toHaveBeenCalled();
    expect(pool.size).toBe(1);

    handleB.dispose();
    expect(channelB.closes).toBe(1);
    // Refcount reached zero: the client is kept for the idle TTL, not closed immediately.
    expect(clients[0].end).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(JUMP_HOST_IDLE_TTL_MS - 1);
    expect(clients[0].end).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(clients[0].end).toHaveBeenCalledTimes(1);
    expect(pool.size).toBe(0);
  });

  it('builds a two-level jump chain with one shared client per bastion', async () => {
    const bastion1 = server({ id: 'bastion-1', host: 'bastion-1.example.com', username: 'ops' });
    const bastion2 = server({
      id: 'bastion-2',
      host: 'bastion-2.example.com',
      username: 'ops',
      jumpHostId: 'bastion-1'
    });
    const target = server({ id: 'app', host: '10.0.0.20', jumpHostId: 'bastion-2' });
    const { pool, clients } = makePool();

    const handle = await buildSshConnectionHandle(
      target,
      providerFor([bastion1, bastion2]),
      hostKeyVerifier,
      { jumpHostPool: pool }
    );

    expect(clients).toHaveLength(2);
    expect(clients[0].connectConfigs[0]).toMatchObject({ host: 'bastion-1.example.com' });
    expect(clients[1].connectConfigs[0]).toMatchObject({ host: 'bastion-2.example.com' });
    // The second bastion's client is dialled through the first bastion's forwarded channel.
    expect(clients[0].forwardOutCalls.map((call) => [call.dstHost, call.dstPort])).toEqual([
      ['bastion-2.example.com', 22]
    ]);
    expect(clients[1].connectConfigs[0]?.sock).toBe(clients[0].channels[0]);
    expect(clients[1].forwardOutCalls.map((call) => [call.dstHost, call.dstPort])).toEqual([
      ['10.0.0.20', 22]
    ]);
    expect(pool.size).toBe(2);

    // Editing the outermost bastion must drop the inner client too: its forwarded socket
    // rides through the outer connection and is not usable afterwards.
    pool.evictByServer('bastion-1');
    expect(clients[0].end).toHaveBeenCalledTimes(1);
    expect(clients[1].end).toHaveBeenCalledTimes(1);
    expect(pool.size).toBe(0);

    handle.dispose();
    pool.dispose();
  });

  it('reclaims an idle jump client after the reference count reaches zero (fake timers)', async () => {
    const jump = server({ id: 'jump-1', host: 'bastion.example.com' });
    const { pool, clients } = makePool();
    const upstreamDispose = vi.fn();

    const lease = await pool.openTunnel(jump, '10.0.0.30', 22, {
      createUpstreamHandle: async () => ({
        config: { host: jump.host, port: jump.port, username: jump.username },
        dispose: upstreamDispose
      })
    });
    expect(pool.size).toBe(1);
    lease.release();
    lease.release();
    expect(pool.size).toBe(1);
    expect(clients[0].end).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(JUMP_HOST_IDLE_TTL_MS);
    expect(clients[0].end).toHaveBeenCalledTimes(1);
    expect(upstreamDispose).toHaveBeenCalledTimes(1);
    expect(pool.size).toBe(0);
  });

  it('rebuilds after the jump client drops unexpectedly', async () => {
    const jump = server({ id: 'jump-1', host: 'bastion.example.com' });
    const target = server({ id: 'target-a', host: '10.0.0.10', jumpHostId: 'jump-1' });
    const { pool, clients } = makePool();
    const provider = providerFor([jump]);

    const first = await buildSshConnectionHandle(target, provider, hostKeyVerifier, { jumpHostPool: pool });
    expect(clients).toHaveLength(1);
    clients[0].emit('close');
    expect(clients[0].end).toHaveBeenCalledTimes(1);
    expect(pool.size).toBe(0);

    const second = await buildSshConnectionHandle(target, provider, hostKeyVerifier, { jumpHostPool: pool });
    expect(clients).toHaveLength(2);
    expect(clients[1].connect).toHaveBeenCalledTimes(1);
    expect(pool.size).toBe(1);

    first.dispose();
    second.dispose();
    pool.dispose();
  });

  it('evicts every client that depends on a changed server configuration', async () => {
    const jump1 = server({ id: 'jump-1', host: 'bastion-1.example.com' });
    const jump2 = server({ id: 'jump-2', host: 'bastion-2.example.com' });
    const target1 = server({ id: 'target-1', host: '10.0.0.10', jumpHostId: 'jump-1' });
    const target2 = server({ id: 'target-2', host: '10.0.0.20', jumpHostId: 'jump-2' });
    const { pool, clients } = makePool();

    const first = await buildSshConnectionHandle(target1, providerFor([jump1]), hostKeyVerifier, {
      jumpHostPool: pool
    });
    const second = await buildSshConnectionHandle(target2, providerFor([jump2]), hostKeyVerifier, {
      jumpHostPool: pool
    });
    expect(pool.size).toBe(2);

    pool.evictByServer('jump-1');
    expect(clients[0].end).toHaveBeenCalledTimes(1);
    expect(clients[1].end).not.toHaveBeenCalled();
    expect(pool.size).toBe(1);

    // The next target connection rebuilds instead of reusing the evicted client.
    const rebuilt = await buildSshConnectionHandle(target1, providerFor([jump1]), hostKeyVerifier, {
      jumpHostPool: pool
    });
    expect(clients).toHaveLength(3);
    expect(clients[2].connect).toHaveBeenCalledTimes(1);

    first.dispose();
    second.dispose();
    rebuilt.dispose();
    pool.dispose();
  });

  it('does not pollute the pool when a jump host authentication attempt fails', async () => {
    const jump = server({ id: 'jump-1', host: 'bastion.example.com' });
    const target = server({ id: 'target-a', host: '10.0.0.10', jumpHostId: 'jump-1' });
    const { pool, clients } = makePool({ behaviour: ['error', 'ready'] });
    const provider = providerFor([jump]);

    await expect(
      buildSshConnectionHandle(target, provider, hostKeyVerifier, { jumpHostPool: pool })
    ).rejects.toThrow('All configured authentication methods failed');
    expect(pool.size).toBe(0);
    expect(clients).toHaveLength(1);

    const handle = await buildSshConnectionHandle(target, provider, hostKeyVerifier, { jumpHostPool: pool });
    expect(clients).toHaveLength(2);
    expect(pool.size).toBe(1);
    handle.dispose();
    pool.dispose();
  });

  it('dispose() is idempotent and refuses new tunnels afterwards', async () => {
    const jump = server({ id: 'jump-1', host: 'bastion.example.com' });
    const { pool, clients } = makePool();
    const lease = await pool.openTunnel(jump, '10.0.0.10', 22, {
      createUpstreamHandle: async () => ({
        config: { host: jump.host, port: jump.port, username: jump.username },
        dispose: vi.fn()
      })
    });
    expect(pool.size).toBe(1);

    pool.dispose();
    pool.dispose();
    expect(clients[0].end).toHaveBeenCalledTimes(1);
    expect(pool.size).toBe(0);
    lease.release();

    await expect(
      pool.openTunnel(jump, '10.0.0.10', 22, {
        createUpstreamHandle: async () => ({
          config: { host: jump.host, port: jump.port, username: jump.username },
          dispose: vi.fn()
        })
      })
    ).rejects.toThrow('The jump host pool has been disposed.');
  });
});
