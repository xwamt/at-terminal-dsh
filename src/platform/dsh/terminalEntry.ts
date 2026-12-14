/**
 * The opt-in bundle's plugin: register the `ssh` PTY backend.
 *
 * This is a **separate cordis row** from `dsh/index.js`, loaded inside a group that isolates
 * `terminals` (see `terminal-ssh/cordis.patch.yml`). The isolation is what makes the feature
 * opt-in and additive: that group gets its own `@deepseek-ai/dsh-terminal` registry and its own
 * copy of `dsh-tool-terminal`, so a profile without this bundle behaves exactly as before, and
 * one with it gains `terminal_*` tools that speak SSH — without touching the right-sidebar
 * terminal, which is a different subsystem (`api-terminal-controller` does not consume
 * `ctx.terminals`).
 *
 * ## Where the server comes from
 *
 * `terminal_open` takes `{ type, name?, cwd? }` — verified in `dsh-tool-terminal` 0.2.1-rc.2,
 * there is **no** `serverId` parameter. So `name` is the selector, and this entry resolves it
 * against the configured servers by **id first, then label**. Labels are accepted because a
 * model reading `at_terminal_list_ssh_servers` sees labels and ids, and forcing it to copy an id
 * it was never shown would be a coin flip per call. Ambiguity is refused, never resolved: two
 * servers can share a label, and silently picking one is exactly the bug S5-04 removed from the
 * tool layer.
 *
 * ## The platform, and why this borrows instead of building
 *
 * `src/platform/current.ts` holds one process-wide `Platform`, and `createDshPlatform()`
 * installs it. The first version of this entry treated "no platform yet" as "assemble one",
 * which looked defensive and was wrong on the real Harness: `ctx.storageDomain.open()` is
 * **exclusive**, so the second assembly died with `domain 'at_terminal_state' is already open`
 * and every `terminal_open` returned that error. There is no correct second assembly — the
 * domain belongs to the process, not to a bundle.
 *
 * So this entry only ever **borrows**: it reads the installed platform, or waits for the host
 * bundle's in-flight assembly (`pendingPlatformAssembly`), and otherwise fails with a sentence
 * that names the fix (enable AT Terminal). That is not a degraded mode — this bundle declares
 * `@at-series/dsh-at-terminal` as a peer and has no server list, credentials or SSH layer of its
 * own.
 */

import { StringDecoder } from 'node:string_decoder';

import { createDshServerApi, createDshTerminalApi } from './services';
import type { Platform } from '../../core/ports';
import type { JumpHostPool } from '../../ssh/JumpHostPool';
import { pendingPlatformAssembly, platform } from '../../platform/current';
import { createSshTerminalBackend, type SshConnection } from './terminalBackend/sshBackend';

/**
 * The backend factory is exported for the install-time contract gate: `verify.mjs` builds a
 * real operation from `terminal.bundle.js` and asserts the `TerminalSendOperation` methods
 * the Host's background-job adapter calls. Exporting it adds no behaviour to the loader row.
 */
export { createSshTerminalBackend } from './terminalBackend/sshBackend';

/** Plugin name, as it appears in the loader tree. */
export const name = 'at-terminal-ssh-backend';

/** Without the registry there is nothing to register into. */
export const inject = ['terminals'];

/** Geometry requested when the SSH session opens a pty. */
const ROWS = 40;
const COLS = 120;

interface ServerRow {
  id: string;
  label: string;
  /** Mirrors the server form's "Allow background connections" switch. */
  backgroundConnectionAllowed?: boolean;
}

/**
 * The platform object is shared across the two bundles through `globalThis`, and the host
 * entry publishes its live `TerminalContextRegistry` on it. Read the optional property rather
 * than importing the host bundle: the opt-in bundle must stay loadable on its own.
 */
interface PlatformWithTerminalContext extends Platform {
  terminalContext?: {
    getSnapshot(): { connectedTerminals: Array<{ serverId?: string }> };
  };
}

/**
 * An agent-opened persistent SSH terminal is a background connection: it is not a tab in the
 * user's AT Terminal panel, so the same rule that gates one-shot commands applies. A server
 * with a panel terminal already connected is usable because the user established that
 * connection themselves.
 */
export function assertServerAllowsAgentTerminal(server: ServerRow, connected: boolean): void {
  if (connected || server.backgroundConnectionAllowed === true) return;
  throw new Error(
    `SSH server "${server.id}" does not allow background connections. ` +
      'Ask the user to enable "Allow background connections" on the AT Terminal server edit form, ' +
      'or open a terminal tab for that server in the AT Terminal panel.'
  );
}

interface TerminalEvent {
  type: string;
  data?: string;
  state?: string;
}

/** A decoder the Agent PTY face uses to turn raw SSH bytes into text. */
export interface AgentPtyTextDecoder {
  write(data: Buffer): void;
  /** Flush a trailing partial code point; safe to call more than once. */
  end(): void;
}

/**
 * Streaming UTF-8 decode for the Agent PTY face.
 *
 * SSH `data` events are arbitrary byte boundaries: a three-byte Chinese character can arrive
 * as `[... first 2 bytes]` + `[last byte]`, and decoding each chunk independently with
 * `Buffer.toString('utf8')` would turn both halves into U+FFFD. `StringDecoder` keeps the
 * incomplete sequence until the next chunk or `end()`.
 *
 * Exported as a small seam so the split-packet behaviour can be tested without dialing SSH.
 */
export function createAgentPtyTextDecoder(handlers: { output(text: string): void }): AgentPtyTextDecoder {
  const decoder = new StringDecoder('utf8');
  return {
    write(data: Buffer): void {
      const text = decoder.write(data);
      if (text.length > 0) handlers.output(text);
    },
    end(): void {
      const text = decoder.end();
      if (text.length > 0) handlers.output(text);
    }
  };
}

interface TerminalApi {
  open(options: {
    serverId: string;
    rows: number;
    cols: number;
    emit(event: TerminalEvent): void;
    outputRaw?(data: Buffer): void;
  }): Promise<{ write(data: string): void; close(): void; terminalId: string }>;
  dispose?(): void;
}

/**
 * Turn the model-supplied `name` into a server id.
 *
 * Exported for the test: the three outcomes (id hit, unique label, ambiguous/unknown) are the
 * whole contract of the selector, and they are cheaper to assert here than through a live
 * `terminal_open`.
 */
export function resolveServerByName(servers: ServerRow[], name: string): ServerRow {
  const exactId = servers.find((server) => server.id === name);
  if (exactId !== undefined) return exactId;
  const byLabel = servers.filter((server) => server.label === name);
  if (byLabel.length === 1) return byLabel[0] as ServerRow;
  if (byLabel.length > 1) {
    throw new Error(
      `at-terminal: ${byLabel.length} servers are labelled "${name}" (${byLabel
        .map((server) => server.id)
        .join(', ')}); pass the server id instead.`
    );
  }
  const known = servers.slice(0, 8).map((server) => `${server.id} (${server.label})`);
  throw new Error(
    `at-terminal: no SSH server matches "${name}". Known servers: ${known.join(', ')}${
      servers.length > known.length ? `, +${servers.length - known.length} more` : ''
    }.`
  );
}

/**
 * The platform this entry borrows.
 *
 * Waiting for a pending assembly matters more than it looks: `terminal_open` is usually the
 * first thing a model calls after a restart, and the host bundle's assembly is asynchronous, so
 * "no platform" is a normal state for a few hundred milliseconds rather than a missing plugin.
 */
async function borrowedPlatform(): Promise<Platform> {
  try {
    return platform();
  } catch (absent) {
    const pending = pendingPlatformAssembly();
    if (pending !== undefined) {
      await pending;
      try {
        return platform();
      } catch {
        // Assembled and failed; fall through to the actionable error below.
      }
    }
    throw new Error(
      'at-terminal: terminal_open needs the AT Terminal bundle enabled in this profile — the ' +
        'server list, stored credentials and SSH layer all live there. Enable "AT Terminal" and ' +
        `restart the Harness. (${(absent as Error).message})`
    );
  }
}

/** Everything a spawn needs, assembled once on first use. */
interface Prepared {
  api: TerminalApi;
  servers: () => Promise<ServerRow[]>;
  isServerConnected: (serverId: string) => boolean;
}

/** Bind the borrow to the two faces a spawn needs. */
async function assemble(): Promise<Prepared> {
  const resolved = await borrowedPlatform();
  const serverApi = createDshServerApi({ platform: resolved, privateKeyDirectory: '' });
  const sharedPool = (resolved as { jumpHostPool?: JumpHostPool }).jumpHostPool;
  return {
    api: createDshTerminalApi({
      platform: resolved,
      ...(sharedPool === undefined ? {} : { jumpHostPool: sharedPool })
    }) as unknown as TerminalApi,
    servers: async () => {
      const listed = (await serverApi.list()) as { servers?: ServerRow[] };
      return listed.servers ?? [];
    },
    isServerConnected: (serverId: string): boolean => {
      try {
        const context = (resolved as PlatformWithTerminalContext).terminalContext;
        return context?.getSnapshot().connectedTerminals.some((terminal) => terminal.serverId === serverId) ?? false;
      } catch {
        // A host without the panel context is not a "connected" claim: fail closed to the
        // server's own background-connection flag instead of letting an error become consent.
        return false;
      }
    }
  };
}

/** One connect, forwarding bytes and end-of-session to the session adapter. */
async function connect(
  prepared: Prepared,
  name: string,
  handlers: { output(text: string): void; exit(info: { exitCode: number | null; signal: string | null }): void }
): Promise<SshConnection> {
  const server = resolveServerByName(await prepared.servers(), name);
  assertServerAllowsAgentTerminal(server, prepared.isServerConnected(server.id));
  // The raw path keeps the exact byte boundaries from ssh2 and decodes them as one stream;
  // the base64 `emit` branch below only remains for an older services face without outputRaw.
  const decoder = createAgentPtyTextDecoder(handlers);
  const flushAndExit = (): void => {
    decoder.end();
    handlers.exit({ exitCode: null, signal: null });
  };
  const session = await prepared.api.open({
    serverId: server.id,
    rows: ROWS,
    cols: COLS,
    outputRaw(data: Buffer) {
      decoder.write(data);
    },
    emit(event) {
      if (event.type === 'output' && typeof event.data === 'string') {
        // Compatibility fallback: `output` is base64 so a byte stream survives JSON. Decode
        // the bytes, then feed the *same* streaming decoder so split UTF-8 still assembles.
        decoder.write(Buffer.from(event.data, 'base64'));
        return;
      }
      if (
        event.type === 'status' &&
        (event.state === 'closed' || event.state === 'disconnected')
      ) {
        flushAndExit();
        return;
      }
      if (event.type === 'closed') {
        // An explicit close/dispose boundary: flush before the registry hears the session is
        // gone, otherwise a trailing partial character would be dropped.
        flushAndExit();
        return;
      }
      if (event.type === 'error') {
        // A connect failure must reach the spawn caller as a rejection: `start()` waits for a
        // prompt, and an error nobody forwards becomes a 30-second hang that reads exactly
        // like a slow host.
        flushAndExit();
      }
    }
  });
  return { write: (data: string) => session.write(data), close: () => session.close() };
}

/**
 * Register the backend once `terminals`, storage and credentials are all present.
 *
 * The assembly is lazy: `terminal_open` is rare, and opening the state store at plugin load
 * would add a disk read to every Harness start for a feature most profiles never use.
 */
export function apply(ctx: {
  inject(names: string[], callback: (scoped: Record<string, unknown>) => void): unknown;
  effect?(callback: () => void | (() => void), label?: string): unknown;
}): void {
  ctx.inject(['terminals', 'storageDomain', 'credentials'], (scoped) => {
    const terminals = scoped.terminals as { registerBackend(backend: unknown): () => void } | undefined;
    if (terminals === undefined) return;
    let prepared: Promise<Prepared> | undefined;
    let resolvedPrepared: Prepared | undefined;
    let disposed = false;
    const prepare = (): Promise<Prepared> => {
      if (disposed) {
        return Promise.reject(new Error('at-terminal SSH backend has been disposed.'));
      }
      if (prepared === undefined) {
        const pending = assemble()
          .then((result) => {
            if (disposed) {
              result.api.dispose?.();
              throw new Error('at-terminal SSH backend was disposed while assembling.');
            }
            resolvedPrepared = result;
            return result;
          })
          .catch((error: unknown) => {
            if (prepared === pending) prepared = undefined;
            throw error;
          });
        prepared = pending;
      }
      return prepared;
    };
    const unregister = terminals.registerBackend(
      createSshTerminalBackend({
        type: 'ssh',
        rows: ROWS,
        cols: COLS,
        open: async (
          name: string,
          handlers: { output(text: string): void; exit(info: { exitCode: number | null; signal: string | null }): void }
        ) => connect(await prepare(), name, handlers)
      })
    );
    const cleanup = (): void => {
      disposed = true;
      prepared = undefined;
      try {
        unregister?.();
      } catch {}
      try {
        resolvedPrepared?.api.dispose?.();
      } catch {}
      resolvedPrepared = undefined;
    };
    const scopedWithEffect = scoped as { effect?: (fn: () => () => void, label?: string) => void };
    if (typeof scopedWithEffect.effect === 'function') {
      scopedWithEffect.effect(() => cleanup, 'at-terminal: ssh backend');
    } else if (typeof ctx.effect === 'function') {
      ctx.effect(() => cleanup, 'at-terminal: ssh backend');
    }
  });
}
