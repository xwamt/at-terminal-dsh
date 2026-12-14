import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join as joinPath } from 'node:path';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { platform as currentPlatform, setPlatform } from '../../src/platform/current';
import type { DshDomain, DshDomainSpec } from '../../src/platform/dsh/host';
import { createStateDomainSpec } from '../../src/platform/dsh/state';
import { warmAgentRuntime } from '../../src/platform/dsh/agent';
import { createFakePlatform } from '../core/fakes';
import {
  FakeDomainError,
  MemoryCredentialProvider,
  MemoryStorageDomain,
  RecordingDshLogger
} from '../platform/dsh/host-fakes';

/**
 * Hooks for the host-bundle mock.
 *
 * The platform lifetime is a promise-ordering seam: a fake `createDshPlatform` that parks
 * before resolving proves that disposal waits for a handle that does not exist yet, and a
 * wrapper around the **real** assembly observes the order `sftp.dispose()` → `handle.close()`
 * without replacing the objects those calls act on. The mutable switches keep every other
 * test in this file on the real bundle.
 */
const hostBundleOverrides = vi.hoisted(() => ({
  events: [] as string[],
  wrapPlatformClose: false,
  wrapSftpDispose: false,
  wrapAgentWarmup: false
}));

vi.mock('../../dsh/host.bundle.js', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, any>;
  return {
    ...actual,
    async createDshPlatform(deps: unknown) {
      const handle = await actual.createDshPlatform(deps);
      if (!hostBundleOverrides.wrapPlatformClose) return handle;
      const close = handle.close.bind(handle);
      handle.close = async () => {
        hostBundleOverrides.events.push('platform.close');
        await close();
      };
      return handle;
    },
    createDshSftpApi(options: unknown) {
      const face = actual.createDshSftpApi(options);
      if (!hostBundleOverrides.wrapSftpDispose) return face;
      const dispose = face.dispose.bind(face);
      face.dispose = () => {
        hostBundleOverrides.events.push('sftp.dispose');
        dispose();
      };
      return face;
    },
    createDshAgentToolService(options: unknown) {
      const service = actual.createDshAgentToolService(options);
      if (!hostBundleOverrides.wrapAgentWarmup) return service;
      const warm = service.warmAgentRuntime?.bind(service);
      service.warmAgentRuntime = (logger: unknown) => {
        hostBundleOverrides.events.push('agent.warm');
        const cancel = warm === undefined ? () => {} : warm(logger);
        return () => {
          hostBundleOverrides.events.push('agent.warm.cancel');
          cancel();
        };
      };
      return service;
    }
  };
});

/**
 * A storage domain whose `open()` parks until released.
 *
 * The deferred open is what makes "the plugin was disposed before the assembly settled" a
 * deterministic test rather than a timing accident: `apply()` is synchronous up to the first
 * await inside `createDshPlatform`, and this gate holds it there.
 */
class DeferredOpenStorageDomain extends MemoryStorageDomain {
  private releaseOpen!: () => void;
  private readonly gate = new Promise<void>((resolve) => {
    this.releaseOpen = resolve;
  });
  openCount = 0;
  closeCount = 0;

  override async open<T = unknown>(spec: DshDomainSpec): Promise<DshDomain<T>> {
    this.openCount += 1;
    await this.gate;
    const domain = await super.open<T>(spec);
    const close = domain.close.bind(domain);
    domain.close = async () => {
      this.closeCount += 1;
      await close();
    };
    return domain;
  }

  release(): void {
    this.releaseOpen();
  }
}

/**
 * The Host half's wiring, driven for real.
 *
 * `dsh/index.js` is the file that composes everything — tools, the platform assembly and the
 * channel — and it had no test at all, which is how a resolver that captured `undefined` at
 * registration time shipped: every service call answered "the services are still starting"
 * forever while `ping`, which needs no service, kept working. Reading the source would not
 * have shown it; only calling a service after the assembly settles does.
 *
 * So this asserts the seam rather than the shape: the routes register, the assembly is
 * allowed to finish, and the services answer **afterwards** — the exact sequence the panel
 * performs.
 */

interface Route {
  kind: string;
  path: string;
  handler: (req: unknown, res: unknown) => void;
}

const moduleUrl = pathToFileURL(join(process.cwd(), 'dsh', 'index.js')).href;

let hostHalf: {
  apply: (ctx: unknown, config?: unknown) => void;
  Config: unknown;
  inject: string[];
};
beforeAll(async () => {
  hostHalf = (await import(moduleUrl)) as typeof hostHalf;
});

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

/**
 * Point `DSH_HOME` at a throwaway directory.
 *
 * `dsh/index.js` derives its own data directory from that variable (defaulting to
 * `~/.dsh`) and hands it to the platform as `storageDir`, so without this the test would
 * read — and the services would write — the real installation's imported-private-keys
 * directory. The Host half reads the variable when `apply` runs, not at import, which is
 * what makes redirecting it here effective.
 */
let home: string | undefined;
let previousHome: string | undefined;
beforeEach(async () => {
  previousHome = process.env.DSH_HOME;
  home = await mkdtemp(joinPath(tmpdir(), 'at-dsh-home-'));
  process.env.DSH_HOME = home;
  hostBundleOverrides.events = [];
  hostBundleOverrides.wrapPlatformClose = false;
  hostBundleOverrides.wrapSftpDispose = false;
  hostBundleOverrides.wrapAgentWarmup = false;
});
afterEach(async () => {
  if (previousHome === undefined) delete process.env.DSH_HOME;
  else process.env.DSH_HOME = previousHome;
  if (home !== undefined) await rm(home, { recursive: true, force: true });
});


/**
 * Poll until the assembly has settled, instead of waiting a fixed number of ticks.
 *
 * The storage-domain open is a real async operation whose duration depends on the machine:
 * under load it outran a fixed budget and this test failed for a reason that had nothing to do
 * with the code under test. Polling asserts the *outcome* — the services answer — rather than
 * timing, and it still fails loudly when the resolver is broken, because the answer never
 * becomes ok and the deadline expires with the last failure in hand.
 */
async function waitForServices(
  harness: ReturnType<typeof createHarness>,
  deadlineMs = 5000
) {
  const started = Date.now();
  let last = await callRpc(harness, 'assets.summary');
  while (Date.now() - started < deadlineMs) {
    if (last.json?.ok === true) return last;
    // A rejected assembly stops saying "still starting" and starts giving the real reason;
    // returning on that keeps the failure case fast instead of burning the deadline.
    const message = (last.json?.error as { message?: string } | undefined)?.message;
    if (message !== undefined && message !== 'the services are still starting') return last;
    await new Promise((resolve) => setTimeout(resolve, 10));
    last = await callRpc(harness, 'assets.summary');
  }
  return last;
}

/** @param options.storageDomain lets a test hand in a domain that refuses to open. */
function createHarness(
  options: {
    storageDomain?: MemoryStorageDomain;
    withoutScopedOn?: boolean;
    withJobs?: boolean;
    hostJobTools?: boolean;
  } = {}
) {
  const routes = new Map<string, Route>();
  const upgrades = new Map<string, Route>();
  const tools: Array<{ name?: string; execute?: (...args: any[]) => Promise<any> }> = [];
  /** The `{ when }` each tool was registered with, keyed by tool name. */
  const toolOptions = new Map<string, { when?: (context: any) => Promise<boolean> }>();
  const guards: Array<(exec: any) => string | undefined> = [];
  const logger = new RecordingDshLogger();
  const disposers: Array<() => unknown> = [];
  // Labels keep `disposers` addressable: the lifetime test has to assert on that one
  // disposer's promise, not on the aggregate.
  const effectLabels: Array<string | undefined> = [];
  const injections: string[][] = [];
  // Event listeners, so `tools/result` can be delivered the way the registry delivers it:
  // every observer is called, and whatever one throws is the registry's to swallow.
  const listeners = new Map<string, Set<(...args: any[]) => unknown>>();
  // Which context registered each listener. Cordis dispatches the Loader's event with a
  // fiber filter (`owner.fiber === fiber`), so a listener wrongly placed on an `ctx.inject`
  // child context would never fire in the real host even though an unfiltered fake would
  // still call it. Recording the owner lets `fireForOwner` reproduce that filter.
  const listenerOwners = new WeakMap<(...args: any[]) => unknown, string>();
  // The prompt service. Modelled here because the host half registers into it, and a
  // regression there is invisible until a model request fails: interpolation is strict, and
  // an unknown `{{name}}` throws during assembly.
  const promptSections: Array<{
    name?: string;
    order?: number;
    text?: string | ((context: { scope?: unknown; toolSet?: unknown }) => string);
  }> = [];
  const promptVariables: Array<{ name: string; provider: () => unknown }> = [];

  const webServer = {
    register(route: Route) {
      if (routes.has(route.path)) throw new Error(`webserver: duplicate exact route "${route.path}"`);
      routes.set(route.path, route);
      return () => routes.delete(route.path);
    },
    registerUpgrade(route: Route) {
      if (upgrades.has(route.path)) throw new Error(`webserver: duplicate upgrade route "${route.path}"`);
      upgrades.set(route.path, route);
      return () => upgrades.delete(route.path);
    }
  };

  const systemPrompt = {
    getSectionOrder(name: string) {
      return name === 'TOOL_BASH' ? 1000 : undefined;
    },
    section(spec: {
      name?: string;
      order?: number;
      text?: string | ((context: { scope?: unknown; toolSet?: unknown }) => string);
    }) {
      promptSections.push(spec);
      return () => {
        const index = promptSections.indexOf(spec);
        if (index !== -1) promptSections.splice(index, 1);
      };
    },
    variable(name: string, provider: () => unknown) {
      promptVariables.push({ name, provider });
      return () => {
        const index = promptVariables.findIndex((entry) => entry.name === name);
        if (index !== -1) promptVariables.splice(index, 1);
      };
    }
  };

  const skillCatalog = new Map<string, { name: string; description?: string }>();
  const skills = {
    register(skill: { name: string; description?: string }) {
      if (skillCatalog.has(skill.name)) return () => {};
      skillCatalog.set(skill.name, skill);
      return () => {
        skillCatalog.delete(skill.name);
      };
    },
    async list() {
      return [...skillCatalog.values()].map((skill) => ({ name: skill.name }));
    }
  };

  // The command registry. Modelled because the host half registers into it, and a misspelled
  // service name would otherwise look exactly like a correct wiring in a composition that
  // happens not to mount commands.
  const commandRegistry = new Map<string, { name: string; handler: (input: unknown) => unknown }>();
  const commands = {
    register(definition: { name: string; handler: (input: unknown) => unknown }) {
      if (commandRegistry.has(definition.name)) {
        throw new Error(`command "${definition.name}" is already registered`);
      }
      commandRegistry.set(definition.name, definition);
      return () => commandRegistry.delete(definition.name);
    }
  };

  const storageDomain = options.storageDomain ?? new MemoryStorageDomain();
  const credentials = new MemoryCredentialProvider();
  const jobsService = options.withJobs === true ? { start: () => 'ssh-command-1' } : undefined;

  const makeCtx = (
    extra: Record<string, unknown>,
    fiberId: 'root' | 'child' = 'root'
  ): Record<string, unknown> => {
    const raw: Record<string, unknown> = {
      effect(run: () => unknown, label?: string) {
        const dispose = run();
        if (typeof dispose === 'function') {
          disposers.push(dispose as () => unknown);
          effectLabels.push(label);
        }
        return () => {};
      },
      inject(names: string[], callback: (scoped: unknown) => unknown) {
        injections.push(names);
        // The real container **waits**: a name it cannot satisfy means the callback never
        // runs. Modelling that matters — a harness that always calls back cannot tell
        // `ctx.inject(['systemPrompt'])` from a misspelled service name, which is exactly the
        // bug that shipped a prompt section nobody registered.
        if (!names.every((name) => Object.hasOwn(present, name))) return () => {};
        const scoped = makeCtx({ ...extra, ...present }, 'child');
        // A scoped context without the event API models an older composition: the host half
        // must feature-detect `loader/volatile-update` rather than assume it is there.
        if (options.withoutScopedOn === true) (scoped as any).on = undefined;
        callback(scoped);
        return () => {};
      },
      get(name: string) {
        return (raw as any)[name];
      },
      on(event: string, listener: (...args: any[]) => unknown) {
        const set = listeners.get(event) ?? new Set<(...args: any[]) => unknown>();
        set.add(listener);
        listeners.set(event, set);
        listenerOwners.set(listener, fiberId);
        return () => set.delete(listener);
      },
      logger,
      ...extra
    };

    return new Proxy(raw, {
      get(target, prop, receiver) {
        if (
          typeof prop === 'string' &&
          !(prop in target) &&
          !prop.startsWith('then') &&
          prop !== 'constructor' &&
          prop !== 'inspect' &&
          prop !== 'valueOf' &&
          prop !== 'toString'
        ) {
          throw new Error(`cannot get property "${prop}" without inject`);
        }
        return Reflect.get(target, prop, receiver);
      }
    });
  };

  // `storageDomain` and `credentials` stand in for the Harness's own services, which the
  // default composition mounts. `webServer` is what makes the channel reachable.
  const present: Record<string, unknown> = {
    webServer,
    storageDomain,
    credentials,
    systemPrompt,
    skills,
    commands,
    ...(jobsService === undefined ? {} : { jobs: jobsService })
  };

  const ctx = makeCtx({
    systemPrompt,
    ...(jobsService === undefined ? {} : { jobs: jobsService }),
    tools: {
      register(
        definition: { name?: string; execute?: (...args: any[]) => Promise<any> },
        registrationOptions?: { when?: (context: any) => Promise<boolean> }
      ) {
        tools.push(definition);
        if (definition.name !== undefined && registrationOptions !== undefined) {
          toolOptions.set(definition.name, registrationOptions);
        }
        return () => {
          const index = tools.indexOf(definition);
          if (index !== -1) tools.splice(index, 1);
          if (definition.name !== undefined) toolOptions.delete(definition.name);
        };
      },
      /**
       * The host registry lookup used by the job-tool and prompt `when` logic. Registered
       * plugin tools are always visible here; `hostJobTools` lets a test model the standard
       * preset's own pair.
       */
      get(name: string) {
        const registered = tools.find((tool) => tool.name === name);
        if (registered !== undefined) return registered;
        if (options.hostJobTools === true && (name === 'job_output' || name === 'job_kill')) {
          return { name };
        }
        return undefined;
      },
      // `ctx.tools.guard()` returns the exact disposer that unregisters it, and the host
      // half relies on that: a leaked guard would outlive the plugin and deny its tools
      // after a reload.
      guard(reason: (exec: any) => string | undefined) {
        guards.push(reason);
        return () => {
          const index = guards.indexOf(reason);
          if (index !== -1) guards.splice(index, 1);
        };
      }
    }
  });

  return {
    ctx,
    routes,
    upgrades,
    tools,
    toolOptions,
    guards,
    logger,
    disposers,
    effectLabels,
    injections,
    listeners,
    promptSections,
    promptVariables,
    listenerOwners,
    skillCatalog,
    commandRegistry
  };
}

/** Drive the `/rpc` route the way the browser half does. */
async function callRpc(harness: ReturnType<typeof createHarness>, method: string, params: unknown = {}) {
  const route = harness.routes.get('/dsh-at-terminal/rpc');
  if (route === undefined) throw new Error('the rpc route is not registered');

  const req = new EventEmitter() as EventEmitter & {
    method: string;
    destroy: () => void;
    headers: Record<string, string>;
  };
  req.method = 'POST';
  req.destroy = () => {};
  // The channel's Host/content-type fence runs before dispatch; a bare fake request without
  // these is refused, which is the fence working rather than the wiring being broken.
  req.headers = { host: '127.0.0.1:4321', 'content-type': 'application/json' };

  let status = 0;
  let payload = '';
  const res = {
    writeHead(code: number) {
      status = code;
    },
    end(value?: unknown) {
      payload = value === undefined ? '' : String(value);
    }
  };

  route.handler(req, res);
  req.emit('data', Buffer.from(JSON.stringify({ id: method, method, params })));
  req.emit('end');
  await flush();
  return { status, json: payload === '' ? undefined : JSON.parse(payload) };
}

/** Deliver one registry event the way `ctx.events.dispatch('emit', …)` does. */
function fire(harness: ReturnType<typeof createHarness>, event: string, ...args: unknown[]) {
  for (const listener of harness.listeners.get(event) ?? []) listener(...args);
}

/**
 * Deliver an event with Cordis's per-fiber filter: only listeners registered on `ownerId`
 * receive it. The Loader emits `loader/volatile-update` to one entry's fiber, so a listener
 * on a nested `ctx.inject` fiber is invisible to it; this helper is what makes the test
 * sensitive to that.
 */
function fireForOwner(
  harness: ReturnType<typeof createHarness>,
  event: string,
  ownerId: string,
  ...args: unknown[]
) {
  for (const listener of harness.listeners.get(event) ?? []) {
    if (harness.listenerOwners.get(listener) === ownerId) listener(...args);
  }
}

/**
 * Poll for a file, because the audit append is deliberately not awaited by the observer.
 *
 * `lines` is how many lines the caller is waiting for, and it defaults to "any content". It
 * exists because a second read of an **already non-empty** file returns immediately: the old
 * helper waited for the file to exist, not for the line just fired to land, so a test that
 * fired a second event and re-read in the same tick asserted against one line and failed with
 * `expected [ 'builtin_probe' ] to deeply equal [ 'builtin_probe', 'completed' ]`. The write is
 * asynchronous by design, so the wait belongs here rather than in a sleep at the call site.
 */
async function readWhenReady(file: string, lines = 1, deadlineMs = 2000): Promise<string[]> {
  const started = Date.now();
  for (;;) {
    try {
      const text = await readFile(file, 'utf8');
      const written = text.trim() === '' ? [] : text.trim().split('\n');
      if (written.length >= lines) return written;
    } catch {
      // not there yet
    }
    if (Date.now() - started > deadlineMs) throw new Error(`no audit content at ${file}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('dsh Host half — wiring', () => {
  it('registers the readiness tool and direct ops tools, and the whole route table', () => {
    const harness = createHarness();
    hostHalf.apply(harness.ctx, {});

    expect(harness.tools.map((tool) => tool.name)).toEqual([
      'at_terminal_ping',
      'at_terminal_list_ssh_servers',
      'at_terminal_get_terminal_context',
      'at_terminal_run_remote_command',
      'at_terminal_sftp_list_directory',
      'at_terminal_sftp_stat_path',
      'at_terminal_sftp_read_file',
      'at_terminal_sftp_edit_file',
      'at_terminal_sftp_write_file',
      'at_terminal_sftp_create_file',
      'at_terminal_sftp_create_directory',
      'at_terminal_sftp_rename',
      'at_terminal_sftp_delete',
      'at_terminal_sftp_apply_patch',
      'at_terminal_open_monitor',
      'at_terminal_get_hardware_metrics',
      'at_terminal_get_agent_execution_status',
      'at_terminal_job_output',
      'at_terminal_job_kill'
    ]);
    expect([...harness.routes.keys()].sort()).toEqual(
      [
        '/dsh-at-terminal/events',
        '/dsh-at-terminal/health',
        '/dsh-at-terminal/rpc',
        '/dsh-at-terminal/stream'
      ].sort()
    );
    expect([...harness.upgrades.keys()]).toEqual(['/dsh-at-terminal/ws']);
    // The channel must not mount until the services it needs exist.
    expect(harness.injections).toContainEqual(['webServer', 'storageDomain', 'credentials']);
  });

  it('answers ping before the platform has finished assembling', async () => {
    const harness = createHarness();
    hostHalf.apply(harness.ctx, {});

    const answer = await callRpc(harness, 'ping');
    expect(answer.json?.result).toMatchObject({ pong: true });
  });

  it('reaches the terminal connect path through the bundle without "platform not installed"', async () => {
    // The user-visible failure, pinned at the boundary it happened on. The built
    // bundle's `SshSession.connect()` opens with `t('Connecting to …')`, and `t()`
    // reads the process-wide registry (`src/platform/current.ts`). The dsh root built
    // its bundle without installing it, so every connect died with "platform not
    // installed" — while the whole suite stayed green, because the test setup installs
    // a stand-in in the *source* module graph, which is a different module instance
    // from the copy esbuild inlines into the bundle. That is precisely what hid this.
    //
    // The target port below refuses the connection, so the assertions can be about the
    // registry and the coded failure — not about a reachable SSH host. The code is
    // `connection-refused` (not `connect-failed`) because `sshFailure.ts` classifies what
    // ssh2/Node report; that mapping being live in the shipped bundle is part of the pin.
    const harness = createHarness();
    hostHalf.apply(harness.ctx, {});
    await waitForServices(harness);

    // Same file `dsh/index.js` imports, so this is the very module whose registry
    // `apply()` just installed into.
    const bundle = (await import(pathToFileURL(join(process.cwd(), 'dsh', 'host.bundle.js')).href)) as {
      createDshServerApi(options: { platform: unknown }): {
        save(input: Record<string, unknown>): Promise<{ id: string }>;
      };
      createDshTerminalApi(options: { platform: unknown }): {
        open(options: {
          serverId: string;
          rows: number;
          cols: number;
          emit(event: Record<string, unknown>): void;
        }): Promise<unknown>;
      };
    };

    // The port bundle the domain classes read their storage/credentials from. `t()` is
    // what is under test here, and it reads the bundle's registry — not these.
    const ports = createFakePlatform();
    const saved = await bundle.createDshServerApi({ platform: ports }).save({
      label: 'refused',
      host: '127.0.0.1',
      port: 45999,
      username: 'nobody',
      authType: 'agent'
    });

    const events: Array<Record<string, unknown>> = [];
    await expect(
      bundle.createDshTerminalApi({ platform: ports }).open({
        serverId: saved.id,
        rows: 24,
        cols: 80,
        emit: (event) => events.push(event)
      })
    ).rejects.toMatchObject({ code: 'connection-refused' });

    // Positive proof the registry is installed: this status line is produced by `t()`
    // inside the bundle, before a socket is even attempted.
    const status = events.find((event) => event.type === 'status');
    expect(status).toBeDefined();
    expect(status).toMatchObject({ state: 'connecting' });
    expect(String(status?.text)).toContain('127.0.0.1');
    expect(JSON.stringify(events)).not.toContain('platform not installed');
  });

  it('answers settings.get from the row config — synchronously, without the assembly', async () => {
    // The terminal page reads font size / scrollback / highlight flags through this
    // method. Unlike the service faces it must never say "still starting": the row
    // config is what `apply` was handed, available from the first moment the channel
    // is mounted, and each read goes through the live accessors.
    const harness = createHarness();
    hostHalf.apply(harness.ctx, { terminalFontSize: { get: () => 18 } });

    const answer = await callRpc(harness, 'settings.get');
    expect(answer.json?.ok).toBe(true);
    expect(answer.json?.result).toMatchObject({
      terminalFontSize: 18,
      // Untouched fields fall back to the documented defaults.
      scrollback: 10000,
      semanticHighlight: true,
      zebraStripes: false
    });
  });

  it('serves the services once the assembly settles, rather than reporting "still starting"', async () => {
    // The regression guard. The resolver used to capture the face's value at registration
    // time — which is `undefined` — so every service call failed forever with
    // "the services are still starting" while `ping` kept working.
    const harness = createHarness();
    hostHalf.apply(harness.ctx, {});

    const summary = await waitForServices(harness);
    expect(summary.json?.ok).toBe(true);
    expect(summary.json?.result).toMatchObject({ servers: 0, passwords: 0, privateKeyFiles: 0 });

    const servers = await callRpc(harness, 'servers.list');
    expect(servers.json?.ok).toBe(true);
    expect(servers.json?.result).toMatchObject({ servers: [], groups: [] });
    expect((servers.json?.result as { privateKeyDirectory: string }).privateKeyDirectory).toMatch(
      /imported-private-keys$/
    );

    const saved = await callRpc(harness, 'servers.save', {
      server: {
        label: 'wired',
        host: 'wired.example.com',
        port: 22,
        username: 'ops',
        authType: 'agent',
        keepAliveInterval: 30,
        encoding: 'utf-8'
      }
    });
    expect(saved.json?.ok).toBe(true);

    const after = await callRpc(harness, 'servers.list');
    expect((after.json?.result as { servers: unknown[] }).servers).toHaveLength(1);
  });

  it('serves the SFTP face too, and says `none` rather than failing when no terminal is connected', async () => {
    // The file tree's read is wired like the other faces — resolved per call, from the same
    // assembly — and its "nothing is connected" answer is a **state**, not an error: a panel
    // that received a failure here would render a banner for the ordinary case of opening
    // the page before connecting anything.
    const harness = createHarness();
    hostHalf.apply(harness.ctx, {});
    await waitForServices(harness);

    const answer = await callRpc(harness, 'sftp.list');
    expect(answer.json?.ok).toBe(true);
    expect(answer.json?.result).toMatchObject({ kind: 'none', rootPath: null, entries: [] });

    // `goUp` is the opposite case: there is nowhere to go, and it says so by code.
    const up = await callRpc(harness, 'sftp.goUp');
    expect(up.json?.ok).toBe(false);
    expect(up.json?.error?.code).toBe('no-active-terminal');

    // Cache-only, so it works with nothing connected.
    const refreshed = await callRpc(harness, 'sftp.refresh');
    expect(refreshed.json?.result).toEqual({ refreshed: true });
  });

  it('keeps the channel up and reports the real reason when the assembly fails', async () => {
    // A rejected assembly must not take the channel down with it — the channel is how anyone
    // finds out what went wrong — and the resolver has to stop saying "still starting" and
    // start giving the reason the services will never arrive.
    const broken = new MemoryStorageDomain();
    broken.failNextOpen = new FakeDomainError('backend-not-found', 'backend "json" is not registered');

    const harness = createHarness({ storageDomain: broken });
    hostHalf.apply(harness.ctx, {});

    // The routes exist regardless: that is the whole point of mounting the channel anyway.
    expect(harness.routes.has('/dsh-at-terminal/health')).toBe(true);

    const answer = await waitForServices(harness);
    expect(answer.json?.ok).toBe(false);
    expect(answer.json?.error?.message).toMatch(/json/);
    expect(answer.json?.error?.message).not.toBe('the services are still starting');
  });

  it('renders a disposer that releases the routes', () => {
    const harness = createHarness();
    hostHalf.apply(harness.ctx, {});
    expect(harness.routes.size).toBeGreaterThan(0);
    for (const dispose of harness.disposers) dispose();
    expect(harness.routes.size).toBe(0);
  });

  it('registers all 12 operational tools and resolves them once assembly settles', async () => {
    const harness = createHarness();
    hostHalf.apply(harness.ctx, {});

    expect(harness.tools).toHaveLength(19);
    const pingTool = harness.tools.find((t) => t.name === 'at_terminal_ping');
    expect(pingTool).toBeDefined();

    // Ping works immediately before assembly settles
    const pingRes = await pingTool?.execute?.();
    expect(pingRes).toMatchObject({ plugin: 'at-terminal', ready: true });

    // Operational tools report services are still starting before assembly settles
    const listTool = harness.tools.find((t) => t.name === 'at_terminal_list_ssh_servers');
    expect(listTool).toBeDefined();
    await expect(listTool?.execute?.({}, {})).rejects.toThrow('the services are still starting');

    // Wait for assembly to settle
    await waitForServices(harness);

    // Now list_ssh_servers answers cleanly
    const listRes = await listTool?.execute?.({}, {});
    expect(listRes).toMatchObject({ servers: [] });

    // Add a server via RPC and verify it is visible via the direct agent tool
    await callRpc(harness, 'servers.save', {
      server: {
        label: 'agent-target',
        host: '10.0.0.1',
        port: 22,
        username: 'admin',
        authType: 'agent',
        backgroundConnectionAllowed: true,
        keepAliveInterval: 30,
        encoding: 'utf-8'
      }
    });

    const listResAfter = await listTool?.execute?.({}, {});
    expect(listResAfter.servers).toHaveLength(1);
    expect(listResAfter.servers[0]).toMatchObject({ label: 'agent-target', host: '10.0.0.1' });

    // Terminal context tool answers cleanly
    const contextTool = harness.tools.find((t) => t.name === 'at_terminal_get_terminal_context');
    const contextRes = await contextTool?.execute?.({}, {});
    expect(contextRes).toMatchObject({
      focusedTerminal: null,
      defaultConnectedTerminal: null,
      connectedTerminals: [],
      knownTerminals: []
    });

    // Monitor tools answer cleanly
    const openMonitorTool = harness.tools.find((t) => t.name === 'at_terminal_open_monitor');
    expect(openMonitorTool).toBeDefined();
    const openRes = await openMonitorTool?.execute?.({ target: 'hardware', mode: 'hud' }, {});
    // No browser panel is connected in this harness, so the honest answer is `no-client` —
    // the tool used to answer `opened: true` unconditionally.
    expect(openRes).toMatchObject({ opened: false, target: 'hardware', mode: 'hud', reason: 'no-client' });

    const metricsTool = harness.tools.find((t) => t.name === 'at_terminal_get_hardware_metrics');
    expect(metricsTool).toBeDefined();
    const metricsRes = await metricsTool?.execute?.({ serverId: listResAfter.servers[0].id }, {});
    expect(metricsRes).toMatchObject({ cpuUsagePercent: expect.any(Number), memoryTotalBytes: expect.any(Number) });

    const agentStatusTool = harness.tools.find((t) => t.name === 'at_terminal_get_agent_execution_status');
    expect(agentStatusTool).toBeDefined();
    const statusRes = await agentStatusTool?.execute?.({ limit: 5 }, {});
    expect(statusRes).toMatchObject({ recentAudits: expect.any(Array) });

    // Disposing releases both routes and registered tools
    for (const dispose of harness.disposers) dispose();
    expect(harness.tools).toHaveLength(0);
    // …and the guard, which would otherwise keep denying calls after a reload.
    expect(harness.guards).toHaveLength(0);
  });

  it('mounts the guard and the pre-execute stage before the platform exists', () => {
    // Both are registered outside the `ctx.inject` block, because the denial they carry has
    // to work in a profile whose storage or web carrier never opened. This test reads the
    // registration itself: one guard, one `tools/pre-execute` listener, and the guard decides
    // an unclassified AT Terminal tool rather than letting it through.
    const harness = createHarness();
    hostHalf.apply(harness.ctx, {});

    expect(harness.guards).toHaveLength(1);
    expect(harness.listeners.get('tools/pre-execute')?.size).toBe(1);

    const guard = harness.guards[0];
    expect(guard({ name: 'at_terminal_ping', arguments: {} })).toBeUndefined();
    expect(guard({ name: 'not_ours', arguments: {} })).toBeUndefined();
    expect(guard({ name: 'at_terminal_sftp_delete', arguments: { path: '/srv/logs/a.log' } })).toBeUndefined();
    // Two refusals: an unclassified tool of ours, and a sensitive delete. DSH 0.2.2's
    // `ToolGuard` accepts `{reason, info}`; the reason is what the model reads.
    const unclassified = guard({ name: 'at_terminal_unclassified', arguments: {} }) as unknown as {
      reason: string;
    };
    expect(unclassified.reason).toContain('no row in dsh/policy.js');
    const sensitive = guard({
      name: 'at_terminal_sftp_delete',
      arguments: { path: '/etc/cron.d/backup' }
    }) as unknown as { reason: string };
    expect(sensitive.reason).toContain('sensitive system path');

    for (const dispose of harness.disposers) dispose();
    expect(harness.guards).toHaveLength(0);
    expect(harness.listeners.get('tools/pre-execute')?.size ?? 0).toBe(0);
  });

  it('lands one audit line per at_terminal_* call, and reports `file` as the status source', async () => {
    // The regression this pins: `AgentAuditLog` was written, tested, and never constructed —
    // `agent-audit.jsonl` appeared nowhere in `host.bundle.js`, so "history" was the 50-row
    // in-memory ring and nothing survived a restart.
    const harness = createHarness();
    hostHalf.apply(harness.ctx, {});
    await waitForServices(harness);

    const agent = { session: { id: 'sess-1' } };
    fire(
      harness,
      'tools/result',
      {
        name: 'at_terminal_run_remote_command',
        callId: 'call-1',
        arguments: { command: 'mysql --password=hunter2 -e "select 1"', serverId: 'srv-1' },
        agent
      },
      { isError: false, value: { serverId: 'srv-1', exitCode: 0, durationMs: 42, truncated: false } }
    );

    // An agent-less call is a PTC sub-call: it belongs to no session, so it must not be
    // written into the user's trail.
    fire(
      harness,
      'tools/result',
      {
        name: 'at_terminal_run_remote_command',
        callId: 'call-2',
        arguments: { command: 'rm -rf /', serverId: 'srv-1' }
      },
      { isError: false, value: { serverId: 'srv-1', exitCode: 0, durationMs: 1, truncated: false } }
    );

    // A tool that is not ours must not be audited, even with an agent attached.
    fire(
      harness,
      'tools/result',
      { name: 'bash_run', callId: 'call-3', arguments: {}, agent },
      { isError: false, value: {} }
    );

    const lines = await readWhenReady(joinPath(process.env.DSH_HOME as string, 'at-terminal', 'agent-audit.jsonl'));
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0])).toMatchObject({
      tool: 'run_remote_command',
      serverId: 'srv-1',
      sessionId: 'sess-1',
      reasonCode: 'completed',
      exitCode: 0,
      durationMs: 42
    });
    // Redaction happens before the line is written, not in the reader.
    expect(lines[0]).not.toContain('hunter2');

    const statusTool = harness.tools.find((tool) => tool.name === 'at_terminal_get_agent_execution_status');
    const status = await statusTool?.execute?.({ limit: 5 }, {});
    expect(status).toMatchObject({ source: 'file' });
    expect(status.recentAudits).toHaveLength(1);
    expect(status.recentAudits[0].command).toContain('mysql');
  });

  it('records the built-in hardware probe as builtin_probe, not as a policy-cleared command', async () => {
    // The probe runs a fixed script straight through the executor, so it never meets the
    // command policy. Recording it as `completed` would read as "the policy allowed it",
    // which is the kind of quiet inaccuracy a trail exists to prevent.
    const harness = createHarness();
    hostHalf.apply(harness.ctx, {});
    await waitForServices(harness);

    fire(
      harness,
      'tools/result',
      {
        name: 'at_terminal_get_hardware_metrics',
        callId: 'call-metrics',
        arguments: { serverId: 'srv-1' },
        agent: { session: { id: 'sess-1' } }
      },
      { isError: false, value: { serverId: 'srv-1', cpuUsagePercent: 3, memoryTotalBytes: 1024 } }
    );

    const file = joinPath(process.env.DSH_HOME as string, 'at-terminal', 'agent-audit.jsonl');
    const lines = await readWhenReady(file);
    expect(JSON.parse(lines[0])).toMatchObject({
      tool: 'get_hardware_metrics',
      serverId: 'srv-1',
      reasonCode: 'builtin_probe'
    });

    // Every other successful call keeps `completed`: the distinction is the probe's, not a
    // blanket change to what a success looks like.
    fire(
      harness,
      'tools/result',
      { name: 'at_terminal_ping', callId: 'call-ping', arguments: {}, agent: { session: { id: 'sess-1' } } },
      { isError: false, value: { ready: true } }
    );
    const after = await readWhenReady(file, 2);
    expect(after.map((line) => JSON.parse(line).reasonCode)).toEqual(['builtin_probe', 'completed']);
  });

  it('names the local source of an upload in the generic row, in the service\'s own wording', async () => {
    // `path` names one end of an upload. `SftpAgentService` writes `upload <local> -> <remote>`
    // into its own row, so the observer writing only the remote path would put two spellings of
    // one transfer in one trail — and would drop the local end, which is the file on the
    // operator's own machine and the half an incident review asks about first.
    const harness = createHarness();
    hostHalf.apply(harness.ctx, {});
    await waitForServices(harness);

    const file = joinPath(process.env.DSH_HOME as string, 'at-terminal', 'agent-audit.jsonl');
    const agent = { session: { id: 'sess-1' } };
    const upload = {
      serverId: 'srv-1',
      path: '/opt/at-pc/at-pc-server',
      localPath: '/Users/clkj/at-pc/target/at-pc-server'
    };

    fire(
      harness,
      'tools/result',
      { name: 'at_terminal_sftp_write_file', callId: 'call-upload', arguments: upload, agent },
      { isError: false, value: { ...upload, bytesWritten: 7_692_224, overwritten: false } }
    );

    const lines = await readWhenReady(file);
    expect(JSON.parse(lines[0])).toMatchObject({
      tool: 'sftp_write_file',
      command: 'upload /Users/clkj/at-pc/target/at-pc-server -> /opt/at-pc/at-pc-server',
      path: '/opt/at-pc/at-pc-server',
      serverId: 'srv-1',
      reasonCode: 'completed'
    });

    // A text write has one end and no source to name: the row keeps `path` alone rather than
    // inventing an `upload` line for a call that never read the local disk.
    fire(
      harness,
      'tools/result',
      {
        name: 'at_terminal_sftp_write_file',
        callId: 'call-write',
        arguments: { serverId: 'srv-1', path: '/srv/app.conf', content: 'a=1' },
        agent
      },
      {
        isError: false,
        value: { serverId: 'srv-1', path: '/srv/app.conf', bytesWritten: 4, overwritten: true, localPath: null }
      }
    );
    const textWrite = JSON.parse((await readWhenReady(file, 2))[1]);
    expect(textWrite).toMatchObject({ tool: 'sftp_write_file', path: '/srv/app.conf' });
    expect(textWrite.command).toBeUndefined();

    // A refused upload still names its source. "The agent tried to send this file to that box and
    // the user said no" is the row a review is looking for, and it is the only place that
    // attempt is recorded at all — the call itself ended in an error and left no other trace.
    fire(
      harness,
      'tools/result',
      {
        name: 'at_terminal_sftp_write_file',
        callId: 'call-refused',
        arguments: { serverId: 'srv-1', path: '/root/.ssh/authorized_keys', localPath: '/Users/clkj/.ssh/id_rsa' },
        agent
      },
      { isError: true, error: { message: 'SFTP upload was cancelled.' }, content: [] }
    );
    expect(JSON.parse((await readWhenReady(file, 3))[2])).toMatchObject({
      tool: 'sftp_write_file',
      command: 'upload /Users/clkj/.ssh/id_rsa -> /root/.ssh/authorized_keys',
      reasonCode: 'runtime_error'
    });
  });

  it('records a failed call as runtime_error, and keeps the tool result untouched when the audit fails', async () => {
    const harness = createHarness();
    hostHalf.apply(harness.ctx, {});
    await waitForServices(harness);

    fire(
      harness,
      'tools/result',
      {
        name: 'at_terminal_sftp_read_file',
        callId: 'call-4',
        arguments: { path: '/etc/shadow', serverId: 'srv-1' },
        agent: { session: { id: 'sess-1' } }
      },
      { isError: true, error: { message: 'permission denied' }, content: [] }
    );

    const lines = await readWhenReady(joinPath(process.env.DSH_HOME as string, 'at-terminal', 'agent-audit.jsonl'));
    expect(JSON.parse(lines[0])).toMatchObject({
      tool: 'sftp_read_file',
      path: '/etc/shadow',
      serverId: 'srv-1',
      reasonCode: 'runtime_error'
    });

    // An observer that throws is the registry's business (`notifyResult` catches and logs).
    // What this pins is narrower and more important: a broken audit must not break the call.
    expect(() =>
      fire(harness, 'tools/result', { name: 'at_terminal_ping', get arguments() { throw new Error('boom'); }, agent: {} }, { isError: false, value: {} })
    ).not.toThrow();
    expect(harness.logger.join()).toContain('audit observer failed');
  });

  it('uses a structured policy denial code as the audit reason instead of runtime_error', async () => {
    const harness = createHarness();
    hostHalf.apply(harness.ctx, {});
    await waitForServices(harness);

    fire(
      harness,
      'tools/result',
      {
        name: 'at_terminal_sftp_delete',
        callId: 'call-policy',
        arguments: { path: '/etc/passwd' },
        agent: { session: { id: 'sess-1' } }
      },
      {
        isError: true,
        error: {
          message: 'Refusing to delete "/etc/passwd": it is a sensitive system path.',
          info: { name: 'AtTerminalPolicyError', code: 'sensitive_path_denied' }
        },
        content: []
      }
    );

    const lines = await readWhenReady(joinPath(process.env.DSH_HOME as string, 'at-terminal', 'agent-audit.jsonl'));
    // `ToolGuardDenial.info.code` is persisted by DSH; without reading it the row would say
    // `runtime_error` and an operator could not tell a policy refusal from a dead host.
    expect(JSON.parse(lines[0])).toMatchObject({
      tool: 'sftp_delete',
      reasonCode: 'sensitive_path_denied'
    });
  });

  it('reports `memory` when the audit file has nothing in it yet', async () => {
    const harness = createHarness();
    hostHalf.apply(harness.ctx, {});
    await waitForServices(harness);

    const statusTool = harness.tools.find((tool) => tool.name === 'at_terminal_get_agent_execution_status');
    const status = await statusTool?.execute?.({ limit: 5 }, {});
    // No calls yet: the file does not exist, so the answer is the live ring — and it says so
    // rather than presenting an empty history as evidence.
    expect(status).toMatchObject({ source: 'memory', recentAudits: [] });
  });
  it("gives the services the writing half of the audit trail, not only the reading half", async () => {
    // `readAuditTail` and `audit` are two separate wirings, and for a long time only the
    // first one existed: the status tool could read `agent-audit.jsonl` while every
    // service-side `audit?.record()` was a no-op. Service rows carry no `sessionId` — only
    // the tool-level observer adds one — so the presence of such a row is exactly the
    // evidence that the services were given a recorder.
    const harness = createHarness();
    hostHalf.apply(harness.ctx, {});
    await waitForServices(harness);

    const runTool = harness.tools.find((tool) => tool.name === "at_terminal_run_remote_command");
    await expect(
      runTool?.execute?.({ serverId: "active", command: "uptime" }, { signal: undefined })
    ).rejects.toThrow(/No connected active SSH terminal/);

    const file = joinPath(process.env.DSH_HOME as string, "at-terminal", "agent-audit.jsonl");
    const rows: Array<Record<string, unknown>> = [];
    for (let attempt = 0; attempt < 100 && rows.length === 0; attempt += 1) {
      try {
        const text = await readFile(file, "utf8");
        for (const line of text.split("\n")) {
          if (line.trim() !== "") rows.push(JSON.parse(line) as Record<string, unknown>);
        }
      } catch {
        // The append is fire-and-forget, so the file may not exist yet.
      }
      if (rows.length === 0) await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.some((row) => row.sessionId === undefined)).toBe(true);
  });

  it("registers the guidance section, and its variable before the text that references it", async () => {
    const harness = createHarness();
    hostHalf.apply(harness.ctx, {});
    await waitForServices(harness);

    // Interpolation is strict: an unregistered `{{name}}` throws during assembly, which
    // fails every model request rather than one tool call. So the variable must exist.
    expect(harness.promptVariables.map((entry) => entry.name)).toEqual([
      "at_terminal_trust",
      "at_terminal_active_target"
    ]);
    expect(harness.promptSections).toHaveLength(1);

    const [section] = harness.promptSections;
    expect(section.name).toBe("tool:at-terminal");
    // The order is read from the host table, never written as a literal here.
    expect(section.order).toBe(1000);
    // R4: the text is a function of the step's admitted tool set, not a static string.
    expect(typeof section.text).toBe("function");
    const visibleText = (section.text as (context: unknown) => string)({
      scope: {},
      toolSet: { view: () => new Map([["at_terminal_run_remote_command", {}]]) }
    });
    expect(visibleText).toContain("{{at_terminal_trust}}");
    expect(visibleText).toContain("{{at_terminal_active_target}}");
    const emptyText = (section.text as (context: unknown) => string)({
      scope: {},
      toolSet: {
        view: () =>
          new Map([
            ["at_terminal_ping", {}],
            ["at_terminal_list_ssh_servers", {}],
            ["at_terminal_get_terminal_context", {}],
            ["at_terminal_get_agent_execution_status", {}]
          ])
      }
    });
    expect(emptyText).toBe("");

    // `assemble()` calls providers synchronously — a promise here would interpolate as
    // "[object Promise]" rather than fail, which is the worse outcome.
    for (const variable of harness.promptVariables) {
      expect(typeof variable.provider()).toBe("string");
    }

    // The same fact, through the channel a caller actually has: `ping` reports whether the
    // section reached the host, because the assembled prompt is written nowhere readable.
    const ping = harness.tools.find((tool) => tool.name === "at_terminal_ping");
    const status = await ping?.execute?.({}, {});
    expect(status.promptSection).toBe("registered (order 1000)");

    // A leaked section outlives a reload and would be joined into the next assembly twice.
    for (const dispose of harness.disposers) dispose();
    expect(harness.promptSections).toHaveLength(0);
    expect(harness.promptVariables).toHaveLength(0);
  });

  it("registers the runtime skills, and ping reports what the catalog actually holds", async () => {
    const harness = createHarness();
    hostHalf.apply(harness.ctx, {});
    await waitForServices(harness);

    expect([...harness.skillCatalog.keys()].sort()).toEqual([
      "at-terminal-incident-log",
      "at-terminal-inspection",
      "at-terminal-remote-edit",
      "at-terminal-safe-change"
    ]);

    // The verification is asynchronous (it reads the catalog), so poll the value the model
    // would see rather than asserting on a status that may not have been written yet.
    const ping = harness.tools.find((tool) => tool.name === "at_terminal_ping");
    let status = "";
    for (let attempt = 0; attempt < 50; attempt += 1) {
      status = (await ping?.execute?.({}, {}))?.runtimeSkills ?? "";
      if (status.includes("catalog confirms")) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(status).toBe("registered 4/4 (catalog confirms)");
  });

  it("registers both slash commands, and a second apply keeps the first ones", async () => {
    const harness = createHarness();
    hostHalf.apply(harness.ctx, {});
    await waitForServices(harness);

    expect([...harness.commandRegistry.keys()].sort()).toEqual(["ssh-audit", "ssh-metrics"]);

    // Applying the same bundle twice must not take the plugin down: the host throws on a
    // duplicate name, so the registry helper has to absorb it.
    expect(() => hostHalf.apply(harness.ctx, {})).not.toThrow();
    expect([...harness.commandRegistry.keys()].sort()).toEqual(["ssh-audit", "ssh-metrics"]);
  });

  it("hides the plugin job tools where the standard preset already supplies job_output/job_kill", async () => {
    // R3: the duplicated pair is only a fallback. With a job registry and the host's own
    // tools in view, registering ours too would give the model two competing controls.
    const harness = createHarness({ withJobs: true, hostJobTools: true });
    hostHalf.apply(harness.ctx, {});
    const when = harness.toolOptions.get("at_terminal_job_output")?.when;
    expect(when).toBeDefined();
    await expect(when?.({ agent: { id: "agent-1" }, signal: undefined })).resolves.toBe(false);
    expect(harness.toolOptions.get("at_terminal_job_kill")?.when).toBe(when);
  });

  it("keeps the plugin job tools visible in a fallback composition with no host job tools", async () => {
    const harness = createHarness({ withJobs: true });
    hostHalf.apply(harness.ctx, {});
    const when = harness.toolOptions.get("at_terminal_job_output")?.when;
    await expect(when?.({ agent: { id: "agent-1" }, signal: undefined })).resolves.toBe(true);
  });

  it("hides both job tools when the composition has no job registry to serve them", async () => {
    const harness = createHarness({ hostJobTools: true });
    hostHalf.apply(harness.ctx, {});
    const when = harness.toolOptions.get("at_terminal_job_output")?.when;
    await expect(when?.({ agent: { id: "agent-1" }, signal: undefined })).resolves.toBe(false);
  });

  it("keeps every server tool visible until the inventory has been read (fail-open)", async () => {
    // `knownServerCount === undefined` is "not read yet", not "no servers": hiding on the
    // first turn of a session that does have servers would be the worse failure.
    const harness = createHarness();
    hostHalf.apply(harness.ctx, {});
    const when = harness.toolOptions.get("at_terminal_run_remote_command")?.when;
    expect(when).toBeDefined();
    await expect(when?.({ signal: undefined })).resolves.toBe(true);
  });

  it("hides apply_patch unless enableApplyPatch is true, and follows the server count", async () => {
    const off = createHarness();
    hostHalf.apply(off.ctx, {});
    const offWhen = off.toolOptions.get("at_terminal_sftp_apply_patch")?.when;
    expect(offWhen).toBeDefined();
    await expect(offWhen?.({ signal: undefined })).resolves.toBe(false);

    const on = createHarness();
    hostHalf.apply(on.ctx, { enableApplyPatch: { get: () => true } });
    const onWhen = on.toolOptions.get("at_terminal_sftp_apply_patch")?.when;
    // Unread inventory is fail-open; once the empty server list is known it must hide.
    await expect(onWhen?.({ signal: undefined })).resolves.toBe(true);
    await waitForServices(on);
    await expect(onWhen?.({ signal: undefined })).resolves.toBe(false);
  });

  it("shows only the four resident tools once the empty inventory is known, and saves ≥60% schema", async () => {
    const harness = createHarness();
    hostHalf.apply(harness.ctx, {});
    await waitForServices(harness);

    const runWhen = harness.toolOptions.get("at_terminal_run_remote_command")?.when;
    await expect(runWhen?.({ signal: undefined })).resolves.toBe(false);
    for (const name of [
      "at_terminal_ping",
      "at_terminal_list_ssh_servers",
      "at_terminal_get_terminal_context",
      "at_terminal_get_agent_execution_status"
    ]) {
      // Resident tools carry no condition at all; that is what keeps them visible.
      expect(harness.toolOptions.has(name)).toBe(false);
    }

    const visible: typeof harness.tools = [];
    for (const tool of harness.tools) {
      const when = tool.name === undefined ? undefined : harness.toolOptions.get(tool.name)?.when;
      if (when === undefined || (await when({ signal: undefined }))) visible.push(tool);
    }
    expect(visible.map((tool) => tool.name)).toEqual([
      "at_terminal_ping",
      "at_terminal_list_ssh_servers",
      "at_terminal_get_terminal_context",
      "at_terminal_get_agent_execution_status"
    ]);

    const size = (list: typeof harness.tools) =>
      JSON.stringify(
        list.map(({ name, description, parameters }: any) => ({ name, description, parameters }))
      ).length;
    const baseline = size(harness.tools);
    // Fixed baseline from the 19-tool build (A1 adds the opt-in apply_patch definition);
    // the ratio is the R4 budget, not a snapshot.
    expect(baseline).toBe(6842);
    expect(1 - size(visible) / baseline).toBeGreaterThanOrEqual(0.6);
  });

  it("switches the server tools on when a server is saved, without waiting for a list call", async () => {
    const harness = createHarness();
    hostHalf.apply(harness.ctx, {});
    await waitForServices(harness);

    const when = harness.toolOptions.get("at_terminal_run_remote_command")?.when;
    await expect(when?.({ signal: undefined })).resolves.toBe(false);

    await callRpc(harness, "servers.save", {
      server: {
        label: "first",
        host: "10.0.0.9",
        port: 22,
        username: "ops",
        authType: "agent",
        keepAliveInterval: 30,
        encoding: "utf-8"
      }
    });

    await expect(when?.({ signal: undefined })).resolves.toBe(true);
  });

  it("closes a platform whose assembly resolves after the plugin was disposed — exactly once", async () => {
    // The race DSH 0.2.2's update/rollback path hits: the plugin is torn down while
    // `createDshPlatform` is still opening `at_terminal_state`. The lifetime disposer must
    // wait for the handle to appear and close it, or the next instance gets `already-open`.
    const domain = new DeferredOpenStorageDomain();
    const harness = createHarness({ storageDomain: domain });
    hostHalf.apply(harness.ctx, {});

    // `apply()` ran synchronously into `storageDomain.open`, which is parked on the gate.
    expect(domain.openCount).toBe(1);

    const disposals = harness.disposers.map((dispose) => dispose());
    const lifetimeIndex = harness.effectLabels.indexOf("at-terminal: platform lifetime");
    expect(lifetimeIndex).toBeGreaterThanOrEqual(0);

    // The disposer must still be waiting while the assembly is parked: returning nothing
    // (the pre-C4 `void handle.close()`) would settle immediately and let the next instance
    // race the still-reserved storage domain.
    const lifetimeDisposal = disposals[lifetimeIndex];
    const outcome = await Promise.race([
      Promise.resolve(lifetimeDisposal).then(
        () => "settled",
        () => "settled"
      ),
      flush().then(() => "pending")
    ]);
    expect(outcome).toBe("pending");

    domain.release();
    await Promise.allSettled(disposals);
    await flush();

    // One close, not zero (leaked domain) and not two (double teardown).
    expect(domain.closeCount).toBe(1);

    // The reserved name is free again: a new plugin instance can open the same domain.
    await expect(domain.open(createStateDomainSpec())).resolves.toBeDefined();
  });

  it("disposes SFTP before closing the platform on the normal path", async () => {
    hostBundleOverrides.wrapSftpDispose = true;
    hostBundleOverrides.wrapPlatformClose = true;
    const harness = createHarness();
    hostHalf.apply(harness.ctx, {});
    await waitForServices(harness);

    const disposals = harness.disposers.map((dispose) => dispose());
    await Promise.allSettled(disposals);

    // Order is load-bearing: the SFTP manager's connections emit through the platform's
    // notifier, so they must be gone before the platform is closed.
    expect(hostBundleOverrides.events).toEqual(["sftp.dispose", "platform.close"]);
  });

  it("skips the default agent warm-up timer under Vitest", () => {
    vi.useFakeTimers();
    try {
      const loadSsh2 = vi.fn(async () => undefined);
      const loadPolicy = vi.fn(async () => undefined);
      const cancel = warmAgentRuntime({ loadSsh2, loadPolicy });

      expect(vi.getTimerCount()).toBe(0);
      cancel();
    } finally {
      vi.useRealTimers();
    }
  });

  it("schedules the warm-up at 50ms, loads both runtimes, and cancels the timer", async () => {
    let fire!: () => void;
    const cancelTimer = vi.fn();
    const schedule = vi.fn((callback: () => void, delayMs: number) => {
      expect(delayMs).toBe(50);
      fire = callback;
      return cancelTimer;
    });
    const loadSsh2 = vi.fn(async () => undefined);
    const loadPolicy = vi.fn(async () => undefined);

    const cancel = warmAgentRuntime({ schedule, loadSsh2, loadPolicy });
    expect(schedule).toHaveBeenCalledTimes(1);

    fire();
    await flush();
    expect(loadSsh2).toHaveBeenCalledTimes(1);
    expect(loadPolicy).toHaveBeenCalledTimes(1);

    cancel();
    expect(cancelTimer).toHaveBeenCalledTimes(1);
  });

  it("does not warm a disposed service and logs failures instead of throwing", async () => {
    let fireDisposed!: () => void;
    const disposedLoad = vi.fn(async () => undefined);
    warmAgentRuntime({
      schedule: (callback) => {
        fireDisposed = callback;
        return () => {};
      },
      isDisposed: () => true,
      loadSsh2: disposedLoad,
      loadPolicy: disposedLoad
    });
    fireDisposed();
    await flush();
    expect(disposedLoad).not.toHaveBeenCalled();

    let fireFailure!: () => void;
    const logger = { warn: vi.fn() };
    const failing = vi.fn(async () => {
      throw new Error("warm-up boom");
    });
    warmAgentRuntime({
      schedule: (callback) => {
        fireFailure = callback;
        return () => {};
      },
      logger,
      loadSsh2: failing,
      loadPolicy: failing
    });
    fireFailure();
    await flush();
    expect(logger.warn).toHaveBeenCalledTimes(2);
  });

  it("schedules the agent warm-up once services are assembled and cancels it during teardown", async () => {
    hostBundleOverrides.wrapAgentWarmup = true;
    const harness = createHarness();
    hostHalf.apply(harness.ctx, {});
    await waitForServices(harness);

    expect(hostBundleOverrides.events).toContain("agent.warm");

    const disposals = harness.disposers.map((dispose) => dispose());
    await Promise.allSettled(disposals);

    expect(hostBundleOverrides.events).toContain("agent.warm.cancel");
  });
});

describe("dialog language volatile updates", () => {
  afterEach(() => {
    // `createDshPlatform` publishes itself into the process-wide slot; hand the test fake
    // back for whatever runs next.
    setPlatform(createFakePlatform());
  });

  it("re-reads dialogLanguage on loader/volatile-update and refills the captured dictionary", async () => {
    let setting = "zh-CN";
    const harness = createHarness();
    hostHalf.apply(harness.ctx, { dialogLanguage: { get: () => setting } });
    await waitForServices(harness);

    const before = await callRpc(harness, "state.get");
    expect(before.json?.result.dialogLanguage).toMatchObject({ setting: "zh-CN", language: "zh-CN" });
    expect((before.json?.result.dialogLanguage as { strings: number }).strings).toBeGreaterThan(0);
    // The platform captured the dictionary object: a Chinese system really renders Chinese.
    expect(currentPlatform().localization.t("Allow Once")).toBe("仅允许本次");

    setting = "en";
    fireForOwner(harness, "loader/volatile-update", "root", [["dialogLanguage"]]);

    const after = await callRpc(harness, "state.get");
    expect(after.json?.result.dialogLanguage).toMatchObject({ setting: "en", language: "en", strings: 0 });
    // `Object.assign` on the same object is what makes the already-assembled platform follow;
    // replacing the object instead would leave `localization` speaking Chinese.
    expect(currentPlatform().localization.t("Allow Once")).toBe("Allow Once");
  });

  it("does not react to an unrelated volatile path", async () => {
    let setting = "zh-CN";
    const harness = createHarness();
    hostHalf.apply(harness.ctx, { dialogLanguage: { get: () => setting } });
    await waitForServices(harness);

    setting = "en";
    fireForOwner(harness, "loader/volatile-update", "root", [["terminalFontSize"]]);

    const state = await callRpc(harness, "state.get");
    expect(state.json?.result.dialogLanguage).toMatchObject({
      setting: "zh-CN",
      language: "zh-CN"
    });
    expect((state.json?.result.dialogLanguage as { strings: number }).strings).toBeGreaterThan(0);
  });

  it("keeps activating when the scoped context has no loader event API", async () => {
    // Older host: `loader/volatile-update` does not exist. Registration is feature-detected,
    // so the plugin keeps its activation-time behaviour instead of failing to start.
    const harness = createHarness({ withoutScopedOn: true });
    hostHalf.apply(harness.ctx, { dialogLanguage: { get: () => "en" } });
    await waitForServices(harness);

    const state = await callRpc(harness, "state.get");
    expect(state.json?.result.dialogLanguage).toMatchObject({ setting: "en", language: "en", strings: 0 });
  });

  it("reads PTC registered() tools for the prompt section when getAll() only returns run_code", async () => {
    const harness = createHarness();
    const registered = new Map<string, unknown>();
    (harness.ctx.tools as Record<string, unknown>).register = vi.fn((def: { name: string }) => {
      registered.set(def.name, def);
      return () => registered.delete(def.name);
    });
    // Simulate PTC root: getAll() returns only run_code, while registered() answers bound tools.
    (harness.ctx.tools as Record<string, unknown>).getAll = vi.fn(() => [{ name: "run_code" }]);
    (harness.ctx.tools as Record<string, unknown>).registered = vi.fn((name: string) => registered.get(name));

    hostHalf.apply(harness.ctx, {});
    await waitForServices(harness);

    const promptSectionEntry = harness.promptSections.at(-1) as {
      text: (ctx: { scope: unknown }) => string;
    };
    const rendered = promptSectionEntry.text({ scope: {} });
    expect(rendered).toContain("at_terminal_run_remote_command");
    expect(rendered).toContain("sftp_read_file");
    expect((harness.ctx.tools as { registered: ReturnType<typeof vi.fn> }).registered).toHaveBeenCalled();
  });
});

