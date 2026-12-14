import { appendFile, mkdir, rename, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { redactSensitiveText } from '../utils/redaction';

export const AGENT_AUDIT_CHANNEL_NAME = 'AT Terminal Agent Audit';
export const AGENT_AUDIT_FILE_NAME = 'agent-audit.jsonl';

/**
 * One agent tool invocation. `command` and `path` are alternatives depending on the tool, and
 * an SFTP upload row carries both: `path` is the remote destination and `command` is
 * `upload <local source> -> <remote path>`, because the destination alone cannot answer which
 * file on the operator's machine was sent there.
 */
export interface AgentAuditEntry {
  serverId?: string;
  terminalId?: string;
  /** Session that issued the call; absent for PTC sub-calls, which carry no agent. */
  sessionId?: string;
  tool: string;
  command?: string;
  path?: string;
  /** Why the call was allowed, refused, or how it ended (e.g. auto_approved, user_cancelled). */
  reasonCode: string;
  exitCode?: number | null;
  durationMs?: number;
  truncated?: boolean;
  /**
   * How the target host was decided, when the call named no server.
   *
   * `serverId` alone answers "which host"; this answers "on what grounds", and the two are
   * different questions the moment more than one server is connected. `implicit` in a row is
   * the flag that says "this row's host was inferred from the most recent terminal".
   */
  resolvedBy?: 'explicit' | 'single-connected' | 'implicit';
}

export interface AgentAuditChannel {
  appendLine(line: string): void;
  dispose?(): void;
}

export interface AgentAuditFileSystem {
  mkdir(path: string, options: { recursive: true }): Promise<unknown>;
  appendFile(path: string, data: string, encoding: 'utf8'): Promise<void>;
  /** Optional so test doubles written before rotation still satisfy the seam. */
  stat?(path: string): Promise<{ size: number }>;
  rename?(oldPath: string, newPath: string): Promise<void>;
}

export interface AgentAuditLogOptions {
  /** Directory the JSONL file lives in; production passes `globalStorageUri.fsPath`. */
  storageDir: string;
  channel: AgentAuditChannel;
  now?: () => number;
  fs?: AgentAuditFileSystem;
  /** Rotate to `<file>.1` before an append once the file reaches this size (default 5 MiB). */
  maxFileBytes?: number;
}

/** The slice of the audit log that tool services depend on. */
export type AgentAuditRecorder = Pick<AgentAuditLog, 'record'>;

/**
 * After-the-fact evidence for full-trust and background agent activity: every tool call
 * lands in an OutputChannel the user can watch and a JSONL file that survives the
 * session. Command text is redacted before it is written anywhere.
 */
const DEFAULT_MAX_FILE_BYTES = 5 * 1024 * 1024;

function isEnoent(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'ENOENT'
  );
}

export class AgentAuditLog {
  private readonly filePath: string;
  private readonly channel: AgentAuditChannel;
  private readonly now: () => number;
  private readonly fs: AgentAuditFileSystem;
  private readonly maxFileBytes: number;
  /** Serializes appends so concurrent tool calls cannot interleave half-lines. */
  private tail: Promise<void> = Promise.resolve();
  /**
   * Steady-state writes only pay for `appendFile`: the directory is created once per
   * process, and the file size is tracked in memory between rotations instead of being
   * re-stat'ed for every audit row.
   */
  private dirEnsured = false;
  /** Estimated byte size of the current audit file; `undefined` until the first stat. */
  private estimatedBytes: number | undefined;

  constructor(options: AgentAuditLogOptions) {
    this.filePath = join(options.storageDir, AGENT_AUDIT_FILE_NAME);
    this.channel = options.channel;
    this.now = options.now ?? Date.now;
    this.fs = options.fs ?? { mkdir, appendFile, stat, rename };
    this.maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  }

  /** Fire-and-forget: an audit failure must never fail the tool call it describes. */
  record(entry: AgentAuditEntry): void {
    const line = JSON.stringify({
      time: new Date(this.now()).toISOString(),
      ...entry,
      ...(entry.command === undefined ? {} : { command: redactSensitiveText(entry.command) })
    });
    this.channel.appendLine(line);
    this.tail = this.tail
      .then(() => this.writeLine(`${line}\n`))
      .catch(() => undefined);
  }

  private async writeLine(data: string): Promise<void> {
    if (!this.dirEnsured) {
      await this.fs.mkdir(dirname(this.filePath), { recursive: true });
      this.dirEnsured = true;
    }
    await this.rotateIfOversized();
    try {
      await this.fs.appendFile(this.filePath, data, 'utf8');
    } catch (error) {
      if (!isEnoent(error)) throw error;
      /**
       * The directory (or a parent) disappeared after the initial mkdir — a cleaned-up
       * temp profile, a deleted globalStorage folder. Rebuild it once and retry; a second
       * failure is a real disk problem and the outer `.catch` keeps it from failing the
       * tool call. The file is gone, so the size estimate restarts at zero too.
       */
      this.dirEnsured = false;
      this.estimatedBytes = 0;
      await this.fs.mkdir(dirname(this.filePath), { recursive: true });
      this.dirEnsured = true;
      await this.fs.appendFile(this.filePath, data, 'utf8');
    }
    this.estimatedBytes = (this.estimatedBytes ?? 0) + Buffer.byteLength(data, 'utf8');
  }

  /**
   * Move the current file aside before the next append once it has reached the bound.
   *
   * The check and the append run inside the same serialized tail, so two concurrent tool
   * calls cannot both decide to rotate (the second would rename the freshly written file).
   * A rotation failure is swallowed: an audit file that grows is a smaller problem than a
   * tool call that fails because the disk refused a rename.
   */
  private async rotateIfOversized(): Promise<void> {
    if (!Number.isFinite(this.maxFileBytes) || this.maxFileBytes <= 0) return;
    const measure = this.fs.stat;
    const move = this.fs.rename;
    if (measure === undefined || move === undefined) return;

    let info: { size: number } | undefined;
    if (this.estimatedBytes === undefined) {
      // First write: learn the on-disk size once (0 when the file does not exist yet).
      info = await measure.call(this.fs, this.filePath).catch(() => undefined);
      this.estimatedBytes = info?.size ?? 0;
    }
    if (this.estimatedBytes < this.maxFileBytes) return;

    // Confirm against the real file before renaming: the in-memory estimate can drift if
    // something truncated or removed the file between appends.
    if (info === undefined) {
      info = await measure.call(this.fs, this.filePath).catch(() => undefined);
    }
    if (info !== undefined && info.size < this.maxFileBytes) {
      this.estimatedBytes = info.size;
      return;
    }
    if (info === undefined) return;
    try {
      await move.call(this.fs, this.filePath, `${this.filePath}.1`);
      this.estimatedBytes = 0;
    } catch {
      // Leave the estimate at/above the limit so the next record retries the rotation
      // instead of letting a transient rename failure grow the file without bound.
    }
  }

  /** Resolves once every entry recorded so far has been written to disk. */
  async flush(): Promise<void> {
    await this.tail;
  }

  dispose(): void {
    this.channel.dispose?.();
  }
}
