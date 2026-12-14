import { readFile } from 'node:fs/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildSshConnectConfig,
  buildSshConnectionHandle,
  requireHostKeyVerifier,
  resolveAgentSocket
} from '../../src/ssh/SshConnectionConfig';
import type { JumpHostPool } from '../../src/ssh/JumpHostPool';
import type { ServerConfig } from '../../src/config/schema';

const sshMocks = vi.hoisted(() => ({
  clients: [] as Array<{
    handlers: Record<string, (...args: never[]) => void>;
    on: ReturnType<typeof vi.fn>;
    once: ReturnType<typeof vi.fn>;
    connect: ReturnType<typeof vi.fn>;
    end: ReturnType<typeof vi.fn>;
    forwardOut: ReturnType<typeof vi.fn>;
  }>,
  connect: vi.fn(function (this: { handlers?: Record<string, () => void> }) {
    this.handlers?.ready?.();
  }),
  end: vi.fn(),
  forwardOut: vi.fn()
}));

vi.mock('node:fs/promises', () => ({
  readFile: vi.fn()
}));

vi.mock('ssh2', () => ({
  Client: vi.fn(() => {
    const client = {
      handlers: {} as Record<string, (...args: never[]) => void>,
      on: vi.fn((event: string, handler: (...args: never[]) => void) => {
        client.handlers[event] = handler;
        return client;
      }),
      once: vi.fn((event: string, handler: (...args: never[]) => void) => {
        client.handlers[event] = handler;
        return client;
      }),
      connect: sshMocks.connect,
      end: sshMocks.end,
      forwardOut: sshMocks.forwardOut
    };
    sshMocks.clients.push(client);
    return client;
  })
}));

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

beforeEach(() => {
  sshMocks.clients.length = 0;
  sshMocks.connect.mockClear();
  sshMocks.end.mockClear();
  sshMocks.forwardOut.mockReset();
  sshMocks.connect.mockImplementation(function (this: { handlers?: Record<string, () => void> }) {
    this.handlers?.ready?.();
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('requireHostKeyVerifier', () => {
  it('throws instead of silently accepting any host key when no verifier is supplied', () => {
    expect(() => requireHostKeyVerifier(undefined)).toThrow(
      'A host key verifier is required. Refusing to open an SSH connection that would accept any host key.'
    );
  });

  it('returns the verifier unchanged when one is supplied', () => {
    const verifier = { verify: async () => true };

    expect(requireHostKeyVerifier(verifier)).toBe(verifier);
  });
});

describe('resolveAgentSocket', () => {
  it('prefers SSH_AUTH_SOCK on every platform', () => {
    expect(resolveAgentSocket('linux', { SSH_AUTH_SOCK: '/tmp/agent.sock' })).toBe('/tmp/agent.sock');
    expect(resolveAgentSocket('win32', { SSH_AUTH_SOCK: '/tmp/agent.sock' })).toBe('/tmp/agent.sock');
  });

  it('falls back to the OpenSSH agent pipe on Windows', () => {
    expect(resolveAgentSocket('win32', {})).toBe('\\\\.\\pipe\\openssh-ssh-agent');
  });

  it('throws a clear error when no agent socket is available', () => {
    expect(() => resolveAgentSocket('linux', {})).toThrow(
      'Missing SSH agent socket. Set the SSH_AUTH_SOCK environment variable or start an SSH agent.'
    );
  });
});

describe('buildSshConnectConfig', () => {
  it('always installs a host verifier so ssh2 can never fall back to accepting any key', async () => {
    const passwordConfig = await buildSshConnectConfig(
      server(),
      { getPassword: async () => 'secret' },
      { verify: async () => true }
    );
    vi.mocked(readFile).mockResolvedValueOnce('PRIVATE KEY');
    const keyConfig = await buildSshConnectConfig(
      server({ authType: 'privateKey', privateKeyPath: 'C:/keys/prod.pem' }),
      { getPassword: async () => undefined },
      { verify: async () => true }
    );

    expect(passwordConfig.hostVerifier).toEqual(expect.any(Function));
    expect(keyConfig.hostVerifier).toEqual(expect.any(Function));
  });

  it('builds password auth config with keepalive and host verifier', async () => {
    const verifier = { verify: vi.fn(async () => true) };

    const config = await buildSshConnectConfig(
      server(),
      { getPassword: async () => 'secret' },
      verifier
    );

    expect(config).toMatchObject({
      host: 'example.com',
      port: 22,
      username: 'deploy',
      password: 'secret',
      keepaliveInterval: 30_000,
      hostHash: 'sha256'
    });
    expect(config.hostVerifier).toEqual(expect.any(Function));
  });

  it('enables keyboard-interactive so 2FA servers can prompt', async () => {
    const config = await buildSshConnectConfig(
      server(),
      { getPassword: async () => 'secret' },
      { verify: async () => true }
    );

    expect(config.tryKeyboard).toBe(true);
  });

  it('leaves cipher negotiation to ssh2 runtime defaults without hardcoding algorithms', async () => {
    const config = await buildSshConnectConfig(
      server(),
      { getPassword: async () => 'secret' },
      { verify: async () => true }
    );

    // Electron/BoringSSL omits raw `chacha20`, causing ssh2 to throw `Unsupported algorithm`
    // if `chacha20-poly1305@openssh.com` is hardcoded in `algorithms.cipher`.
    expect(config.algorithms).toBeUndefined();
  });

  it('throws a clear error when password auth has no stored password', async () => {
    await expect(
      buildSshConnectConfig(server(), { getPassword: async () => undefined }, { verify: async () => true })
    ).rejects.toThrow('Missing password. Edit the server configuration and enter a password.');
  });

  it('loads private key auth from disk', async () => {
    vi.mocked(readFile).mockResolvedValueOnce('PRIVATE KEY');

    const config = await buildSshConnectConfig(
      server({ authType: 'privateKey', privateKeyPath: 'C:/keys/prod.pem' }),
      { getPassword: async () => undefined },
      { verify: async () => true }
    );

    expect(readFile).toHaveBeenCalledWith('C:/keys/prod.pem', 'utf8');
    expect(config).toMatchObject({
      privateKey: 'PRIVATE KEY'
    });
    expect('password' in config).toBe(false);
    expect('passphrase' in config).toBe(false);
  });

  it('passes a stored passphrase through to ssh2 for encrypted keys', async () => {
    vi.mocked(readFile).mockResolvedValueOnce('ENCRYPTED KEY');
    const getPassphrase = vi.fn(async () => 'key-passphrase');

    const config = await buildSshConnectConfig(
      server({ authType: 'privateKey', privateKeyPath: 'C:/keys/prod.pem' }),
      { getPassword: async () => undefined, getPassphrase },
      { verify: async () => true }
    );

    expect(getPassphrase).toHaveBeenCalledWith('server-1');
    expect(config).toMatchObject({
      privateKey: 'ENCRYPTED KEY',
      passphrase: 'key-passphrase'
    });
  });

  it('omits the passphrase when the provider has none stored', async () => {
    vi.mocked(readFile).mockResolvedValueOnce('PRIVATE KEY');

    const config = await buildSshConnectConfig(
      server({ authType: 'privateKey', privateKeyPath: 'C:/keys/prod.pem' }),
      { getPassword: async () => undefined, getPassphrase: async () => undefined },
      { verify: async () => true }
    );

    expect('passphrase' in config).toBe(false);
  });

  it('throws a clear error when private key auth has no key path', async () => {
    await expect(
      buildSshConnectConfig(
        server({ authType: 'privateKey', privateKeyPath: undefined }),
        { getPassword: async () => undefined },
        { verify: async () => true }
      )
    ).rejects.toThrow('Missing private key path.');
  });

  it('points agent auth at the SSH_AUTH_SOCK socket', async () => {
    vi.stubEnv('SSH_AUTH_SOCK', '/tmp/agent.sock');

    const config = await buildSshConnectConfig(
      server({ authType: 'agent' }),
      { getPassword: async () => undefined },
      { verify: async () => true }
    );

    expect(config).toMatchObject({ agent: '/tmp/agent.sock' });
    expect('password' in config).toBe(false);
    expect('privateKey' in config).toBe(false);
  });

  it('applies readyTimeout and keepaliveCountMax overrides only when provided', async () => {
    const passwordProvider = { getPassword: async () => 'secret' };
    const verifier = { verify: async () => true };

    const defaults = await buildSshConnectConfig(server(), passwordProvider, verifier);
    // The keys must be absent, not `undefined`: ssh2 applies its own defaults only for an
    // omitted property, and `undefined` would overwrite them.
    expect('readyTimeout' in defaults).toBe(false);
    expect('keepaliveCountMax' in defaults).toBe(false);

    const tuned = await buildSshConnectConfig(server(), passwordProvider, verifier, {
      readyTimeout: 10_000,
      keepaliveCountMax: 2
    });
    expect(tuned.readyTimeout).toBe(10_000);
    expect(tuned.keepaliveCountMax).toBe(2);
    // The rest of the config is untouched by the override path.
    expect(tuned).toMatchObject({ host: 'example.com', password: 'secret', keepaliveInterval: 30_000 });
  });

  it('waits for async host key verification callback instead of accepting synchronously', async () => {
    let resolveVerification: (value: boolean) => void = () => undefined;
    const verifier = {
      verify: vi.fn(
        () =>
          new Promise<boolean>((resolve) => {
            resolveVerification = resolve;
          })
      )
    };

    const config = await buildSshConnectConfig(
      server(),
      { getPassword: async () => 'secret' },
      verifier
    );
    const verify = vi.fn();

    const result = config.hostVerifier!('SHA256:abc' as never, verify);

    expect(result).toBeUndefined();
    expect(verify).not.toHaveBeenCalled();
    resolveVerification(false);
    await vi.waitFor(() => expect(verify).toHaveBeenCalledWith(false));
    expect(verifier.verify).toHaveBeenCalledWith('example.com', 22, 'SHA256:abc');
  });
});

describe('buildSshConnectionHandle', () => {
  it('passes readyTimeout and keepaliveCountMax overrides through to ssh2', async () => {
    const handle = await buildSshConnectionHandle(
      server(),
      { getPassword: async () => 'secret' },
      { verify: async () => true },
      { readyTimeout: 10_000, keepaliveCountMax: 2 }
    );

    expect(handle.config).toMatchObject({ readyTimeout: 10_000, keepaliveCountMax: 2 });
    handle.dispose();
  });

  it('builds a routed target config through a direct jump host', async () => {
    const fakeSock = { readable: true };
    sshMocks.forwardOut.mockImplementationOnce((_srcIp, _srcPort, _dstHost, _dstPort, callback) => {
      callback(undefined, fakeSock);
    });

    const target = server({ id: 'target-1', host: '10.0.0.20', jumpHostId: 'jump-1' });
    const jump = server({ id: 'jump-1', host: 'bastion.example.com', username: 'ops' });

    const handle = await buildSshConnectionHandle(
      target,
      {
        getPassword: async () => 'secret',
        getServer: async (id) => (id === 'jump-1' ? jump : undefined)
      },
      { verify: async () => true }
    );

    expect(sshMocks.connect).toHaveBeenCalledWith(
      expect.objectContaining({ host: 'bastion.example.com', username: 'ops' })
    );
    expect(sshMocks.connect).toHaveBeenCalledWith(
      expect.objectContaining({ hostVerifier: expect.any(Function) })
    );
    expect(sshMocks.forwardOut).toHaveBeenCalledWith('127.0.0.1', 0, '10.0.0.20', 22, expect.any(Function));
    expect(handle.config).toMatchObject({ host: '10.0.0.20', sock: fakeSock });

    handle.dispose();

    expect(sshMocks.end).toHaveBeenCalled();
  });

  it('delegates jump-host dialling to an injected pool and releases only the tunnel lease', async () => {
    const fakeChannel = { close: vi.fn(), destroy: vi.fn() };
    const release = vi.fn();
    // A cached jump client can itself ride an outer bastion; the target handle must publish
    // that dependency so a later edit of the outer server can evict this target too.
    const openTunnel = vi.fn(async () => ({ channel: fakeChannel, release, chainIds: ['outer-bastion'] }));
    const pool = { openTunnel } as unknown as JumpHostPool;

    const target = server({ id: 'target-1', host: '10.0.0.20', jumpHostId: 'jump-1' });
    const jump = server({ id: 'jump-1', host: 'bastion.example.com', username: 'ops' });

    const handle = await buildSshConnectionHandle(
      target,
      {
        getPassword: async () => 'secret',
        getServer: async (id) => (id === 'jump-1' ? jump : undefined)
      },
      { verify: async () => true },
      { jumpHostPool: pool }
    );

    expect(openTunnel).toHaveBeenCalledTimes(1);
    const [jumpArg, targetHost, targetPort, tunnelOptions] = openTunnel.mock.calls[0] as unknown as [
      ServerConfig,
      string,
      number,
      { chainIds: string[]; createUpstreamHandle: () => Promise<unknown> }
    ];
    expect(jumpArg).toMatchObject({ id: 'jump-1', host: 'bastion.example.com' });
    expect([targetHost, targetPort]).toEqual(['10.0.0.20', 22]);
    expect(tunnelOptions.chainIds).toEqual(['jump-1']);
    expect(tunnelOptions.createUpstreamHandle).toEqual(expect.any(Function));
    expect(handle.config).toMatchObject({ host: '10.0.0.20', sock: fakeChannel });
    expect(handle.chainIds).toEqual(expect.arrayContaining(['jump-1', 'outer-bastion']));
    // The pool owns the jump Client: this path must not open a second one itself.
    expect(sshMocks.clients).toHaveLength(0);
    expect(sshMocks.connect).not.toHaveBeenCalled();

    handle.dispose();
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('honours a pool carried by the provider when options omit one', async () => {
    const release = vi.fn();
    const openTunnel = vi.fn(async () => ({ channel: { close: vi.fn() }, release }));
    const pool = { openTunnel } as unknown as JumpHostPool;
    const target = server({ id: 'target-1', host: '10.0.0.20', jumpHostId: 'jump-1' });
    const jump = server({ id: 'jump-1', host: 'bastion.example.com' });

    const handle = await buildSshConnectionHandle(
      target,
      {
        getPassword: async () => 'secret',
        getServer: async (id) => (id === 'jump-1' ? jump : undefined),
        jumpHostPool: pool
      },
      { verify: async () => true }
    );

    expect(openTunnel).toHaveBeenCalledTimes(1);
    handle.dispose();
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('releases the pooled tunnel when the target config cannot be built', async () => {
    const release = vi.fn();
    const pool = {
      openTunnel: vi.fn(async () => ({ channel: { close: vi.fn() }, release }))
    } as unknown as JumpHostPool;
    const target = server({
      id: 'target-1',
      jumpHostId: 'jump-1',
      authType: 'privateKey',
      privateKeyPath: undefined
    });
    const jump = server({ id: 'jump-1', host: 'bastion.example.com' });

    await expect(
      buildSshConnectionHandle(
        target,
        {
          getPassword: async () => 'secret',
          getServer: async (id) => (id === 'jump-1' ? jump : undefined)
        },
        { verify: async () => true },
        { jumpHostPool: pool }
      )
    ).rejects.toThrow('Missing private key path.');
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('routes a two-level jump chain bastion-1 -> bastion-2 -> target and disposes in reverse', async () => {
    const sockA = { hop: 'a-to-b' };
    const sockB = { hop: 'b-to-target' };
    sshMocks.forwardOut
      .mockImplementationOnce((_srcIp, _srcPort, _dstHost, _dstPort, callback) => callback(undefined, sockA))
      .mockImplementationOnce((_srcIp, _srcPort, _dstHost, _dstPort, callback) => callback(undefined, sockB));

    const bastion1 = server({ id: 'bastion-1', host: 'bastion-1.example.com', username: 'ops' });
    const bastion2 = server({ id: 'bastion-2', host: 'bastion-2.example.com', username: 'ops', jumpHostId: 'bastion-1' });
    const target = server({ id: 'app', host: '10.0.0.20', jumpHostId: 'bastion-2' });
    const servers = new Map([
      ['bastion-1', bastion1],
      ['bastion-2', bastion2]
    ]);

    const handle = await buildSshConnectionHandle(
      target,
      {
        getPassword: async () => 'secret',
        getServer: async (id) => servers.get(id)
      },
      { verify: async () => true }
    );

    expect(sshMocks.connect.mock.calls.map((call) => (call as unknown as Array<{ host?: string }>)[0]?.host)).toEqual([
      'bastion-1.example.com',
      'bastion-2.example.com'
    ]);
    expect(sshMocks.forwardOut.mock.calls.map((call) => call[2])).toEqual([
      'bastion-2.example.com',
      '10.0.0.20'
    ]);
    expect(handle.config).toMatchObject({ host: '10.0.0.20', sock: sockB });

    handle.dispose();
    // The nearest client is closed first, then the outer bastion: the tunnel must not
    // disappear from under a client that is still using it.
    expect(sshMocks.end).toHaveBeenCalledTimes(2);
  });

  it('refuses a jump-host cycle with the full path', async () => {
    const a = server({ id: 'a', jumpHostId: 'b' });
    const b = server({ id: 'b', jumpHostId: 'a' });
    await expect(
      buildSshConnectionHandle(
        a,
        {
          getPassword: async () => 'secret',
          getServer: async (id) => (id === 'a' ? a : b)
        },
        { verify: async () => true }
      )
    ).rejects.toThrow('Jump host cycle detected: a -> b -> a');
  });

  it('throws a clear error when the jump host does not exist', async () => {
    await expect(
      buildSshConnectionHandle(
        server({ jumpHostId: 'missing-jump' }),
        {
          getPassword: async () => 'secret',
          getServer: async () => undefined
        },
        { verify: async () => true }
      )
    ).rejects.toThrow('Jump host "missing-jump" was not found.');
  });

  it('answers a jump host keyboard-interactive round through the injected prompt', async () => {
    const fakeSock = { readable: true };
    sshMocks.forwardOut.mockImplementationOnce((_srcIp, _srcPort, _dstHost, _dstPort, callback) => {
      callback(undefined, fakeSock);
    });
    const finished: string[][] = [];
    sshMocks.connect.mockImplementationOnce(function (this: {
      handlers: Record<string, (...args: never[]) => void>;
    }) {
      const handler = this.handlers['keyboard-interactive'] as unknown as (
        name: string,
        instructions: string,
        lang: string,
        prompts: Array<{ prompt: string; echo?: boolean }>,
        finish: (responses: string[]) => void
      ) => void;
      handler('2FA', '', '', [{ prompt: 'Verification code:', echo: false }], (responses) => {
        finished.push(responses);
        this.handlers.ready();
      });
    });

    const target = server({ id: 'target-1', host: '10.0.0.20', jumpHostId: 'jump-1' });
    const jump = server({ id: 'jump-1', host: 'bastion.example.com' });
    const prompt = vi.fn(async () => ['123456']);

    const handle = await buildSshConnectionHandle(
      target,
      {
        getPassword: async () => 'secret',
        getServer: async (id) => (id === 'jump-1' ? jump : undefined)
      },
      { verify: async () => true },
      { keyboardInteractivePrompt: prompt }
    );

    expect(prompt).toHaveBeenCalledWith({
      name: '2FA',
      instructions: '',
      prompts: [{ prompt: 'Verification code:', echo: false }]
    });
    expect(finished).toEqual([['123456']]);
    expect(handle.config).toMatchObject({ host: '10.0.0.20', sock: fakeSock });
  });

  it('rejects a jump host keyboard-interactive request instead of hanging when no prompt exists', async () => {
    sshMocks.connect.mockImplementationOnce(function (this: {
      handlers: Record<string, (...args: never[]) => void>;
    }) {
      const handler = this.handlers['keyboard-interactive'] as unknown as (
        name: string,
        instructions: string,
        lang: string,
        prompts: Array<{ prompt: string; echo?: boolean }>,
        finish: (responses: string[]) => void
      ) => void;
      handler('2FA', '', '', [{ prompt: 'Verification code:', echo: false }], () => undefined);
    });

    const target = server({ id: 'target-1', host: '10.0.0.20', jumpHostId: 'jump-1' });
    const jump = server({ id: 'jump-1', host: 'bastion.example.com' });

    await expect(
      buildSshConnectionHandle(
        target,
        {
          getPassword: async () => 'secret',
          getServer: async (id) => (id === 'jump-1' ? jump : undefined)
        },
        { verify: async () => true }
      )
    ).rejects.toThrow(
      'The server requested keyboard-interactive authentication, but no interactive prompt is available in this context.'
    );
    expect(sshMocks.end).toHaveBeenCalled();
  });

  it('keeps chainIds strictly upstream across two-level chains (never polluting outer bastions with downstream ids)', async () => {
    const b1 = server({ id: 'bastion-1', host: 'b1.example.com' });
    const b2 = server({ id: 'bastion-2', host: 'b2.example.com', jumpHostId: 'bastion-1' });
    const target = server({ id: 'target-app', host: '10.0.0.99', jumpHostId: 'bastion-2' });
    const map = new Map([
      ['bastion-1', b1],
      ['bastion-2', b2]
    ]);
    const poolCalls: Array<{ jumpId: string; passedChainIds: readonly string[] | undefined; upstreamChainIds: readonly string[] | undefined }> = [];
    const pool = {
      openTunnel: vi.fn(async (jump: ServerConfig, _h: string, _p: number, opts: { chainIds?: readonly string[]; createUpstreamHandle: () => Promise<{ chainIds?: readonly string[]; dispose: () => void }> }) => {
        const up = await opts.createUpstreamHandle();
        poolCalls.push({ jumpId: jump.id, passedChainIds: opts.chainIds, upstreamChainIds: up.chainIds });
        return {
          channel: { close: vi.fn() },
          release: () => up.dispose(),
          chainIds: [...new Set([...(opts.chainIds ?? []), ...(up.chainIds ?? [])])]
        };
      })
    } as unknown as JumpHostPool;

    const pooledHandle = await buildSshConnectionHandle(
      target,
      { getPassword: async () => 'secret', getServer: async (id) => map.get(id) },
      { verify: async () => true },
      { jumpHostPool: pool }
    );
    expect(poolCalls).toEqual([
      { jumpId: 'bastion-1', passedChainIds: ['bastion-1'], upstreamChainIds: [] },
      { jumpId: 'bastion-2', passedChainIds: ['bastion-2'], upstreamChainIds: ['bastion-1'] }
    ]);
    expect(pooledHandle.chainIds).toEqual(expect.arrayContaining(['bastion-2', 'bastion-1']));
    expect(pooledHandle.chainIds).not.toContain('target-app');
    pooledHandle.dispose();

    // Non-pooled path must also keep all upstream hops (both bastion-2 and bastion-1).
    sshMocks.forwardOut.mockImplementation((_si, _sp, _dh, _dp, cb) => cb(undefined, { hop: 'sock' }));
    const directHandle = await buildSshConnectionHandle(
      target,
      { getPassword: async () => 'secret', getServer: async (id) => map.get(id) },
      { verify: async () => true }
    );
    expect(directHandle.chainIds).toEqual(expect.arrayContaining(['bastion-2', 'bastion-1']));
    directHandle.dispose();
  });
});
