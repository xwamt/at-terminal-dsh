import { StringDecoder } from 'node:string_decoder';
import type { ClientChannel } from 'ssh2';
import type { ConfigManager } from '../config/ConfigManager';
import type { ServerConfig } from '../config/schema';
import { SshConnectionHub, type SshClientLease } from '../ssh/SshConnectionHub';
import type { HostKeyVerifier } from '../ssh/SshConnectionConfig';
import { wrapCommand } from './remoteCommandShell';

export { MAX_CONCURRENT_CHANNELS } from '../ssh/SshConnectionHub';

/** One decoded chunk of remote output, tagged with the stream it came from. */
export interface RemoteCommandOutputChunk {
  channel: 'stdout' | 'stderr';
  text: string;
}

export interface RemoteCommandRequest {
  command: string;
  cwd?: string;
  /**
   * Deadline in milliseconds. `0` means **no deadline**: the caller owns the lifetime.
   *
   * Only the background path sets it, because a background command's lifetime is the job's
   * and the job is what stops it. `undefined` keeps the documented default, so nothing that
   * existed before this field changed meaning.
   */
  timeoutMs?: number;
  maxOutputBytes?: number;
  signal?: AbortSignal;
  /**
   * Called as output arrives, in addition to the buffered result.
   *
   * A background job needs this: its reader (`job_output`) reads a ring that must fill
   * while the command runs, and a command that only returns at the end would make the
   * feature useless for anything long. Text is decoded with a streaming decoder so a
   * multi-byte character split across two TCP segments is not mangled — the buffered
   * result already decodes once at the end and cannot suffer this.
   */
  onOutput?: (chunk: RemoteCommandOutputChunk) => void;
}

export interface RemoteCommandResult {
  serverId: string;
  serverLabel: string;
  host: string;
  command: string;
  cwd?: string;
  exitCode: number | null;
  signal?: string;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
  truncated: boolean;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_OUTPUT_BYTES = 64_000;
const MAX_OUTPUT_BYTES = 256_000;
/**
 * Background connections have no UI watching them, so a hung handshake must fail faster
 * than ssh2's 20 s default, and a NAT-dropped socket should be noticed after two
 * unanswered keepalives instead of three.
 */
const BACKGROUND_READY_TIMEOUT_MS = 10_000;
const BACKGROUND_KEEPALIVE_COUNT_MAX = 2;

/**
 * Runs agent commands over SSH, reusing one background connection per server.
 *
 * Connections are not owned here any more: they live in {@link SshConnectionHub}, keyed by
 * `serverId + configuration fingerprint`, so an agent SFTP session and an agent command on
 * the same server share one TCP/KEX/auth handshake. The hub caps the open channels at
 * `MAX_CONCURRENT_CHANNELS` and queues the excess in FIFO order, because a server whose
 * `MaxSessions` is exhausted rejects that one `exec` — an error the caller cannot safely
 * retry for a non-idempotent command. A connection that has gone half-dead (NAT entry
 * expired, socket silently dropped) is retried once on a fresh connection, but only before
 * its `execStream` exists: after that point the command may already have run.
 *
 * Reusing the `Client` behind an open terminal session would save one more connection, but
 * it would put the agent's commands at the mercy of the user closing that panel, so the
 * interactive `SshSession` deliberately stays outside the hub.
 *
 * A hub may be injected (the plugin creates one shared with `SftpAgentService`). When it is
 * omitted this executor creates and owns its own; `dispose()` only closes a hub it owns.
 */
export class RemoteCommandExecutor {
  private readonly hub: SshConnectionHub;
  private readonly ownsHub: boolean;
  private disposed = false;

  constructor(
    private readonly configManager: ConfigManager,
    private readonly hostKeyVerifier: HostKeyVerifier,
    hub?: SshConnectionHub
  ) {
    this.hub = hub ?? new SshConnectionHub(configManager, hostKeyVerifier);
    this.ownsHub = hub === undefined;
  }

  async execute(server: ServerConfig, request: RemoteCommandRequest): Promise<RemoteCommandResult> {
    const command = request.command.trim();
    if (!command) {
      throw new Error('Remote command cannot be empty.');
    }

    // `0` is the one value the clamp must not silently turn back into the default: it is
    // how the background path says "no deadline", and a default applied here would kill a
    // legitimate long-running job at 30 seconds.
    const timeoutMs =
      request.timeoutMs === 0
        ? undefined
        : clampPositiveInteger(request.timeoutMs, DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS);
    const maxOutputBytes = clampPositiveInteger(request.maxOutputBytes, DEFAULT_MAX_OUTPUT_BYTES, MAX_OUTPUT_BYTES);
    const started = Date.now();
    const execCommand = wrapCommand(command, request.cwd);
    let stream: ClientChannel | undefined;
    let settled = false;
    let timedOut = false;

    return new Promise<RemoteCommandResult>((resolve, reject) => {
      const stdout = new OutputBuffer(maxOutputBytes);
      const stderr = new OutputBuffer(maxOutputBytes);
      // Only allocated when someone is listening: `StringDecoder` carries state, and a
      // decoder that is never read is just an object to keep alive.
      const decodeOut = request.onOutput ? new StringDecoder('utf8') : undefined;
      const decodeErr = request.onOutput ? new StringDecoder('utf8') : undefined;
      let lease: SshClientLease | undefined;
      let releaseChannel: (() => void) | undefined;
      let abortListener: (() => void) | undefined;
      let retriedReusedConnection = false;
      // Queueing for a channel must end the instant this command times out or is aborted;
      // aborting this private signal removes the FIFO entry without touching the pool.
      const channelQueue = new AbortController();
      // Armed before acquisition so the caller's timeout still covers a connection that
      // never comes up, not just a command that never returns.
      const timeout =
        timeoutMs === undefined
          ? undefined
          : setTimeout(() => {
              timedOut = true;
              channelQueue.abort();
              stream?.close();
              finish(null);
            }, timeoutMs);

      const detachClient = (): void => {
        if (!lease) {
          return;
        }
        lease.client.off('error', onConnectionLost);
        lease.client.off('close', onConnectionLost);
      };

      const releaseChannelSlot = (): void => {
        if (!releaseChannel) {
          return;
        }
        const release = releaseChannel;
        releaseChannel = undefined;
        release();
      };

      const releaseLease = (): void => {
        if (!lease) {
          return;
        }
        const held = lease;
        lease = undefined;
        held.release();
      };

      const onConnectionLost = (error?: unknown): void => {
        failBeforeStream(
          error instanceof Error ? error : new Error('SSH connection closed before the command finished.')
        );
      };

      const detach = (): void => {
        if (timeout !== undefined) {
          clearTimeout(timeout);
        }
        if (abortListener && request.signal) {
          request.signal.removeEventListener('abort', abortListener);
        }
        detachClient();
        releaseChannelSlot();
        releaseLease();
      };

      if (request.signal) {
        if (request.signal.aborted) {
          timedOut = false;
          rejectOnce(new Error('Remote command was aborted.'));
          return;
        }
        abortListener = () => {
          channelQueue.abort();
          stream?.close();
          rejectOnce(new Error('Remote command was aborted.'));
        };
        request.signal.addEventListener('abort', abortListener, { once: true });
      }

      function finish(exitCode: number | null, signal?: string): void {
        if (settled) {
          return;
        }
        /*
         * A timeout is a **failure**, not a result.
         *
         * This used to call `finish(null)`, i.e. resolve with `exitCode: null` — the same shape a
         * signal-killed process has. Callers branch on `exitCode`, so a command that overran its
         * deadline was audited as `success` by `AgentToolService` (`recordActionEnd(actionId,
         * 'success', …)`) and `HardwareMetricsCollector` read the empty stdout as "the probe
         * failed, keep the cached numbers", which makes a wedged host look idle. Rejecting puts it
         * on the same path as every other failure, where the audit and the tool error already
         * describe what happened.
         */
        if (timedOut) {
          settled = true;
          detach();
          reject(new RemoteCommandTimeoutError(timeoutMs ?? 0, stdout.text(), stderr.text()));
          return;
        }
        settled = true;
        detach();
        resolve({
          serverId: server.id,
          serverLabel: server.label,
          host: server.host,
          command,
          cwd: request.cwd,
          exitCode,
          signal,
          stdout: stdout.text(),
          // `timedOut` is handled above (it rejects), so this resolve is always a completed
          // command and `stderr` is what the command actually wrote.
          stderr: stderr.text(),
          durationMs: Date.now() - started,
          timedOut,
          truncated: stdout.truncated || stderr.truncated
        });
      }

      function rejectOnce(error: unknown): void {
        if (settled) {
          return;
        }
        settled = true;
        detach();
        reject(error);
      }

      /**
       * Only a lease that reused an existing connection is retried, and only while no
       * `execStream` exists: opening the stream is the line after which the remote command
       * may already have run, so retrying would execute a non-idempotent command twice.
       */
      const canRetryReusedConnection = (): boolean =>
        !settled &&
        !timedOut &&
        !request.signal?.aborted &&
        stream === undefined &&
        lease?.reused === true &&
        !retriedReusedConnection;

      const retryAfterPreStreamFailure = (): void => {
        retriedReusedConnection = true;
        detachClient();
        releaseChannelSlot();
        const failed = lease;
        lease = undefined;
        if (failed) {
          // Evict before acquiring so the retry cannot pick up the same half-dead client.
          failed.evict();
          failed.release();
        }
        attempt();
      };

      const failBeforeStream = (error: Error): void => {
        if (stream === undefined && !isChannelLimitError(error) && canRetryReusedConnection()) {
          retryAfterPreStreamFailure();
          return;
        }
        rejectOnce(error);
      };

      const attempt = (): void => {
        void this.acquire(server)
          .then(async (acquired) => {
            if (settled) {
              // Timed out while connecting; hand the connection straight back.
              acquired.release();
              return;
            }
            lease = acquired;
            acquired.client.once('error', onConnectionLost);
            acquired.client.once('close', onConnectionLost);

            let release: () => void;
            try {
              release = await acquired.acquireChannel(channelQueue.signal);
            } catch (error) {
              // A stale attempt (the connection died, a retry is already running) must not
              // reject the command from under the retry that replaced it.
              if (settled || lease !== acquired) {
                return;
              }
              failBeforeStream(toError(error));
              return;
            }
            if (settled || lease !== acquired) {
              release();
              return;
            }
            releaseChannel = release;

            try {
              acquired.client.exec(execCommand, (error, execStream) => {
                if (settled || lease !== acquired) {
                  try {
                    execStream?.close();
                  } catch {}
                  return;
                }
                if (error) {
                  failBeforeStream(toError(error));
                  return;
                }

                stream = execStream;
                execStream.on('data', (data: Buffer) => {
                  stdout.append(data);
                  const text = decodeOut?.write(data);
                  if (text) request.onOutput?.({ channel: 'stdout', text });
                });
                execStream.stderr.on('data', (data: Buffer) => {
                  stderr.append(data);
                  const text = decodeErr?.write(data);
                  if (text) request.onOutput?.({ channel: 'stderr', text });
                });
                execStream.once('close', (code: number | null, signalName?: string) => {
                  // Whatever the streaming decoder still holds is the tail of the last chunk —
                  // a partial character cannot be, since the stream is done, but a whole
                  // character can still be buffered from an incomplete sequence.
                  const restOut = decodeOut?.end();
                  if (restOut) request.onOutput?.({ channel: 'stdout', text: restOut });
                  const restErr = decodeErr?.end();
                  if (restErr) request.onOutput?.({ channel: 'stderr', text: restErr });
                  finish(code, signalName);
                });
              });
            } catch (error) {
              // ssh2 normally reports through the callback, but a disconnected client can throw
              // synchronously. Treat it as the same pre-stream failure so a reused socket still
              // gets its one safe retry.
              failBeforeStream(toError(error));
            }
          })
          .catch(rejectOnce);
      };

      attempt();
    });
  }

  /** Closes the owned hub (and every connection it holds). Must run on extension deactivate. */
  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    // An injected hub belongs to the composition, which disposes it once every consumer
    // (this executor and SftpAgentService) has stopped using it. Disposing it here would
    // cut the SFTP sessions off from under their owner.
    if (this.ownsHub) {
      this.hub.dispose();
    }
  }

  private async acquire(server: ServerConfig): Promise<SshClientLease> {
    if (this.disposed) {
      throw new Error('The remote command executor has been disposed.');
    }
    // Background handshakes converge on a 10 s deadline and two unanswered keepalives;
    // the hub applies those defaults but accepts them explicitly here so the policy stays
    // visible in the executor's own tests.
    return await this.hub.acquire(server, {
      readyTimeout: BACKGROUND_READY_TIMEOUT_MS,
      keepaliveCountMax: BACKGROUND_KEEPALIVE_COUNT_MAX
    });
  }
}

/**
 * A command that overran its deadline.
 *
 * A distinct class rather than a bare `Error`, because the two audiences need different things and
 * both need to keep them:
 *
 * - The **model** reads `error.message`, so it says what happened in one line.
 * - The **caller** (`AgentToolService`) audits the failure; the captured `stdout`/`stderr` are on
 *   the error so the diagnosis is not thrown away with the rejection — whatever the command
 *   printed before it overran is usually the reason it overran.
 *
 * Timeouts used to *resolve* with `exitCode: null` and a notice appended to stderr. That made an
 * overrun indistinguishable from a signal-killed process for every `exitCode`-branching caller,
 * and the tool wrapper recorded it as a success.
 */
export class RemoteCommandTimeoutError extends Error {
  readonly timeoutMs: number;
  readonly stdout: string;
  readonly stderr: string;

  constructor(timeoutMs: number, stdout: string, stderr: string) {
    super(`Command timed out after ${timeoutMs}ms.`);
    this.name = 'RemoteCommandTimeoutError';
    this.timeoutMs = timeoutMs;
    this.stdout = stdout;
    this.stderr = stderr;
  }
}

/** ssh2 callbacks type errors as `Error`, but a structurally-typed fake may pass anything. */
function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

/**
 * Channel-level rejections on a healthy shared SSH client (for instance OpenSSH `MaxSessions`
 * returning `Channel open failure`) must not evict the shared client and kill sibling
 * commands or SFTP transfers riding the same connection.
 */
function isChannelLimitError(error: Error): boolean {
  const reason = (error as { reason?: unknown }).reason;
  if (reason === 'ADMINISTRATIVELY_PROHIBITED' || reason === 'RESOURCE_SHORTAGE') {
    return true;
  }
  return /(?:channel open failure|administratively prohibited|resource shortage)/i.test(error.message);
}

function clampPositiveInteger(value: number | undefined, fallback: number, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    return fallback;
  }
  return Math.min(value, max);
}

class OutputBuffer {
  private readonly chunks: Buffer[] = [];
  private size = 0;
  truncated = false;

  constructor(private readonly maxBytes: number) {}

  append(data: Buffer): void {
    if (this.size >= this.maxBytes) {
      this.truncated = true;
      return;
    }

    const remaining = this.maxBytes - this.size;
    if (data.length > remaining) {
      this.chunks.push(data.subarray(0, remaining));
      this.size = this.maxBytes;
      this.truncated = true;
      return;
    }

    this.chunks.push(data);
    this.size += data.length;
  }

  text(): string {
    /*
     * The cut is a **byte** limit, so it lands wherever byte 64 000 happens to be — which, for a
     * Chinese log (`ps`, `df`, a build log from a CN locale), is inside a three-byte character.
     * `toString('utf8')` turns that half character into `U+FFFD`, and the model reads `汉汉�`.
     *
     * Measured on a live host: `print('汉'*30000)` is 90 000 bytes, the cap is 64 000, and
     * 64 000 / 3 = 21 333.3 — a cut inside a character every single time. The spill path has
     * `safeCut()` for exactly this; the truncation path is the other half of the same defect.
     *
     * Dropping at most three bytes is the whole cost, and it is cheaper than a replacement
     * character the caller cannot interpret.
     */
    const buffer = Buffer.concat(this.chunks);
    return buffer.subarray(0, utf8SafeEnd(buffer)).toString('utf8');
  }
}

/**
 * The largest prefix length of `buffer` that does not end inside a UTF-8 character.
 *
 * Walks back over continuation bytes (`10xxxxxx`) to the lead byte of the last character and
 * keeps it only when all of its bytes arrived. A buffer that ends on a character boundary is
 * returned unchanged, which is the common case: the cap usually lands between ASCII lines.
 */
function utf8SafeEnd(buffer: Buffer): number {
  const length = buffer.length;
  let index = length - 1;
  // A UTF-8 character is at most four bytes, so at most three continuation bytes precede a lead.
  for (let scanned = 0; scanned < 4 && index >= 0; scanned += 1) {
    const byte = buffer[index];
    if ((byte & 0xc0) !== 0x80) {
      const needed = byte < 0x80 ? 1 : byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1;
      // `available >= needed` means the last character is whole; otherwise it was cut.
      return length - index >= needed ? length : index;
    }
    index -= 1;
  }
  return length;
}
