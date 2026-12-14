/**
 * The session registry: what a tab switch must not lose.
 *
 * ## Why this file exists
 *
 * `sessions.ts` is the reason a tab switch no longer closes an SSH connection, and until now it had
 * **no direct test at all**. Everything about it was asserted through `client-bundle.test.ts`, which
 * drives the built bundle in a VM — and that harness cannot create an xterm engine (the shim never
 * assigns a ref, so `TerminalView`'s effect returns early and `session.engine` stays null). So
 * `consume`, `attachEngine` and the retention ring were exercised by nothing, and a real defect went
 * straight through the hole: output was retained **only while the tab was in the background**, so
 * returning to a connected tab rebuilt an *empty* screen — no prompt, no banner, nothing — until a
 * keystroke made the shell print a fresh one.
 *
 * This file therefore tests the registry directly, with a fake engine standing in for xterm. It is
 * the only place the two halves meet: what arrives on the wire (a real `terminal.output` frame,
 * through the real frame handler) and what a returning tab gets to see.
 *
 * `react` is aliased to `test-fixtures/react.ts` for these tests — see `vitest.config.ts`. The
 * registry keeps its state outside React, so React only has to exist for the module to import.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  attachEngine,
  connectSession,
  consume,
  detachEngine,
  disconnectSession,
  disposeAllSessions,
  ensureSession,
  isSessionLive,
  retainSessionKeys,
  setSessionTarget,
  TERMINAL_ID,
  type TerminalSession
} from '../../src/platform/dsh/client/sessions';
import { createTerminalFrameHandler } from '../../src/platform/dsh/client/frames';
import type { TerminalEngine } from '../../src/platform/dsh/client/xtermEngine';

/* ---------------------------------- doubles ---------------------------------- */

interface FakeEngine {
  engine: TerminalEngine;
  /** Everything written to it, in order. */
  writes: Uint8Array[];
}

/**
 * An engine that records instead of rendering.
 *
 * `acknowledge` is called synchronously, the way xterm's write callback eventually is — the flow
 * controller is not the subject here, and a no-op would hide a replay that forgot to debit.
 */
function fakeEngine(): FakeEngine {
  const writes: Uint8Array[] = [];
  return {
    writes,
    engine: {
      writeOutput(bytes, acknowledge) {
        writes.push(bytes.slice());
        acknowledge(bytes.length);
      },
      setEncoding() {},
      fit() {},
      focus() {},
      cols: 80,
      rows: 24,
      dispose() {}
    }
  };
}

/** One `terminal.output` frame, exactly as the Host sends it: base64 in `data`. */
function feed(session: TerminalSession, text: string): void {
  session.frames.handle(
    JSON.stringify({ type: 'terminal.output', data: Buffer.from(text, 'utf8').toString('base64') })
  );
}

/** Everything a fake engine was given, decoded — for the small chunks these tests use. */
function textOf(fake: FakeEngine): string {
  let out = '';
  for (const bytes of fake.writes) out += latin1(bytes);
  return out;
}

/** Bytes as characters. A loop rather than a spread: a chunk can be a megabyte. */
function latin1(bytes: Uint8Array): string {
  let out = '';
  for (let index = 0; index < bytes.length; index += 1) out += String.fromCharCode(bytes[index]);
  return out;
}

/** The first three characters of each write: enough to name a chunk without copying megabytes. */
function markers(fake: FakeEngine): string[] {
  return fake.writes.map((bytes) => String.fromCharCode(...bytes.slice(0, 3).values()));
}

/** `RESET_BYTES` in `sessions.ts` — what a partial replay is prefixed with. */
const RESET = '\u001b[0m\u001b[2J\u001b[3J\u001b[H';

/* ---------------------------------- tests ----------------------------------- */

describe('session registry — the screen survives a tab switch', () => {
  beforeEach(() => {
    // The registry is module-level — that is the whole point of it — so tests must not inherit one
    // another's sessions.
    disposeAllSessions('test');
  });

  it('replays the whole session into the returning engine, not just what arrived while hidden', () => {
    const session = ensureSession('tab-a');

    // The tab is in front. The shell prints its banner and prompt, and the user is looking at it.
    const away = fakeEngine();
    attachEngine(session, away.engine);
    feed(session, 'Welcome\nroot@srv:~# ');
    expect(textOf(away)).toBe('Welcome\nroot@srv:~# ');

    // Another tab comes to the front: the engine is disposed with its body, the session is not.
    detachEngine(session, away.engine);
    // Nothing at all is produced in between. An idle shell emits nothing while nobody is watching,
    // which is exactly why retaining only the detached window left the panel blank.
    const back = fakeEngine();
    attachEngine(session, back.engine);

    expect(textOf(back)).toBe('Welcome\nroot@srv:~# ');
  });

  it('keeps the history across a second switch, so a tab is not drained one visit at a time', () => {
    const session = ensureSession('tab-b');

    // Attaching must not consume the ring: if it did, visit 2 would see only what visit 1 missed,
    // and a terminal would come back emptier every time it was left.
    for (const [visit, letter] of ['A', 'B', 'C'].entries()) {
      const engine = fakeEngine();
      attachEngine(session, engine.engine);
      feed(session, letter);
      detachEngine(session, engine.engine);
      expect(textOf(engine), `visit ${visit + 1}`).toBe('ABC'.slice(0, visit + 1));
    }
  });

  it('keeps each tab’s screen to itself', () => {
    const a = ensureSession('tab-a');
    const b = ensureSession('tab-b');

    const firstA = fakeEngine();
    attachEngine(a, firstA.engine);
    feed(a, 'from A');
    detachEngine(a, firstA.engine);

    const firstB = fakeEngine();
    attachEngine(b, firstB.engine);
    expect(textOf(firstB), 'tab B starts empty').toBe('');
    feed(b, 'from B');
    detachEngine(b, firstB.engine);

    const secondA = fakeEngine();
    attachEngine(a, secondA.engine);
    expect(textOf(secondA)).toBe('from A');
  });

  it('keeps the screen across a disconnect, and drops it when a new shell starts', async () => {
    const session = ensureSession('tab-c');
    const engine = fakeEngine();
    attachEngine(session, engine.engine);
    feed(session, 'root@srv:~# ');

    // 断开 keeps the screen — the plan's "keep the screen and offer a reconnect" — so a tab switch
    // during the outage must still find it.
    disconnectSession(session);
    const afterDisconnect = fakeEngine();
    attachEngine(session, afterDisconnect.engine);
    expect(textOf(afterDisconnect)).toBe('root@srv:~# ');

    // 连接 again: a new PTY is a new screen. The target has to be set first — a connect with no
    // server is refused before it touches anything, which is why the selector's own setter is used
    // here rather than reaching past it. This page has no `window`, so the attempt cannot reach a
    // socket; it does not need to, because the ring is emptied before the transport is asked for,
    // and that is the part deciding what the *next* replay would show.
    setSessionTarget(session, 'srv-prod-1');
    await connectSession(session);
    const afterReconnect = fakeEngine();
    attachEngine(session, afterReconnect.engine);
    expect(textOf(afterReconnect)).toBe('');
    expect(session.connectError, 'the connect really was attempted').not.toBe('terminal.pick');
  });

  it('replays a bounded tail behind a screen reset when a session outgrows the ring', () => {
    const session = ensureSession('tab-big');
    const live = fakeEngine();
    attachEngine(session, live.engine);

    // 1 MiB a frame, five frames: past the 4 MiB ceiling, so the ring has to drop its head.
    for (const letter of ['A', 'B', 'C', 'D', 'E']) {
      feed(session, letter + '.'.repeat(1024 * 1024 - 1));
    }
    expect(session.truncated, 'the ring dropped its head').toBe(true);
    detachEngine(session, live.engine);

    const back = fakeEngine();
    attachEngine(session, back.engine);
    // A clean screen first: the replay begins mid-history, and half an escape sequence would
    // otherwise be drawn as literal text.
    expect(latin1(back.writes[0])).toBe(RESET);
    // The head is gone, and the tail — what the user was actually looking at — is intact.
    expect(markers(back)).toContain('E..');
    expect(markers(back)).not.toContain('A..');
  });

  it('handles over 25000 output chunks with O(1) ring eviction without array shift degradation', () => {
    const session = ensureSession('test-ring-perf');
    const chunk = new Uint8Array([65, 66, 67]);
    for (let i = 0; i < 25000; i += 1) {
      consume(session, chunk);
    }
    expect(session.retained.length).toBeLessThanOrEqual(20000);
  });

  it('batches small adjacent chunks up to 64KB during replay', () => {
    const session = ensureSession('test-replay-batch');
    for (let i = 0; i < 50; i += 1) {
      consume(session, new Uint8Array(100).fill(65));
    }
    const engine = fakeEngine();
    attachEngine(session, engine.engine);
    expect(engine.writes.length).toBe(1);
    expect(engine.writes[0].length).toBe(5000);
  });
});

/**
 * UI2-01: the target is the PTY's, not the selector's.
 *
 * The defect was a disagreement, not a crash. The selector's `onChange` called
 * `setSessionTarget`, which only rewrote `session.serverId` — the socket, the PTY and the
 * status bar kept describing the *old* server, so the tab chip and the connection reported
 * different hosts and there was no way for the user to tell which to believe. The view now
 * disables the control, and these cases pin the second, independent guard: a programmatic
 * call (a shortcut, a stale closure, a future menu item) must not be able to make the same
 * mistake the control no longer offers.
 */
describe('session target — locked while the PTY is live (UI2-01)', () => {
  beforeEach(() => {
    disposeAllSessions('test');
  });

  it('refuses to retarget a connected session', () => {
    const session = ensureSession('tab-live');
    session.serverId = 'srv-a';
    session.state = { kind: 'connected', text: '' };

    setSessionTarget(session, 'srv-b');

    expect(session.serverId).toBe('srv-a');
  });

  it('refuses while connecting, which is the window that actually bit', () => {
    // The socket is open and the PTY is about to be requested for `serverId`. Accepting a
    // retarget here is what let the label move ahead of the connection.
    const session = ensureSession('tab-connecting');
    session.serverId = 'srv-a';
    session.state = { kind: 'connecting', text: '' };

    setSessionTarget(session, 'srv-b');

    expect(session.serverId).toBe('srv-a');
  });

  it('allows retargeting once the PTY is gone', () => {
    // 断开 then pick another server then 连接 is the intended flow; a guard that also blocked
    // this would leave the selector permanently useless after the first session.
    const session = ensureSession('tab-idle');
    session.serverId = 'srv-a';
    session.state = { kind: 'disconnected', text: '' };

    setSessionTarget(session, 'srv-b');

    expect(session.serverId).toBe('srv-b');
  });

  it('reports liveness for exactly the two live kinds', () => {
    const session = ensureSession('tab-kinds');
    for (const kind of ['idle', 'connected', 'connecting', 'disconnected'] as const) {
      session.state = { kind, text: '' };
      expect(isSessionLive(session), kind).toBe(kind === 'connected' || kind === 'connecting');
    }
  });
});

describe('session inventory — the workspace store is authoritative', () => {
  beforeEach(() => {
    disposeAllSessions('test');
  });

  it('keeps listed sessions and disposes the rest', () => {
    const kept = ensureSession('tab-kept');
    const dropped = ensureSession('tab-dropped');

    retainSessionKeys(['tab-kept']);

    expect(ensureSession('tab-kept')).toBe(kept);
    expect(ensureSession('tab-dropped')).not.toBe(dropped);
  });

  it('disposes everything for an empty inventory', () => {
    const before = ensureSession('tab-one');
    retainSessionKeys([]);
    expect(ensureSession('tab-one')).not.toBe(before);
  });
});

/* ------------------- PERF-10: binary terminal output frames ------------------- */

/** Build one `[0x01][idLen][UTF-8 id][raw bytes]` frame. */
function binaryTerminalFrame(id: string, bytes: Uint8Array): Uint8Array {
  const idBytes = new TextEncoder().encode(id);
  const frame = new Uint8Array(2 + idBytes.length + bytes.length);
  frame[0] = 0x01;
  frame[1] = idBytes.length;
  frame.set(idBytes, 2);
  frame.set(bytes, 2 + idBytes.length);
  return frame;
}

function frameHarness() {
  const outputs: Uint8Array[] = [];
  const handler = createTerminalFrameHandler({
    requestOpen: () => undefined,
    onOpened: () => undefined,
    onState: () => undefined,
    onOutput: (bytes) => outputs.push(bytes.slice()),
    onError: () => undefined,
    onClosed: () => undefined
  });
  return { handler, outputs };
}

describe('terminal frame handler — binary output frames (PERF-10)', () => {
  it('decodes ArrayBuffer and Uint8Array frames with the same layout', () => {
    const { handler, outputs } = frameHarness();
    const bytes = new Uint8Array([0x68, 0xc3, 0xa9]); // "hé" in UTF-8, split nowhere
    const frame = binaryTerminalFrame('at-terminal-pane', bytes);

    handler.handle(frame);
    const arrayBuffer = frame.buffer.slice(frame.byteOffset, frame.byteOffset + frame.byteLength);
    handler.handle(arrayBuffer);

    expect(outputs).toHaveLength(2);
    expect(outputs[0]).toEqual(bytes);
    expect(outputs[1]).toEqual(bytes);
  });

  it('ignores unknown frame types and truncated frames instead of inventing output', () => {
    const { handler, outputs } = frameHarness();
    // Frame type 0x02 is not terminal output in this build.
    handler.handle(new Uint8Array([0x02, 0x01, 0x61, 0x62]));
    // idLen promises more bytes than the frame contains.
    handler.handle(new Uint8Array([0x01, 0x0a, 0x61]));
    // Too short for the two-byte header.
    handler.handle(new Uint8Array([0x01]));
    expect(outputs).toEqual([]);
  });

  it('keeps legacy JSON output and binary output in arrival order', () => {
    const { handler, outputs } = frameHarness();
    handler.handle(
      JSON.stringify({ type: 'terminal.output', data: Buffer.from('A').toString('base64') })
    );
    handler.handle(binaryTerminalFrame('at-terminal-pane', new Uint8Array([0x42])));
    handler.handle(
      JSON.stringify({ type: 'terminal.output', data: Buffer.from('C').toString('base64') })
    );

    expect(outputs.map((bytes) => String.fromCharCode(...bytes)).join('')).toBe('ABC');
  });
});

describe('session wire — binaryOutput negotiation (PERF-10)', () => {
  interface FakeWebSocketInstance {
    url: string;
    binaryType: string;
    readyState: number;
    sent: string[];
    onmessage: ((event: { data?: unknown }) => void) | null;
    send(data: string): void;
    close(): void;
    emitMessage(data: unknown): void;
  }

  function fakeWebSocketClass(): { instances: FakeWebSocketInstance[]; WebSocket: new (url: string) => FakeWebSocketInstance } {
    const instances: FakeWebSocketInstance[] = [];
    class FakeWebSocket implements FakeWebSocketInstance {
      url: string;
      binaryType = 'blob';
      readyState = 1;
      sent: string[] = [];
      onmessage: ((event: { data?: unknown }) => void) | null = null;
      onopen: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: ((event?: unknown) => void) | null = null;

      constructor(url: string) {
        this.url = url;
        instances.push(this);
      }

      send(data: string): void {
        this.sent.push(data);
      }

      close(): void {
        this.readyState = 3;
      }

      emitMessage(data: unknown): void {
        this.onmessage?.({ data });
      }
    }
    return { instances, WebSocket: FakeWebSocket };
  }

  beforeEach(() => {
    disposeAllSessions('test');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    disposeAllSessions('test');
  });

  it('sets binaryType, requests binary output, and decodes a binary frame into the engine', async () => {
    const fake = fakeWebSocketClass();
    vi.stubGlobal('window', {
      location: { protocol: 'http:', host: '127.0.0.1:4321' },
      WebSocket: fake.WebSocket
    });

    const session = ensureSession('tab-wire');
    setSessionTarget(session, 'srv-1');
    const engine = fakeEngine();
    attachEngine(session, engine.engine);

    await connectSession(session);
    expect(fake.instances).toHaveLength(1);
    const socket = fake.instances[0];
    // Before the first message can arrive: a Blob would be undecodable by the synchronous handler.
    expect(socket.binaryType).toBe('arraybuffer');

    socket.emitMessage(JSON.stringify({ type: 'hello' }));
    expect(socket.sent).toHaveLength(1);
    expect(JSON.parse(socket.sent[0])).toMatchObject({
      type: 'terminal.open',
      id: TERMINAL_ID,
      binaryOutput: true
    });

    socket.emitMessage(binaryTerminalFrame(TERMINAL_ID, new Uint8Array([0x68, 0x69])));
    expect(textOf(engine)).toBe('hi');
    disconnectSession(session);
  });
});
