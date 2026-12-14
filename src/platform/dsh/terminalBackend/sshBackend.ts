/**
 * The `ssh` PTY backend: a remote shell that survives across tool calls.
 *
 * dsh already has a terminal *registry* (`ctx.terminals`) and a set of tools
 * (`terminal_open` / `terminal_send` / `terminal_read` / `terminal_signal` /
 * `terminal_close`). What it does not have is a backend that runs those sessions on a
 * **remote** host — the shipped one spawns a local pty through `ctx.subprocess`. So this
 * file implements the backend half of the published contract and nothing else:
 *
 *   backend  = { type, spawn(spec) -> session }
 *   spec     = { sessionId, owner, type, name?, cwd?, signal }
 *   session  = { motd, startSend, read, signal, close, status }
 *   send     = { viewport, waitReason, sessionStatus, truncated }
 *   read     = { text, totalLines, lineBegin, lineEnd, truncated }
 *   status   = { kind: 'running' } | { kind: 'exited', exitCode, signal }
 *
 * Verified against the installed packages (`@deepseek-ai/dsh-terminal` 0.2.1-rc.2 and
 * `@deepseek-ai/dsh-terminal-bash` 0.2.1-rc.2, read out of `app.asar`), not against
 * documentation — none of this is published on npm.
 *
 * ## Two places where SSH is *not* a local pty, stated rather than papered over
 *
 * 1. **Readiness.** The local backend inspects its pty's foreground process:
 *    `stdin_read` there means "the foreground process is the shell, blocked on stdin". An
 *    SSH session has no such probe — `ssh2` gives a byte stream and nothing else. So the
 *    evidence here is the **prompt text at the tail** of the output after a quiet period.
 *    A prompt is real evidence the shell is waiting; it is *not* the same evidence the
 *    local backend has, and the wait reason says `stdin_read` only when that prompt was
 *    actually seen. Otherwise the session settles as `inferred_idle`, which is exactly the
 *    weaker claim it sounds like.
 * 2. **Signals.** `ssh2` has no side channel for `kill -SIG`. Claiming `delivered: true`
 *    with an invented `targetPgid` would be fabricated evidence, and the tool's output
 *    schema (`delivered: const true`, `targetPgid: integer`) leaves no honest way to say
 *    "no". So `signal()` **throws**, and the message names the two real options: write
 *    `\u0003` (which is what a terminal sends for Ctrl+C) or close the session.
 *
 * ## Where the server comes from
 *
 * `terminal_open` takes `{ type, name?, cwd? }` — there is **no** `serverId` parameter, so
 * `name` is the selector: a server id or label. With no name, the caller decides (see
 * `terminalEntry.ts`, which applies the same single-vs-many rule the tools use). Note that
 * the registry also stores `name` as the session's owner-local display name, so an SSH
 * session's name doubles as its target — which is honest, because for this backend they
 * genuinely are the same choice.
 */

/** The owner shape the terminal registry passes through; narrowed for the policy checks. */
export interface TerminalSpawnOwner {
  id?: string;
  session?: {
    header?: {
      origin?: 'subagent';
    };
  };
}

/** What the backend needs from the environment; everything testable is injected. */
export interface SshBackendDeps {
  /** Backend type as the model will name it in `terminal_open`. */
  type?: string;
  /** Remote geometry requested at connect time. */
  rows?: number;
  cols?: number;
  /** Quiet period after which a send is considered settled. */
  idleSilenceMs?: number;
  /** Hard cap on one send. */
  sendTimeoutMs?: number;
  /** Cap on one `read()` page, in bytes. */
  maxReadBytes?: number;
  /** Scrollback retention, in lines. */
  scrollbackLines?: number;
  /** How many live sessions one Agent may hold; the official panel uses four. */
  maxSessionsPerOwner?: number;
  /** Whether a SubAgent may open an invisible persistent terminal (default false). */
  allowSubagents?: boolean;
  /** Connect to one server and hand back a byte-level channel. */
  open(serverId: string, handlers: SshOutputHandlers): Promise<SshConnection>;
}

/** Output, exit and failure, as the connection reports them. */
export interface SshOutputHandlers {
  output(text: string): void;
  exit(info: { exitCode: number | null; signal: string | null }): void;
}

export interface SshConnection {
  write(data: string): void;
  close(): void;
}

export interface TerminalSessionStatus {
  kind: 'running' | 'exited';
  exitCode?: number | null;
  signal?: string | null;
}

/** Why a send settled. Deliberately the same four names the registry's tools render. */
export type TerminalWaitReason = 'stdin_read' | 'inferred_idle' | 'timeout' | 'session_exit';

export interface TerminalSendOutcome {
  viewport: string;
  waitReason: TerminalWaitReason;
  sessionStatus: TerminalSessionStatus;
  truncated: boolean;
}

/** Output produced since the previous read of one live send operation. */
export interface TerminalSendRead {
  delta: string;
  truncated: boolean;
}

export interface TerminalSendOperation {
  readonly done: Promise<TerminalSendOutcome>;
  readonly settled: boolean;
  readOutput(): TerminalSendRead;
  cancel(): boolean;
}

export interface TerminalSpawnSpec {
  sessionId: string;
  type: string;
  name?: string;
  cwd?: string;
  signal?: AbortSignal;
  /** Exact live owner the registry handed to the backend. */
  owner?: TerminalSpawnOwner;
}

/**
 * Escape sequences that carry no text: OSC (window title, hyperlinks), CSI (colour, cursor),
 * charset designation and keypad-mode toggles.
 *
 * Kept as a list rather than one alternation so each shape can be read on its own; the OSC
 * form appears in this stream on **every prompt** (`\u001b]0;root@host:~ \u0007`), which is why
 * it is first.
 */
const ESCAPE_SEQUENCES: readonly RegExp[] = [
  // eslint-disable-next-line no-control-regex
  /\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g,
  // eslint-disable-next-line no-control-regex
  /\u001b\[[0-9;?]*[ -/]*[@-~]/g,
  // eslint-disable-next-line no-control-regex
  /\u001b[()][A-Za-z0-9]/g,
  // eslint-disable-next-line no-control-regex
  /\u001b[=>]/g
];

/** Strip ANSI so prompt detection reads text, not escape codes. */
export function stripAnsi(text: string): string {
  return ESCAPE_SEQUENCES.reduce((acc, pattern) => acc.replace(pattern, ''), text);
}

/**
 * What the session actually stores: the stream with escapes gone and CRLF folded.
 *
 * A raw pty stream is a *terminal* stream — it carries colour, cursor moves and a window
 * title per prompt. Every consumer here is text: the registry's `viewport`/`read` return
 * strings that the model reads and the transcript renders, so the escapes were pure noise
 * (and noise the model paid tokens for: a prompt cost ~30 invisible characters).
 *
 * This is deliberately **lossy** for colour: what is left is what a plain-text terminal
 * would print. If a future panel wants colour back, the bytes to re-render it do not exist
 * any more — that is the trade being made, and it is the same trade `dsh-terminal-bash`
 * leaves to its renderer, which this backend has no equivalent of.
 *
 * Only line endings are normalised (`\r\r\n` is what an SSH login banner emits); a lone `\r`
 * in the middle of a line is left alone, because collapsing it would merge lines that a
 * progress bar deliberately overwrote in place, and interpreting that is a terminal
 * emulator's job, not a backend's.
 */
export function sanitizeOutput(text: string): string {
  return stripAnsi(text).replace(/\r+\n/g, '\n');
}

/**
 * Does the tail look like a shell waiting for input?
 *
 * A prompt ends a line with one of `$ # % >` (optionally followed by a space). This is
 * text evidence and it is allowed to be wrong in both directions — which is why the
 * caller gets `stdin_read` only when it matched, and `inferred_idle` otherwise. Being
 * conservative here costs a weaker claim, never a false one.
 */
const PROMPT_TAIL = /(?:^|\n)[^\n]{0,160}[#$%>]\s*$/;
const PROGRESS_PERCENT_TAIL = /(?:^|[\s(:[])\d+(?:\.\d+)?%\s*$/;

/**
 * Prompt-tail fast path: when the last output was a prompt, 100ms of silence is already
 * strong evidence the shell is waiting. A non-prompt tail stays conservative and waits for
 * the full `idleSilenceMs` window (350ms by default) before claiming `inferred_idle`.
 */
const PROMPT_FAST_SETTLE_MS = 100;

/**
 * Prompt test for text that has already been through {@link sanitizeOutput}.
 *
 * The stream is sanitised on the way into the scrollback, so the feed path must not pay for
 * the four `ESCAPE_SEQUENCES` regexes a second time. Only the last line can be a prompt, and
 * the regex never looks back further than 160 characters, so a bounded tail is enough.
 */
function hasSanitizedPromptTail(tail: string): boolean {
  return PROMPT_TAIL.test(tail) && !PROGRESS_PERCENT_TAIL.test(tail);
}

export function looksLikePrompt(tail: string): boolean {
  return hasSanitizedPromptTail(stripAnsi(tail));
}

/**
 * One remote shell, presented as the session the registry expects.
 *
 * Everything here is synchronous bookkeeping around an asynchronous stream, so the class
 * holds no policy of its own beyond the readiness rules documented above.
 */
export class SshPtySession {
  motd = '';
  private readonly buffer: BoundedScrollback;
  private statusValue: TerminalSessionStatus = { kind: 'running' };
  private closing = false;
  private closePromise?: Promise<void>;
  private active?: SshSendOperation;
  private abortCleanup?: () => void;
  private lastOutputAt = Date.now();
  /** True once the current send has produced real text, so a stale prompt is not fast-settled. */
  private outputSinceSend = false;
  private settleTimer?: ReturnType<typeof setTimeout>;
  private deadlineTimer?: ReturnType<typeof setTimeout>;
  private exitWaiters: Array<() => void> = [];

  constructor(
    private readonly connection: SshConnection,
    private readonly config: Required<Pick<SshBackendDeps, 'idleSilenceMs' | 'sendTimeoutMs' | 'maxReadBytes'>> & {
      scrollbackLines: number;
    }
  ) {
    this.buffer = new BoundedScrollback(64 * 1024, config.scrollbackLines);
  }

  /** Called by the backend for every chunk the connection reports. */
  feed(chunk: string): void {
    // Sanitised on the way in so the scrollback, the viewport and the read pages are the
    // same text; sanitising on the way out would leave three places to forget (S6 real run:
    // every prompt arrived as `\u001b]0;root@cl:/tmp\u0007\u001b[32mroot@cl\u001b[0m$`).
    const text = sanitizeOutput(chunk);
    this.lastOutputAt = Date.now();
    if (text.length > 0) {
      // One copy, not three: a send reads its viewport by cursor from this session scrollback
      // instead of mirroring every chunk into an operation buffer and an unread buffer.
      this.buffer.append(text);
      if (this.active !== undefined) this.outputSinceSend = true;
    }
    // Any data — even only escape sequences — is liveness and must push the quiet window out.
    this.rescheduleSettle();
  }

  /** Called once when the remote side ends. */
  end(info: { exitCode: number | null; signal: string | null }): void {
    if (this.statusValue.kind === 'exited') return;
    this.statusValue = { kind: 'exited', exitCode: info.exitCode, signal: info.signal };
    if (this.active !== undefined) this.settle(this.active, 'session_exit');
    for (const resolve of this.exitWaiters.splice(0)) resolve();
  }

  /**
   * Wait for the shell to reach its first prompt, and keep that as the MOTD.
   *
   * Same shape as the local backend's startup: one send with no text. If it settles as
   * `timeout` or `session_exit` the spawn fails, because a session that never produced a
   * prompt is not one the caller can use.
   */
  async start(): Promise<void> {
    const outcome = await this.startSend({ text: '', submit: false }).done;
    if (outcome.waitReason === 'session_exit') {
      throw new Error('SSH session ended during startup.');
    }
    if (outcome.waitReason === 'timeout') {
      throw new Error(
        `SSH session did not reach a prompt within ${Math.round(this.config.sendTimeoutMs / 1000)}s.`
      );
    }
    this.motd = outcome.viewport;
  }

  startSend(request: { text: string; submit?: boolean; signal?: AbortSignal }): TerminalSendOperation {
    if (this.closing) throw new Error('Terminal session is closing.');
    if (this.statusValue.kind === 'exited') throw new Error('Terminal session has exited.');
    if (this.active !== undefined) throw new Error('Terminal session already has an active send.');
    if (request.signal?.aborted === true) throw new Error('Terminal send aborted before write.');

    const operation = new SshSendOperation(this.buffer, (reason, fromCancel) => {
      void fromCancel;
      this.settle(operation, reason);
    });
    this.active = operation;
    this.outputSinceSend = false;
    this.lastOutputAt = Date.now();
    this.arm(operation);

    const input = `${request.text}${request.submit === true ? '\r' : ''}`;
    try {
      if (input.length > 0) this.connection.write(input);
    } catch (error) {
      this.fail(operation, error);
      return operation;
    }
    if (request.signal !== undefined) {
      const signal = request.signal;
      const onAbort = (): void => {
        operation.cancel();
      };
      signal.addEventListener('abort', onAbort, { once: true });
      this.abortCleanup = () => signal.removeEventListener('abort', onAbort);
    }
    return operation;
  }

  read(request: { offset?: number; count?: number } = {}): {
    text: string;
    totalLines: number;
    lineBegin: number;
    lineEnd: number;
    truncated: boolean;
  } {
    const totalLines = this.buffer.totalLines;
    const offset = request.offset ?? 0;
    const count = request.count ?? 500;
    if (!Number.isSafeInteger(offset) || offset < 0) {
      throw new Error('Terminal read offset must be a non-negative safe integer.');
    }
    if (!Number.isSafeInteger(count) || count <= 0) {
      throw new Error('Terminal read count must be a positive safe integer.');
    }
    if (offset >= totalLines) {
      return { text: '', totalLines, lineBegin: offset, lineEnd: offset, truncated: this.buffer.truncated };
    }
    // Offset is newest-relative, exactly as the local backend defines it: 0 is the last page.
    const end = totalLines - offset;
    const start = Math.max(0, end - count);
    // Line-array indexing: only the requested page is joined, never the whole scrollback.
    const page = this.buffer.sliceLines(start, end);
    const text = tailBytes(page, this.config.maxReadBytes);
    const returnedLines = text.text.length === 0 ? 0 : text.text.split('\n').length;
    return {
      text: text.text,
      totalLines,
      lineBegin: offset,
      lineEnd: offset + returnedLines,
      truncated: this.buffer.truncated || text.truncated
    };
  }

  /**
   * Signals are refused, on purpose — see the header.
   *
   * `ssh2` has no pty-signal channel, and the tool's output schema demands
   * `delivered: true` with an integer `targetPgid`. There is no honest value for either,
   * so this throws with the two things that do work.
   */
  signal(name: string): never {
    throw new Error(
      `An SSH terminal cannot deliver ${name}: the remote pty has no signal channel. ` +
        'Send Ctrl+C through terminal_send ("\\u0003") or close the session with terminal_close.'
    );
  }

  status(): TerminalSessionStatus {
    return this.statusValue;
  }

  close(reason: string): Promise<void> {
    void reason;
    this.closing = true;
    if (this.closePromise !== undefined) return this.closePromise;
    this.closePromise = (async () => {
      try {
        this.connection.close();
      } finally {
        // The connection reports the exit; if it does not (a channel that dies without
        // an `exit` event), the session must still settle or `terminal_close` hangs.
        this.end({ exitCode: null, signal: null });
      }
    })();
    return this.closePromise;
  }

  /** Resolve when the remote side ends — used by the backend to fail a spawn cleanly. */
  whenExited(): Promise<void> {
    if (this.statusValue.kind === 'exited') return Promise.resolve();
    return new Promise((resolve) => this.exitWaiters.push(resolve));
  }

  /**
   * Arm one send: a fixed total-deadline timer plus a quiet-window timer that every chunk of
   * output pushes out again. Nothing polls, so an idle session costs no wakeups.
   */
  private arm(operation: SshSendOperation): void {
    this.clearTimers();
    this.deadlineTimer = setTimeout(() => {
      if (this.active !== operation || operation.settled) return;
      this.settle(operation, 'timeout');
    }, this.config.sendTimeoutMs);
    this.deadlineTimer.unref?.();
    this.scheduleSettle(operation);
  }

  /** Reset the quiet-window timer to the first moment a prompt could settle this send. */
  private rescheduleSettle(): void {
    if (this.active === undefined) return;
    this.scheduleSettle(this.active);
  }

  private scheduleSettle(operation: SshSendOperation): void {
    if (this.active !== operation || operation.settled) return;
    if (this.settleTimer !== undefined) clearTimeout(this.settleTimer);
    const promptWait = Math.min(PROMPT_FAST_SETTLE_MS, this.config.idleSilenceMs);
    const quietFor = Date.now() - this.lastOutputAt;
    const wait = Math.max(0, promptWait - quietFor);
    this.settleTimer = setTimeout(() => this.checkSettle(operation), wait);
    this.settleTimer.unref?.();
  }

  private checkSettle(operation: SshSendOperation): void {
    this.settleTimer = undefined;
    if (this.active !== operation || operation.settled) return;
    if (this.statusValue.kind === 'exited') {
      this.settle(operation, 'session_exit');
      return;
    }
    const quietFor = Date.now() - this.lastOutputAt;
    const promptWait = Math.min(PROMPT_FAST_SETTLE_MS, this.config.idleSilenceMs);
    // `buffer` only ever holds sanitised text, so check its last 200 characters directly;
    // `looksLikePrompt` stays the public, strip-on-entry wrapper for raw callers. Requiring
    // real output since the send started keeps a stale prompt from settling a command that
    // has not produced anything yet.
    if (
      quietFor >= promptWait &&
      this.outputSinceSend &&
      hasSanitizedPromptTail(this.buffer.tail(200))
    ) {
      this.settle(operation, 'stdin_read');
      return;
    }
    if (quietFor >= this.config.idleSilenceMs) {
      this.settle(operation, hasSanitizedPromptTail(this.buffer.tail(200)) ? 'stdin_read' : 'inferred_idle');
      return;
    }
    // No prompt in the tail: keep waiting for the full conservative idle window.
    const remaining = Math.max(0, this.config.idleSilenceMs - quietFor);
    this.settleTimer = setTimeout(() => this.checkSettle(operation), remaining);
    this.settleTimer.unref?.();
  }

  private clearTimers(): void {
    if (this.abortCleanup !== undefined) {
      this.abortCleanup();
      this.abortCleanup = undefined;
    }
    if (this.settleTimer !== undefined) {
      clearTimeout(this.settleTimer);
      this.settleTimer = undefined;
    }
    if (this.deadlineTimer !== undefined) {
      clearTimeout(this.deadlineTimer);
      this.deadlineTimer = undefined;
    }
  }

  private settle(operation: SshSendOperation, reason: TerminalWaitReason): void {
    if (this.active !== operation) return;
    this.active = undefined;
    this.clearTimers();
    const view = operation.consume();
    operation.resolve({
      viewport: view.text,
      waitReason: reason,
      sessionStatus: this.statusValue,
      truncated: view.truncated
    });
  }

  private fail(operation: SshSendOperation, error: unknown): void {
    if (this.active !== operation) return;
    this.active = undefined;
    this.clearTimers();
    operation.reject(error);
  }
}

/** A promise plus its two settlers —  is newer than this lib target. */
function createDeferred<T>(): { promise: Promise<T>; resolve(value: T): void; reject(error: unknown): void } {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  // The rejection is observed by the caller's `done`; this keeps a cancelled send from
  // surfacing as an unhandled rejection when nobody is awaiting it any more.
  promise.catch(() => undefined);
  return { promise, resolve, reject };
}

/** Maximum one send viewport: 48 KiB or 2000 display lines, unchanged from the old buffers. */
const SEND_VIEWPORT_BYTES = 48 * 1024;
const SEND_VIEWPORT_LINES = 2000;

/** A position in a {@link BoundedScrollback}: line sequence number plus character offset. */
interface ScrollCursor {
  /** Monotonic line number; `baseLineSeq + index` for a complete line, or the partial line. */
  seq: number;
  /** Character offset inside that line, counted from the line's original start. */
  offset: number;
}

/** A cursor-bounded read of the scrollback. */
export interface ScrollSlice {
  text: string;
  /** Cursor to pass to the next `sliceFrom` call; equal to the end of the buffer. */
  nextSeq: number;
  nextOffset: number;
  /** True when the requested cursor was already dropped from the head, or its partial line was. */
  truncated: boolean;
}

/** One send: what it collected, whether it settled, and how to cancel it. */
class SshSendOperation implements TerminalSendOperation {
  /** Where this send's viewport begins in the session scrollback. */
  private readonly startSeq: number;
  private readonly startOffset: number;
  /** Cursor advanced only by {@link readOutput}; independent of the final `consume()` viewport. */
  private readSeq: number;
  private readOffset: number;
  private readonly deferred = createDeferred<TerminalSendOutcome>();
  private finished = false;
  private cancelled = false;

  constructor(
    private readonly scrollback: BoundedScrollback,
    private readonly onCancel: (reason: TerminalWaitReason, fromCancel: boolean) => void
  ) {
    const cursor = scrollback.endCursor();
    this.startSeq = cursor.seq;
    this.startOffset = cursor.offset;
    this.readSeq = cursor.seq;
    this.readOffset = cursor.offset;
  }

  get done(): Promise<TerminalSendOutcome> {
    return this.deferred.promise;
  }

  get settled(): boolean {
    return this.finished;
  }

  /**
   * The background-job pull source (`dsh-tool-terminal/background.ts`) calls this repeatedly
   * and turns each result into an offset-counted job chunk. It advances only its own cursor,
   * so a background consumer can never eat output the final `viewport` still promises.
   */
  readOutput(): TerminalSendRead {
    const slice = this.scrollback.sliceFrom(this.readSeq, this.readOffset);
    this.readSeq = slice.nextSeq;
    this.readOffset = slice.nextOffset;
    const delta = capViewport(slice.text);
    return { delta: delta.text, truncated: slice.truncated || delta.truncated };
  }

  consume(): { text: string; truncated: boolean } {
    // Always from `startSeq`: `consume()` is the end-of-send viewport and must include every
    // byte the send produced, regardless of how often `readOutput()` drained in between.
    const slice = this.scrollback.sliceFrom(this.startSeq, this.startOffset);
    const viewport = capViewport(slice.text);
    return { text: viewport.text, truncated: slice.truncated || viewport.truncated };
  }

  resolve(outcome: TerminalSendOutcome): void {
    if (this.finished) return;
    this.finished = true;
    this.deferred.resolve(outcome);
  }

  reject(error: unknown): void {
    if (this.finished) return;
    this.finished = true;
    this.deferred.reject(error);
  }

  cancel(): boolean {
    if (this.finished || this.cancelled) return false;
    this.cancelled = true;
    // Cancellation is not a wait reason of its own: the send stops waiting and reports
    // what it has. `inferred_idle` would claim the shell went quiet; `timeout` would claim
    // the deadline passed. Neither is true, so the caller's own abort surfaces instead.
    this.onCancel('inferred_idle', true);
    return true;
  }
}

/**
 * Incremental line-level scrollback with byte and line caps, dropping from the head.
 *
 * The old implementation re-concatenated and re-split the whole retained text on every chunk
 * (O(n²) over a 10MB stream). This one keeps complete lines as strings and only touches the
 * new chunk: `append()` splits that chunk, updates the unterminated `partial` tail, and evicts
 * whole head lines when a cap is crossed. Evicted lines advance `baseLineSeq`, which is what
 * makes `sliceFrom(seq)` able to say whether a consumer's cursor fell off the head.
 */
export class BoundedScrollback {
  /** Complete lines without their trailing `\n`; `lines[lineStart]` is the oldest retained. */
  private lines: string[] = [];
  /** UTF-8 byte length of each complete line, without its newline. */
  private lineBytes: number[] = [];
  /** Characters already cut from the head of each line (only non-zero for a trimmed partial). */
  private lineDropped: number[] = [];
  /** Head index into `lines`; eviction advances it instead of shifting the whole array. */
  private lineStart = 0;
  /** Number of retained complete lines (`lines[lineStart .. lineStart + lineCount)`). */
  private lineCount = 0;
  /** The unterminated tail line; an empty string when the text ends with a newline. */
  private partial = '';
  /** Whether `partial` is pure ASCII (its length then equals its UTF-8 byte count). */
  private partialAscii = true;
  /** Characters already cut from the head of the current partial line. */
  private partialDroppedChars = 0;
  private partialTrimmed = false;
  /** Bytes in all retained complete lines (including their newlines) plus `partial`. */
  private byteCount = 0;
  /** Sequence number of the oldest retained line; monotonic across evictions. */
  private baseLineSeq = 0;
  private dropped = false;

  constructor(
    private readonly maxBytes: number,
    private readonly maxLines: number
  ) {}

  /** True once any output has been dropped from the head at any point. */
  get truncated(): boolean {
    return this.dropped;
  }

  /** Total display lines, matching `text.split('\n').length` (0 only for empty text). */
  get totalLines(): number {
    return this.lineCount === 0 && this.partial.length === 0 ? 0 : this.lineCount + 1;
  }

  /** Cursor at the current end of the buffer — a snapshot that survives later appends. */
  endCursor(): ScrollCursor {
    return {
      seq: this.baseLineSeq + this.lineCount,
      offset: this.partialDroppedChars + this.partial.length
    };
  }

  append(chunk: string): void {
    if (chunk.length === 0) return;
    // Concatenation adds bytes one-for-one; only the new chunk is measured. A byte count
    // equal to the UTF-16 length is the cheap proof that the chunk is pure ASCII, which lets
    // every line split out of it account for bytes without another Buffer call.
    const chunkBytes = Buffer.byteLength(chunk, 'utf8');
    this.byteCount += chunkBytes;
    const chunkAscii = chunkBytes === chunk.length;
    const firstNewline = chunk.indexOf('\n');
    if (firstNewline === -1) {
      this.partial += chunk;
      this.partialAscii = this.partialAscii && chunkAscii;
    } else {
      const parts = chunk.split('\n');
      // The first segment completes the previous partial line (which may be empty).
      this.pushLine(this.partial + parts[0], this.partialDroppedChars, this.partialAscii && chunkAscii);
      this.partial = '';
      this.partialAscii = true;
      this.partialDroppedChars = 0;
      this.partialTrimmed = false;
      for (let index = 1; index < parts.length - 1; index += 1) {
        this.pushLine(parts[index], 0, chunkAscii);
      }
      const tail = parts[parts.length - 1];
      if (tail.length > 0) {
        this.partial = tail;
        this.partialAscii = chunkAscii;
      }
    }
    this.trim();
  }

  /**
   * Read from `seq` (optionally part-way through that line) to the current end.
   *
   * `nextSeq`/`nextOffset` point just past the returned text, so repeated calls append only
   * what arrived since the previous one. `truncated` is true when the requested position was
   * already evicted from the head.
   */
  sliceFrom(seq: number, offset = 0): ScrollSlice {
    let truncated = false;
    let startSeq = seq;
    let startOffset = offset;
    if (startSeq < this.baseLineSeq) {
      truncated = true;
      startSeq = this.baseLineSeq;
      startOffset = 0;
    }
    const partialSeq = this.baseLineSeq + this.lineCount;
    if (startSeq > partialSeq) {
      return { text: '', nextSeq: startSeq, nextOffset: 0, truncated };
    }

    const parts: string[] = [];
    if (startSeq === partialSeq) {
      if (startOffset < this.partialDroppedChars) {
        truncated = true;
        startOffset = this.partialDroppedChars;
      }
      parts.push(this.partial.slice(Math.max(0, startOffset - this.partialDroppedChars)));
    } else {
      const firstIndex = startSeq - this.baseLineSeq;
      for (let index = firstIndex; index < this.lineCount; index += 1) {
        const line = this.lines[this.lineStart + index];
        const droppedChars = this.lineDropped[this.lineStart + index];
        let from = index === firstIndex ? startOffset : 0;
        if (from < droppedChars) {
          truncated = true;
          from = droppedChars;
        }
        parts.push(line.slice(from - droppedChars));
      }
      // A trailing empty partial still contributes the final complete line's newline.
      parts.push(this.partial);
    }
    return {
      text: parts.join('\n'),
      nextSeq: partialSeq,
      nextOffset: this.partialDroppedChars + this.partial.length,
      truncated
    };
  }

  /** Join a newest-relative page of display lines, without rebuilding the whole scrollback. */
  sliceLines(start: number, end: number): string {
    const from = Math.max(0, start);
    const to = Math.min(end, this.totalLines);
    if (from >= to) return '';
    const parts = new Array<string>(to - from);
    for (let index = from; index < to; index += 1) {
      parts[index - from] =
        index < this.lineCount ? this.lines[this.lineStart + index] : this.partial;
    }
    return parts.join('\n');
  }

  /** The last `maxChars` characters of the retained text (used for prompt detection). */
  tail(maxChars: number): string {
    if (maxChars <= 0) return '';
    if (this.partial.length >= maxChars) return this.partial.slice(this.partial.length - maxChars);
    const parts: string[] = [this.partial];
    let remaining = maxChars - this.partial.length;
    for (let index = this.lineCount - 1; index >= 0 && remaining > 0; index -= 1) {
      const line = this.lines[this.lineStart + index];
      parts.unshift(line);
      remaining -= line.length + 1;
    }
    const text = parts.join('\n');
    return text.length <= maxChars ? text : text.slice(text.length - maxChars);
  }

  private pushLine(line: string, droppedChars: number, ascii: boolean): void {
    this.lines.push(line);
    this.lineBytes.push(ascii ? line.length : Buffer.byteLength(line, 'utf8'));
    this.lineDropped.push(droppedChars);
    this.lineCount += 1;
  }

  private trim(): void {
    // While complete lines remain, whole-line eviction is enough (the partial line is never
    // older than them). It also counts as one display line when deciding the line cap, which
    // is exactly how `split('\n')` counted it in the old implementation.
    while (this.lineCount > 0) {
      if (this.byteCount <= this.maxBytes && this.lineCount + 1 <= this.maxLines) break;
      this.evictOldestLine();
    }
    if (this.byteCount > this.maxBytes && this.partial.length > 0) {
      this.trimPartial();
    }
  }

  private evictOldestLine(): void {
    const index = this.lineStart;
    this.byteCount -= this.lineBytes[index] + 1;
    // Release the string reference even before compaction; the head pointer already hides it.
    this.lines[index] = '';
    this.lineBytes[index] = 0;
    this.lineDropped[index] = 0;
    this.lineStart += 1;
    this.lineCount -= 1;
    this.baseLineSeq += 1;
    this.dropped = true;
    // Compact occasionally so an ever-growing output does not grow the backing arrays forever.
    if (this.lineStart > 2048 && this.lineStart * 2 > this.lines.length) {
      this.lines = this.lines.slice(this.lineStart);
      this.lineBytes = this.lineBytes.slice(this.lineStart);
      this.lineDropped = this.lineDropped.slice(this.lineStart);
      this.lineStart = 0;
    }
  }

  /**
   * Trim a single over-long unterminated line from the head while keeping its newest bytes.
   *
   * The first trim keeps exactly `maxBytes`; later trims of the same growing line keep 75% of
   * the cap so a 10MB stream of newline-free chunks is O(n), not O(n × maxBytes) copies.
   */
  private trimPartial(): void {
    const oldLength = this.partial.length;
    const target = this.partialTrimmed ? Math.max(1, Math.floor(this.maxBytes * 0.75)) : this.maxBytes;
    const raw = Buffer.from(this.partial, 'utf8');
    let start = Math.max(0, raw.length - target);
    // Never begin in the middle of a UTF-8 code point: decoding that would turn a cut
    // character into U+FFFD (three bytes), which can exceed the cap again.
    while (start < raw.length && (raw[start]! & 0xc0) === 0x80) start += 1;
    this.partial = raw.subarray(start).toString('utf8');
    this.byteCount = Buffer.byteLength(this.partial, 'utf8');
    this.partialAscii = this.partial.length === this.byteCount;
    this.partialDroppedChars += oldLength - this.partial.length;
    this.partialTrimmed = true;
    this.dropped = true;
  }
}

/**
 * Apply the one-send viewport cap (48 KiB / 2000 lines) to text read from the scrollback,
 * keeping the newest tail just as the old per-send `BoundedScrollback` did.
 */
function capViewport(text: string): { text: string; truncated: boolean } {
  if (text.length === 0) return { text: '', truncated: false };
  let truncated = false;
  let result = text;
  const lines = result.split('\n');
  if (lines.length > SEND_VIEWPORT_LINES) {
    result = lines.slice(lines.length - SEND_VIEWPORT_LINES).join('\n');
    truncated = true;
  }
  const bytes = tailBytes(result, SEND_VIEWPORT_BYTES);
  return { text: bytes.text, truncated: truncated || bytes.truncated };
}

/** Keep the tail of a page, so a truncated read still ends at the newest output. */
function tailBytes(text: string, maxBytes: number): { text: string; truncated: boolean } {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return { text, truncated: false };
  const buffer = Buffer.from(text, 'utf8');
  let start = Math.max(0, buffer.length - maxBytes);
  while (start < buffer.length && (buffer[start] & 0xc0) === 0x80) start += 1;
  return { text: buffer.subarray(start).toString('utf8'), truncated: true };
}

/** The backend object the registry expects. */
export function createSshTerminalBackend(deps: SshBackendDeps): {
  type: string;
  spawn(spec: TerminalSpawnSpec): Promise<SshPtySession>;
} {
  const resolved = {
    idleSilenceMs: deps.idleSilenceMs ?? 350,
    sendTimeoutMs: deps.sendTimeoutMs ?? 30_000,
    maxReadBytes: deps.maxReadBytes ?? 64 * 1024,
    scrollbackLines: deps.scrollbackLines ?? 4000,
    maxSessionsPerOwner: deps.maxSessionsPerOwner ?? 4,
    allowSubagents: deps.allowSubagents ?? false
  };
  if (resolved.idleSilenceMs <= 0 || resolved.sendTimeoutMs <= 0) {
    throw new Error('at-terminal: idleSilenceMs and sendTimeoutMs must be positive');
  }
  if (!Number.isSafeInteger(resolved.maxSessionsPerOwner) || resolved.maxSessionsPerOwner <= 0) {
    throw new Error('at-terminal: maxSessionsPerOwner must be a positive integer');
  }
  /** Live session count per owner; decremented exactly once when that session exits. */
  const ownerCounts = new Map<string, number>();
  const releaseOwner = (ownerId: string): void => {
    const count = ownerCounts.get(ownerId) ?? 0;
    if (count <= 1) ownerCounts.delete(ownerId);
    else ownerCounts.set(ownerId, count - 1);
  };
  return {
    type: deps.type ?? 'ssh',
    async spawn(spec: TerminalSpawnSpec): Promise<SshPtySession> {
      spec.signal?.throwIfAborted();
      const ownerId = typeof spec.owner?.id === 'string' && spec.owner.id !== '' ? spec.owner.id : undefined;
      // A persistent SSH terminal is not one of the user's visible panel tabs: a SubAgent
      // opening one creates a process the user can neither see nor close. The official
      // terminal panel refuses this for the same reason; the actionable alternative is the
      // one-shot command tool.
      if (!resolved.allowSubagents && spec.owner?.session?.header?.origin === 'subagent') {
        throw new Error(
          'Subagents cannot open persistent SSH terminals because the user cannot see them; ' +
            'use at_terminal_run_remote_command instead.'
        );
      }
      if (ownerId !== undefined) {
        const live = ownerCounts.get(ownerId) ?? 0;
        if (live >= resolved.maxSessionsPerOwner) {
          throw new Error(
            `Agent ${ownerId} already has ${live} live SSH terminals (limit ${resolved.maxSessionsPerOwner}); ` +
              'close one with terminal_close before opening another.'
          );
        }
        ownerCounts.set(ownerId, live + 1);
      }
      let session: SshPtySession | undefined;
      let connection: SshConnection | undefined;
      const earlyOutput: string[] = [];
      let earlyExit: { exitCode: number | null; signal: string | null } | undefined;
      try {
        // `name` is the server selector for this backend — see the header. The registry
        // requires a non-empty name when one is given, and hands it through untouched.
        const serverId = spec.name;
        if (serverId === undefined) {
          throw new Error(
            'at-terminal: open an SSH terminal with name set to the server id or label; ' +
              'this backend has no default target.'
          );
        }
        connection = await deps.open(serverId, {
          output: (text) => {
            if (session !== undefined) session.feed(text);
            else earlyOutput.push(text);
          },
          exit: (info) => {
            if (session !== undefined) session.end(info);
            else earlyExit = info;
          }
        });
        spec.signal?.throwIfAborted();
        session = new SshPtySession(connection, resolved);
        const starting = session.start();
        for (const chunk of earlyOutput.splice(0)) session.feed(chunk);
        if (earlyExit !== undefined) session.end(earlyExit);
        await starting;
        // `terminal_open({ cwd })` must mean the same thing the local backend's cwd means:
        // the shell starts there. SSH has no cwd parameter at the channel layer, so make it
        // the first command — quoted as one POSIX word so a path with spaces/quotes survives.
        if (typeof spec.cwd === 'string' && spec.cwd.trim() !== '') {
          const quoted = spec.cwd.replace(/'/g, "'\\''");
          const cd = await session.startSend({ text: `cd -- '${quoted}'`, submit: true }).done;
          if (cd.waitReason === 'timeout' || cd.waitReason === 'session_exit') {
            throw new Error(`SSH session could not enter cwd "${spec.cwd}" (${cd.waitReason}).`);
          }
        }
        if (ownerId !== undefined) {
          void session.whenExited().then(() => releaseOwner(ownerId));
        }
        return session;
      } catch (error) {
        // A spawn that fails after connecting must release the connection: the registry
        // never publishes it, so nothing else would ever close it.
        if (session !== undefined) {
          await session.close('spawn failed').catch(() => undefined);
        } else if (connection !== undefined) {
          try {
            connection.close();
          } catch {}
        }
        if (ownerId !== undefined) releaseOwner(ownerId);
        throw error;
      }
    }
  };
}
