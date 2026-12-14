import { describe, expect, it, vi } from 'vitest';

import {
  BoundedScrollback,
  createSshTerminalBackend,
  looksLikePrompt,
  type SshConnection,
  type SshOutputHandlers
} from '../../../src/platform/dsh/terminalBackend/sshBackend';
import {
  assertServerAllowsAgentTerminal,
  createAgentPtyTextDecoder,
  resolveServerByName
} from '../../../src/platform/dsh/terminalEntry';

/**
 * The `ssh` PTY backend and its session adapter (S6-02).
 *
 * The registry contract is fixed by the installed `@deepseek-ai/dsh-terminal` (0.2.1-rc.2,
 * read out of `app.asar`): a backend is `{ type, spawn(spec) }` and a session is
 * `{ motd, startSend, read, signal, close, status }`. What is **not** fixed is how an SSH
 * stream becomes those answers, and that is what these cases pin:
 *
 * - readiness is prompt-text evidence, so a quiet send with no prompt must settle as the
 *   weaker `inferred_idle` rather than claiming `stdin_read`;
 * - a send always settles (timeout and exit included), because the tool awaits `done` and a
 *   promise that never resolves is a hung turn;
 * - `signal` refuses loudly instead of inventing a `delivered: true` the tool would print.
 */

const idle = 20;

function harness(options: { banner?: string | null; pump?: boolean; idleSilenceMs?: number; sendTimeoutMs?: number } = {}) {
  const banner = options.banner === undefined ? 'Last login: Fri Oct 23\nroot@v:~# ' : options.banner;
  let handlers: SshOutputHandlers | undefined;
  const writes: string[] = [];
  let closed = 0;
  const connection: SshConnection = {
    write: (data) => void writes.push(data),
    close: () => void (closed += 1)
  };
  const open = vi.fn(async (_serverId: string, next: SshOutputHandlers) => {
    handlers = next;
    // A real SSH channel pushes its banner and prompt as it opens — *before* spawn returns.
    // The harness has to do the same, or `spawn` waits for a prompt that could only be sent
    // after it resolved, and every case deadlocks.
    if (banner !== null) setTimeout(() => next.output(banner), 0);
    // `pump` never goes quiet, so a startup can only end at the deadline.
    if (options.pump === true) setInterval(() => next.output('.'), 5).unref?.();
    return connection;
  });
  const backend = createSshTerminalBackend({
    type: 'ssh',
    idleSilenceMs: options.idleSilenceMs ?? idle,
    sendTimeoutMs: options.sendTimeoutMs ?? 400,
    open
  });
  const feed = (text: string): void => handlers?.output(text);
  const exit = (): void => handlers?.exit({ exitCode: 0, signal: null });
  return {
    backend,
    open,
    writes,
    feed,
    exit,
    closedCount: () => closed,
    ready: () => backend.spawn({ sessionId: 'pty-1', type: 'ssh', name: 'payment01' })
  };
}

describe('ssh backend — spawn', () => {
  it('refuses to spawn without a name, because name is the server selector', async () => {
    const subject = harness();
    await expect(subject.backend.spawn({ sessionId: 'pty-1', type: 'ssh' })).rejects.toThrow(
      /name set to the server id or label/
    );
    expect(subject.open).not.toHaveBeenCalled();
  });

  it('waits for the first prompt and keeps it as the motd', async () => {
    const subject = harness();
    const session = await subject.ready();

    expect(subject.open).toHaveBeenCalledWith('payment01', expect.any(Object));
    expect(session.motd).toContain('root@v:~#');
    // Startup is one empty send: nothing is typed at the shell.
    expect(subject.writes).toEqual([]);
    expect(session.status().kind).toBe('running');
  });

  it('accepts a startup that went quiet without a prompt, with an empty motd', async () => {
    const subject = harness({ banner: null });
    const session = await subject.ready();
    // Silence is not failure: the local backend fails only on timeout or exit. What must not
    // happen is inventing a motd — there was no output to keep.
    expect(session.motd).toBe('');
    expect(session.status().kind).toBe('running');
  });

  it('releases the connection when startup never settles before the deadline', async () => {
    const subject = harness({ banner: null, pump: true });
    await expect(subject.backend.spawn({ sessionId: 'pty-1', type: 'ssh', name: 'silent' })).rejects.toThrow(
      /did not reach a prompt/
    );
    // The registry never published this session, so nothing else would ever close it.
    expect(subject.closedCount()).toBe(1);
  });
});

describe('ssh backend — send', () => {
  it('settles as stdin_read when a prompt came back', async () => {
    const subject = harness();
    const session = await subject.ready();

    const operation = session.startSend({ text: 'ls', submit: true });
    expect(subject.writes).toEqual(['ls\r']);
    subject.feed('app.js\nroot@v:~# ');

    const outcome = await operation.done;
    expect(outcome.waitReason).toBe('stdin_read');
    expect(outcome.viewport).toContain('app.js');
    expect(outcome.sessionStatus).toEqual({ kind: 'running' });
  });

  it('settles as inferred_idle when output stopped without a prompt', async () => {
    const subject = harness();
    const session = await subject.ready();

    const operation = session.startSend({ text: 'tail -f app.log', submit: true });
    subject.feed('line 1\nline 2\n');

    const outcome = await operation.done;
    // The weaker claim on purpose: silence is not a prompt, and `stdin_read` here would be
    // evidence this backend does not have.
    expect(outcome.waitReason).toBe('inferred_idle');
    expect(outcome.viewport).toContain('line 1');
  });

  it('settles as timeout when output keeps arriving past the deadline', async () => {
    const subject = harness();
    const session = await subject.ready();

    const operation = session.startSend({ text: 'yes', submit: true });
    // Never quiet long enough to infer anything: the deadline is the only way out.
    const pump = setInterval(() => subject.feed('y\n'), 5);
    const outcome = await Promise.race([
      operation.done,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('send never settled')), 2000))
    ]);
    clearInterval(pump);

    expect(outcome.waitReason).toBe('timeout');
  });

  it('settles as session_exit when the remote side ends mid-send', async () => {
    const subject = harness();
    const session = await subject.ready();

    const operation = session.startSend({ text: 'exit', submit: true });
    subject.exit();

    const outcome = await operation.done;
    expect(outcome.waitReason).toBe('session_exit');
    expect(outcome.sessionStatus).toMatchObject({ kind: 'exited', exitCode: 0 });
    expect(session.status().kind).toBe('exited');
  });

  it('refuses a second concurrent send', async () => {
    const subject = harness();
    const session = await subject.ready();
    const first = session.startSend({ text: 'a', submit: true });
    expect(() => session.startSend({ text: 'b', submit: true })).toThrow(/active send/);
    subject.feed('root@v:~# ');
    await first.done;
  });

  it('readOutput() consumes only the unread delta and leaves the final viewport intact', async () => {
    const subject = harness();
    const session = await subject.ready();

    const operation = session.startSend({ text: 'tail -f app.log', submit: true });
    subject.feed('line 1\n');
    expect(operation.readOutput()).toEqual({ delta: 'line 1\n', truncated: false });
    subject.feed('line 2\n');
    expect(operation.readOutput()).toEqual({ delta: 'line 2\n', truncated: false });
    // Nothing new: a read after the cursor caught up reports no duplicate bytes.
    expect(operation.readOutput()).toEqual({ delta: '', truncated: false });

    const outcome = await operation.done;
    expect(outcome.viewport).toContain('line 1');
    expect(outcome.viewport).toContain('line 2');
  });

  it('readOutput() reports truncation when one send produces more than the unread bound', async () => {
    const subject = harness();
    const session = await subject.ready();

    const operation = session.startSend({ text: 'find /', submit: true });
    // 3000 lines is past the 2000-line retention bound; the delta keeps the newest tail and
    // must say that older bytes were dropped rather than silently pretending completeness.
    subject.feed(`${Array.from({ length: 3000 }, (_, index) => `entry-${index}`).join('\n')}\n`);
    const read = operation.readOutput();
    expect(read.truncated).toBe(true);
    expect(read.delta).toContain('entry-2999');
    expect(read.delta).not.toContain('entry-0\n');
    subject.feed('root@v:~# ');
    await operation.done;
  });

  it('cancel() answers the registry contract: true once, then false', async () => {
    const subject = harness();
    const session = await subject.ready();

    const operation = session.startSend({ text: 'sleep 60', submit: true });
    expect(operation.cancel()).toBe(true);
    expect(operation.cancel()).toBe(false);
    await operation.done;
    expect(operation.cancel()).toBe(false);
  });
});

describe('ssh backend — owner admission and cwd (E1)', () => {
  it('refuses a SubAgent-owned persistent terminal before connecting', async () => {
    const subject = harness();
    await expect(
      subject.backend.spawn({
        sessionId: 'pty-sub',
        type: 'ssh',
        name: 'payment01',
        owner: { id: 'agent-sub', session: { header: { origin: 'subagent' } } }
      })
    ).rejects.toThrow(/Subagents cannot open persistent SSH terminals/);
    expect(subject.open).not.toHaveBeenCalled();
  });

  it('allows a SubAgent only when the deployment opts in', async () => {
    const subject = harness();
    const backend = createSshTerminalBackend({
      type: 'ssh',
      idleSilenceMs: idle,
      sendTimeoutMs: 400,
      allowSubagents: true,
      open: subject.open
    });
    const session = await backend.spawn({
      sessionId: 'pty-sub',
      type: 'ssh',
      name: 'payment01',
      owner: { id: 'agent-sub', session: { header: { origin: 'subagent' } } }
    });
    expect(session.motd).toContain('root@v:~#');
    await session.close('test');
  });

  it('caps one owner at four live sessions and releases the slot on exit', async () => {
    const subject = harness();
    const sessions = [];
    for (let index = 0; index < 4; index += 1) {
      sessions.push(
        await subject.backend.spawn({
          sessionId: `pty-${index}`,
          type: 'ssh',
          name: 'payment01',
          owner: { id: 'agent-1' }
        })
      );
    }
    await expect(
      subject.backend.spawn({
        sessionId: 'pty-over',
        type: 'ssh',
        name: 'payment01',
        owner: { id: 'agent-1' }
      })
    ).rejects.toThrow(/limit 4/);
    expect(subject.open).toHaveBeenCalledTimes(4);

    // Closing one session frees exactly one slot.
    await sessions[0]?.close('test');
    await Promise.resolve();
    const replacement = await subject.backend.spawn({
      sessionId: 'pty-replacement',
      type: 'ssh',
      name: 'payment01',
      owner: { id: 'agent-1' }
    });
    expect(replacement.motd).toContain('root@v:~#');
    for (const session of sessions.slice(1)) await session.close('test');
    await replacement.close('test');
  });

  it('runs cd -- <quoted cwd> as the first command after startup', async () => {
    const subject = harness();
    const session = await subject.backend.spawn({
      sessionId: 'pty-cwd',
      type: 'ssh',
      name: 'payment01',
      cwd: "/var/log/team's logs",
      owner: { id: 'agent-1' }
    });
    expect(subject.writes).toContain("cd -- '/var/log/team'\\''s logs'\r");
    await session.close('test');
  });
});

describe('ssh backend — read, signal, close', () => {
  it('pages scrollback newest-relative, like the local backend', async () => {
    const subject = harness();
    const session = await subject.ready();
    const operation = session.startSend({ text: 'seq 1 5', submit: true });
    subject.feed('1\n2\n3\n4\n5\nroot@v:~# ');
    await operation.done;

    const all = session.read();
    const page = session.read({ count: 2 });

    // Offset 0 is the newest page, so a page has to end at the newest line and the total has
    // to be the whole retained buffer.
    expect(page.text.endsWith('root@v:~# ')).toBe(true);
    expect(page.totalLines).toBe(all.totalLines);
    expect(session.read({ offset: all.totalLines }).text).toBe('');
    expect(() => session.read({ offset: -1 })).toThrow(/non-negative/);
    expect(() => session.read({ count: 0 })).toThrow(/positive/);
  });

  it('refuses named signals with the two things that do work', async () => {
    const subject = harness();
    const session = await subject.ready();
    expect(() => session.signal('SIGINT')).toThrow(/no signal channel[\s\S]*Ctrl\+C[\s\S]*terminal_close/);
  });

  it('closes the connection and reports the session exited', async () => {
    const subject = harness();
    const session = await subject.ready();
    await session.close('model request');
    expect(subject.closedCount()).toBe(1);
    expect(session.status().kind).toBe('exited');
    // A closed session refuses further sends instead of writing into a dead channel.
    expect(() => session.startSend({ text: 'ls' })).toThrow();
  });
});

describe('looksLikePrompt', () => {
  it('reads the shell prompt through escape codes', () => {
    expect(looksLikePrompt('root@v:~# ')).toBe(true);
    expect(looksLikePrompt('\u001b[32muser@host\u001b[0m$ ')).toBe(true);
    expect(looksLikePrompt('line 1\nline 2\n')).toBe(false);
    // A dollar sign mid-line is not a prompt tail.
    expect(looksLikePrompt('total $5 spent')).toBe(false);
  });
});

describe('Agent PTY — streaming UTF-8 (PERF-11)', () => {
  it('decodes a Chinese character whose UTF-8 bytes are split across TCP packets', () => {
    const texts: string[] = [];
    const decoder = createAgentPtyTextDecoder({ output: (text) => texts.push(text) });
    const bytes = Buffer.from('中文测试', 'utf8');

    // '中' is e4 b8 ad: deliver one byte at a time, the way arbitrary TCP boundaries can.
    decoder.write(bytes.subarray(0, 1));
    decoder.write(bytes.subarray(1, 2));
    expect(texts).toEqual([]);
    decoder.write(bytes.subarray(2));

    expect(texts.join('')).toBe('中文测试');
    expect(texts.join('')).not.toContain('\uFFFD');
  });

  it('flushes a trailing incomplete code point when the session decoder ends', () => {
    const texts: string[] = [];
    const decoder = createAgentPtyTextDecoder({ output: (text) => texts.push(text) });

    // First two bytes of '中' alone are not a character; StringDecoder holds them back.
    decoder.write(Buffer.from([0xe4, 0xb8]));
    expect(texts).toEqual([]);

    decoder.end();
    // `end()` flushes the dangling bytes (as a replacement character) instead of dropping them.
    expect(texts.join('')).toContain('\uFFFD');
  });
});

describe('ssh backend — prompt fast settle (PERF-11)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('settles stdin_read after 100ms of silence when the tail is a prompt', async () => {
    vi.useFakeTimers();
    const subject = harness({ idleSilenceMs: 350, sendTimeoutMs: 1500 });
    const ready = subject.ready();
    await vi.advanceTimersByTimeAsync(150);
    const session = await ready;

    const operation = session.startSend({ text: 'ls', submit: true });
    subject.feed('file\nroot@v:~# ');
    await vi.advanceTimersByTimeAsync(99);
    expect(operation.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    expect(operation.settled).toBe(true);
    expect((await operation.done).waitReason).toBe('stdin_read');
  });

  it('waits the full 350ms conservative window when the tail is not a prompt, reset by new output', async () => {
    vi.useFakeTimers();
    const subject = harness({ idleSilenceMs: 350, sendTimeoutMs: 1500 });
    const ready = subject.ready();
    await vi.advanceTimersByTimeAsync(150);
    const session = await ready;

    const operation = session.startSend({ text: 'tail -f app.log', submit: true });
    subject.feed('line one\n');
    await vi.advanceTimersByTimeAsync(90);
    // New output must push the quiet window out: without a reset the first feed's 350ms
    // deadline would settle at t=350; with it the window ends 350ms after this second feed.
    subject.feed('line two\n');
    await vi.advanceTimersByTimeAsync(260);
    expect(operation.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(89);
    expect(operation.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    expect(operation.settled).toBe(true);
    expect((await operation.done).waitReason).toBe('inferred_idle');
  });
});

describe('BoundedScrollback — incremental line buffer (PERF-01)', () => {
  it('evicts whole lines from the head, advances baseLineSeq, and sheds the partial tail exactly once', () => {
    const buffer = new BoundedScrollback(1024, 3);
    buffer.append('one\ntwo\nthree\nfour\n');

    // Four complete lines plus the empty trailing line exceed the three-line cap; the oldest
    // two are evicted, so the first retained sequence is 2 and the requested cursor 0 is stale.
    expect(buffer.totalLines).toBe(3);
    expect(buffer.truncated).toBe(true);
    expect(buffer.sliceFrom(0)).toEqual({
      text: 'three\nfour\n',
      nextSeq: 4,
      nextOffset: 0,
      truncated: true
    });

    // A cursor taken now sees only what arrives afterwards, even while the tail line grows.
    let cursor = buffer.endCursor();
    buffer.append('five\nsix');
    const first = buffer.sliceFrom(cursor.seq, cursor.offset);
    expect(first).toEqual({ text: 'five\nsix', nextSeq: 5, nextOffset: 3, truncated: false });
    cursor = { seq: first.nextSeq, offset: first.nextOffset };
    buffer.append('seven\n');
    expect(buffer.sliceFrom(cursor.seq, cursor.offset)).toEqual({
      text: 'seven\n',
      nextSeq: 6,
      nextOffset: 0,
      truncated: false
    });
  });

  it('keeps only the newest maxBytes of a newline-free over-long line and invalidates old cursors', () => {
    const buffer = new BoundedScrollback(1024, 100);
    const marker = '-END-MARKER';
    buffer.append(`${'a'.repeat(4096)}${marker}`);

    expect(buffer.totalLines).toBe(1);
    expect(buffer.truncated).toBe(true);
    const text = buffer.sliceLines(0, buffer.totalLines);
    // The first overflow trims to exactly the byte cap; the newest marker survives.
    expect(text.length).toBe(1024);
    expect(text.endsWith(marker)).toBe(true);

    const stale = buffer.sliceFrom(0);
    expect(stale.truncated).toBe(true);
    expect(stale.text.endsWith(marker)).toBe(true);

    // A cursor captured after the trim is still valid and sees only later appends.
    const cursor = buffer.endCursor();
    buffer.append('tail');
    const delta = buffer.sliceFrom(cursor.seq, cursor.offset);
    expect(delta).toEqual({
      text: 'tail',
      nextSeq: 0,
      nextOffset: cursor.offset + 4,
      truncated: false
    });
  });

  it('trims a 100KB newline-free line at the session byte cap and marks the read truncated', async () => {
    const subject = harness({ banner: 'root@v:~# ' });
    const session = await subject.ready();
    session.feed(`${'x'.repeat(100 * 1024)}-END`);

    const page = session.read({ count: 10 });
    expect(page.truncated).toBe(true);
    expect(page.text.length).toBe(64 * 1024);
    expect(page.text.endsWith('-END')).toBe(true);
  });

  it('reports truncated on both readOutput() and consume() when the send outruns the session scrollback', async () => {
    const subject = harness({ banner: 'root@v:~# ' });
    const session = await subject.ready();
    const operation = session.startSend({ text: 'cat big.log', submit: true });

    // 12000 lines is well past the session's 64KB/4000-line scrollback, so the send's start
    // cursor is covered by the head; neither consumer may pretend its view is complete.
    const lines = Array.from({ length: 12_000 }, (_, index) => `row-${String(index).padStart(5, '0')}`);
    subject.feed(`${lines.join('\n')}\n`);

    const polled = operation.readOutput();
    expect(polled.truncated).toBe(true);
    expect(polled.delta).toContain('row-11999');
    expect(polled.delta).not.toContain('row-00000');
    // The background pull advanced only its own cursor; the final viewport is still taken from
    // the send start and keeps the newest 2000 lines of the retained output.
    expect(polled.delta.split('\n').length).toBeLessThanOrEqual(2000);

    subject.feed('root@v:~# ');
    const outcome = await operation.done;
    expect(outcome.truncated).toBe(true);
    expect(outcome.viewport).toContain('row-11999');
    expect(outcome.viewport).not.toContain('row-00000');
    expect(outcome.viewport.split('\n').length).toBeLessThanOrEqual(2000);
  });

  it('appends a 10MB stream in ~246B chunks across three buffers in under 50ms', () => {
    // The pre-PERF-01 path re-split the whole retained text on every chunk for the session,
    // operation and unread buffers (~2045ms measured). Keep three buffers here so the
    // regression bound covers that worst case even though the live session now uses one.
    const buffers = [
      new BoundedScrollback(64 * 1024, 4000),
      new BoundedScrollback(48 * 1024, 2000),
      new BoundedScrollback(48 * 1024, 2000)
    ];
    const chunk = `${'x'.repeat(245)}\n`; // 246 bytes including the newline, as measured in PERF-01
    const chunkCount = Math.ceil((10 * 1024 * 1024) / chunk.length);
    // Warm the JIT with the same shape before measuring; the bound is about the algorithm,
    // not about which optimisation tier the first thousand chunks happened to hit.
    const warmup = new BoundedScrollback(64 * 1024, 4000);
    for (let index = 0; index < 2000; index += 1) warmup.append(chunk);

    const startedAt = performance.now();
    for (let index = 0; index < chunkCount; index += 1) {
      for (const buffer of buffers) buffer.append(chunk);
    }
    const elapsed = performance.now() - startedAt;
    expect(elapsed).toBeLessThan(50);
  });
});

describe('resolveServerByName', () => {
  const servers = [
    { id: 'server-1', label: 'Production' },
    { id: 'server-2', label: 'Staging' },
    { id: 'server-3', label: 'Staging' }
  ];

  it('takes an id first', () => {
    expect(resolveServerByName(servers, 'server-3')).toEqual({ id: 'server-3', label: 'Staging' });
  });

  it('takes a unique label', () => {
    expect(resolveServerByName(servers, 'Production')).toEqual({ id: 'server-1', label: 'Production' });
  });

  it('refuses an ambiguous label and names the ids', () => {
    expect(() => resolveServerByName(servers, 'Staging')).toThrow(
      /2 servers are labelled "Staging" \(server-2, server-3\)/
    );
  });

  it('lists what it knows when nothing matches', () => {
    expect(() => resolveServerByName(servers, 'nope')).toThrow(
      /no SSH server matches "nope"[\s\S]*server-1 \(Production\)/
    );
  });
});

/**
 * S6 real run follow-up: the stream is a *terminal* stream, and every consumer is text.
 *
 * On the first real `terminal_open` the viewport arrived as
 * `\u001b]0;root@cl:/tmp\u0007\u001b[32mroot@cl \u001b[34m/tmp \u001b[0m$ ` — the window title
 * plus three colour runs, roughly thirty invisible characters per prompt, carried into every
 * `terminal_send`/`terminal_read` result and paid for in tokens. Colour cannot be preserved
 * for a plain-text consumer, so the honest move is to drop it at the one place the bytes enter.
 */
describe('ssh backend — the stored stream is text, not escapes', () => {
  it('drops OSC, CSI and charset escapes, and folds the CRLF a login banner emits', async () => {
    const subject = harness({ banner: '\u001b]0;root@cl:~ \u0007\u001b[?1034h\u001b[32mroot@cl\u001b[0m$ ' });
    const session = await subject.ready();

    subject.feed('\u001b]0;root@cl:/tmp\u0007\u001b[32mroot@cl \u001b[34m/tmp \u001b[0m$ cd /tmp\r\r\n');
    subject.feed('\u001b]0;root@cl:/tmp\u0007\u001b[32mroot@cl \u001b[34m/tmp \u001b[0m$ ');

    const page = session.read({ count: 10 });
    expect(page.text).not.toContain('\u001b');
    expect(page.text).not.toContain('\u0007');
    // Folded to one newline per line, and the prompt survives as the text a person sees.
    expect(page.text).toContain('root@cl /tmp $ cd /tmp\n');
    expect(page.text).not.toContain('\r\r\n');
  });

  it('keeps the viewport of a send clean too — the model reads that string', async () => {
    const subject = harness({ banner: 'root@v:~# ' });
    const session = await subject.ready();

    const operation = session.startSend({ text: 'pwd', submit: true });
    subject.feed('\u001b[32mroot@v\u001b[0m:~# pwd\r\n/home/deploy\r\nroot@v:~# ');
    const outcome = await operation.done;

    expect(outcome.viewport).not.toContain('\u001b');
    expect(outcome.viewport).toContain('/home/deploy');
  });

  it('treats a chunk of nothing but escapes as liveness, not as an empty line', async () => {
    const subject = harness({ banner: 'root@v:~# ' });
    const session = await subject.ready();
    const before = session.read({ count: 10 }).totalLines;

    // A cursor move with no text: the clock must move (the shell is alive), the scrollback
    // must not gain a line.
    subject.feed('\u001b[K\u001b]0;t\u0007');

    expect(session.read({ count: 10 }).totalLines).toBe(before);
  });
});

describe('terminalEntry — background admission (E1)', () => {
  it('allows a server that already has a panel terminal or permits background connections', () => {
    expect(() => assertServerAllowsAgentTerminal({ id: 'srv-1', label: 'Prod', backgroundConnectionAllowed: true }, false)).not.toThrow();
    expect(() => assertServerAllowsAgentTerminal({ id: 'srv-1', label: 'Prod' }, true)).not.toThrow();
  });

  it('refuses a pure background terminal and names both ways to enable it', () => {
    expect(() => assertServerAllowsAgentTerminal({ id: 'srv-1', label: 'Prod' }, false)).toThrow(
      /does not allow background connections/
    );
    expect(() => assertServerAllowsAgentTerminal({ id: 'srv-1', label: 'Prod' }, false)).toThrow(
      /open a terminal tab for that server/
    );
  });
});

describe('ssh backend — pre-release reliability regressions', () => {
  it('captures early output arriving before spawn returns and closes connection on abort before start', async () => {
    const closeSpy = vi.fn();
    let emitEarly!: { output: (text: string) => void; exit: (info: { exitCode: number | null; signal: string | null }) => void };
    const backend = createSshTerminalBackend({
      type: 'ssh',
      idleSilenceMs: 25,
      sendTimeoutMs: 500,
      open: async (_name, handlers) => {
        emitEarly = handlers;
        handlers.output('Welcome banner\nroot@host:~$ ');
        return { write: vi.fn(), close: closeSpy };
      }
    });

    const session = await backend.spawn({ sessionId: 'pty-1', type: 'ssh', name: 'srv-1' });
    expect(session.motd).toContain('Welcome banner');
    await session.close('done');

    const controller = new AbortController();
    const abortBackend = createSshTerminalBackend({
      type: 'ssh',
      idleSilenceMs: 25,
      sendTimeoutMs: 500,
      open: async () => {
        controller.abort();
        return { write: vi.fn(), close: closeSpy };
      }
    });
    await expect(abortBackend.spawn({ sessionId: 'pty-2', type: 'ssh', name: 'srv-1', signal: controller.signal })).rejects.toThrow();
    expect(closeSpy).toHaveBeenCalledTimes(2);
    void emitEarly;
  });

  it('does not treat progress percentages like 45% as a shell prompt and preserves UTF-8 on tailBytes truncation', async () => {
    expect(looksLikePrompt('Downloading... 45%')).toBe(false);
    expect(looksLikePrompt('Downloading... 100% ')).toBe(false);
    expect(looksLikePrompt('user@host% ')).toBe(true);

    let handlers!: SshOutputHandlers;
    const utf8Backend = createSshTerminalBackend({
      type: 'ssh',
      idleSilenceMs: 20,
      sendTimeoutMs: 400,
      maxReadBytes: 5,
      open: async (_serverId, next) => {
        handlers = next;
        setTimeout(() => next.output('root@v:~# '), 0);
        return { write: vi.fn(), close: vi.fn() };
      }
    });
    const session = await utf8Backend.spawn({ sessionId: 'pty-3', type: 'ssh', name: 'srv-1' });
    handlers.output('你好世界\n');
    const page = session.read({ count: 5 });
    expect(page.truncated).toBe(true);
    expect(page.text).not.toContain('\uFFFD');
  });
});
