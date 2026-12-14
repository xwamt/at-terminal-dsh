/**
 * The terminal wire protocol, as a pure frame handler.
 *
 * One function turns a raw WebSocket frame into calls on an injected `deps`
 * surface — no socket, no state, no DOM — so every branch of the protocol the
 * Host implements (`dsh/channel.js` → `handleTerminalMessage`) is unit-tested
 * here rather than observed once through a browser.
 *
 * Frame contract (mirrors the Host):
 *
 * | in (Host → client)                        | effect                              |
 * |-------------------------------------------|-------------------------------------|
 * | `hello`                                   | `requestOpen()` — the socket is handshaked, ask for the PTY |
 * | `terminal.opened`                         | `onOpened()` — connected; report size |
 * | `terminal.output {data: base64}`          | `onOutput(bytes)` — legacy JSON path |
 * | binary `[0x01][idLen][UTF-8 id][bytes]`   | `onOutput(bytes)` — negotiated binary path |
 * | `terminal.status {state, text}`           | `onState({kind, text})`             |
 * | `terminal.error {code, message, fingerprint?}` | `onError(failure)`             |
 * | `terminal.closed {reason}`                | disconnected + `onClosed(reason)`   |
 * | `error {message}`                         | `onError({code:'frame-error'})`     |
 * | `bye`                                     | disconnected                        |
 *
 * Unknown frames are ignored, not guessed at. Both output transports stay accepted: an old
 * Host answers a client that asked for `binaryOutput` with JSON base64, and an old client never
 * asks for the binary path at all.
 */

import { asFailure, decodeBase64Frame, text } from './models';

/** Frame-type byte for terminal output in the binary channel (`0x01`). */
export const TERMINAL_BINARY_OUTPUT_FRAME = 0x01;

export interface TerminalBinaryOutputFrame {
  /** The Host-side terminal id this output belongs to. */
  id: string;
  /** Raw PTY bytes, not base64 — the whole point of the binary channel. */
  bytes: Uint8Array;
}

/**
 * Parse one binary terminal frame: `[1B frameType][1B idLen][UTF-8 id][raw bytes]`.
 *
 * The id is one byte of length because the client opens exactly one terminal per socket; the
 * byte exists to keep the format self-describing, not to multiplex thousands of ids. Returns
 * `null` for anything malformed or for a frame type this build does not know — the caller
 * ignores it rather than inventing output.
 */
const UTF8_DECODER = typeof TextDecoder === 'function' ? new TextDecoder('utf-8') : undefined;

export function parseTerminalBinaryFrame(raw: unknown): TerminalBinaryOutputFrame | null {
  let bytes: Uint8Array;
  if (raw instanceof Uint8Array) {
    bytes = raw;
  } else if (raw instanceof ArrayBuffer) {
    bytes = new Uint8Array(raw);
  } else {
    return null;
  }
  if (bytes.length < 2) return null;
  if (bytes[0] !== TERMINAL_BINARY_OUTPUT_FRAME) return null;
  const idLength = bytes[1];
  if (bytes.length < 2 + idLength) return null;
  let id: string;
  try {
    id = (UTF8_DECODER ?? new TextDecoder('utf-8')).decode(bytes.subarray(2, 2 + idLength));
  } catch {
    // A page without TextDecoder cannot reliably decode a non-ASCII id; treating the frame as
    // malformed is better than guessing, and the legacy JSON path remains available.
    return null;
  }
  return { id, bytes: bytes.subarray(2 + idLength) };
}

export interface TerminalSessionState {
  kind: 'idle' | 'connecting' | 'connected' | 'disconnected';
  text: string;
}

export interface TerminalFrameDeps {
  /** The socket finished its handshake; open the PTY with the current size/server. */
  requestOpen(): void;
  /** The PTY is open. Carries the Host's terminal id, which scopes this tab's SFTP reads. */
  onOpened(terminalId: string): void;
  onState(state: TerminalSessionState): void;
  /** One decoded chunk of remote output, as bytes. */
  onOutput(bytes: Uint8Array): void;
  /**
   * `host`/`port` name the host a host-key refusal was actually about, and are absent
   * otherwise.
   *
   * With a jump host these are the **bastion**, not the server the user picked: the jump
   * host's key is verified first, so it is the one refused first. The body needs them to
   * record an accepted fingerprint against the right address — sending only the server id
   * is what left the bastion permanently untrusted while the store looked updated.
   *
   * Absent rather than empty when the frame carries none, because the trust button branches
   * on the pair and an empty host is not a host.
   */
  onError(failure: {
    code: string;
    message: string;
    fingerprint: string;
    host?: string;
    port?: number;
  }): void;
  onClosed(reason: string): void;
}

export interface TerminalFrameHandler {
  handle(raw: unknown): void;
}

export function createTerminalFrameHandler(deps: TerminalFrameDeps): TerminalFrameHandler {
  return {
    handle(raw: unknown): void {
      /*
       * Binary frames arrive when the socket's `binaryType` is `arraybuffer` AND this client
       * negotiated `binaryOutput: true` on `terminal.open`. Checking before `JSON.parse` is
       * deliberate: `String(new ArrayBuffer(...))` is `"[object ArrayBuffer]"`, which would
       * otherwise fail parsing and drop the output silently — the worst possible outcome.
       */
      if (typeof raw !== 'string') {
        const frame = parseTerminalBinaryFrame(raw);
        if (frame !== null && frame.bytes.length > 0) deps.onOutput(frame.bytes);
        return;
      }
      let message: { type?: unknown; [key: string]: unknown };
      try {
        message = JSON.parse(raw) as { type?: unknown };
      } catch {
        return;
      }
      if (message === null || typeof message !== 'object') return;
      const type = message.type;

      if (type === 'hello') {
        deps.requestOpen();
        return;
      }
      if (type === 'terminal.opened') {
        // The Host's id for this session. Absent on an older Host build, which yields ''
        // and leaves the file tree unscoped — the single-terminal behaviour, degraded but
        // not broken, rather than a hard failure against a mismatched pair.
        deps.onOpened(text(message.terminalId));
        return;
      }
      if (type === 'terminal.output') {
        if (typeof message.data !== 'string' || message.data === '') return;
        let bytes: Uint8Array;
        try {
          bytes = decodeBase64Frame(message.data);
        } catch (error) {
          const failure = asFailure(error);
          deps.onError({ code: failure.code, message: failure.message, fingerprint: '' });
          return;
        }
        if (bytes.length === 0) return;
        deps.onOutput(bytes);
        return;
      }
      if (type === 'terminal.status') {
        const state = typeof message.state === 'string' ? message.state : 'disconnected';
        deps.onState({
          kind:
            state === 'connected' || state === 'connecting' || state === 'disconnected'
              ? state
              : 'disconnected',
          text: text(message.text)
        });
        return;
      }
      if (type === 'terminal.error') {
        // `host` and `port` are carried **independently**. A frame can name a host and a
        // port that did not survive the wire as a number (`"22"`), and dropping the host
        // along with it would send the trust request back to the server instead of the host
        // that actually refused — the exact mistake that made a jump host permanently
        // untrusted. Each is admitted only in its own right, and an absent one stays absent
        // rather than becoming `''`, which the trust button would read as a real host.
        const host = typeof message.host === 'string' && message.host !== '' ? message.host : undefined;
        const port = typeof message.port === 'number' ? message.port : undefined;
        deps.onError({
          code: text(message.code) || 'terminal-error',
          message: text(message.message),
          fingerprint: text(message.fingerprint),
          ...(host === undefined ? {} : { host }),
          ...(port === undefined ? {} : { port })
        });
        return;
      }
      if (type === 'terminal.closed') {
        deps.onState({ kind: 'disconnected', text: '' });
        deps.onClosed(text(message.reason));
        return;
      }
      if (type === 'error') {
        deps.onError({ code: 'frame-error', message: text(message.message), fingerprint: '' });
        return;
      }
      if (type === 'bye') {
        deps.onState({ kind: 'disconnected', text: '' });
      }
    }
  };
}