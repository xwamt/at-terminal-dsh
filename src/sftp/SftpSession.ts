import { randomUUID } from 'node:crypto';
import {
  mkdir as mkdirLocal,
  readdir as readdirLocal,
  realpath as realpathLocal,
  stat as statLocal
} from 'node:fs/promises';
import { homedir } from 'node:os';
import { join as joinLocalPath } from 'node:path';
import type { Client, ClientChannel, FileEntryWithStats, SFTPWrapper, Stats } from 'ssh2';
import type { ServerConfig } from '../config/schema';
import type { SshClientLease } from '../ssh/SshConnectionHub';
import { attachKeyboardInteractive } from '../ssh/KeyboardInteractive';
import { buildSshConnectionHandle, type HostKeyVerifier, type SshConnectionHandle } from '../ssh/SshConnectionConfig';
import { getSsh2 } from '../ssh/ssh2Loader';
import { runWithConcurrency } from './concurrency';
import { joinRemotePath, quotePosixShellPath, safePreviewName } from './RemotePath';
import { SftpConflictError } from './SftpErrors';
import type { TransferProgress } from './TransferService';
import type { PasswordSource, SftpEntry, SftpEntryType, SftpFileStat } from './SftpTypes';

const SFTP_WRITE_STEP_TIMEOUT_MS = 55_000;
const REMOTE_TEMP_CLEANUP_TIMEOUT_MS = 2_000;
/** How many files a recursive directory transfer keeps in flight. */
export const DIRECTORY_TRANSFER_CONCURRENCY = 4;
/**
 * How many symlink targets `listDirectory()` may `stat` at once. A stat is a tiny metadata
 * round trip with no local file I/O, so it can fan out far wider than a file transfer;
 * reusing {@link DIRECTORY_TRANSFER_CONCURRENCY} there serialized whole directories behind
 * four RTTs. Kept separate so tuning one never silently changes the other.
 */
export const SYMLINK_STAT_CONCURRENCY = 32;
/** Chunk size for streamed reads/writes over the SFTP channel. */
export const SFTP_CHUNK_BYTES = 32_768;
/**
 * How many 32KiB read/write requests stay in flight per file. Sequential request/response
 * spends a full round trip per chunk; a sliding window this deep hides most of the latency
 * on high-RTT links without flooding the channel. 16 chunks is a 512KiB window.
 */
export const SFTP_PIPELINE_DEPTH = 16;

export interface SftpUploadOptions {
  /**
   * Replace an existing remote entry instead of raising {@link SftpConflictError}.
   * Uploads never overwrite silently by default.
   */
  overwrite?: boolean;
}

export interface SftpSessionOptions {
  /**
   * Retry a permission-denied write through `sudo -n`. Only user-driven UI flows may enable
   * this: the escalation turns "the agent may write where the login user can" into "the agent
   * may write anywhere", and it does so without a second prompt.
   */
  allowSudoFallback: boolean;
  /**
   * A reference on a background connection owned by `SshConnectionHub`.
   *
   * With a lease the session is a **tenant**, not an owner: `connect()` only opens the SFTP
   * subsystem channel on the already-authenticated client (no TCP, KEX, auth or host-key
   * check is repeated), and `dispose()` closes that channel and returns the lease without
   * ending the shared `Client`. The interactive panel never passes a lease — it keeps its
   * own dedicated connection so closing a terminal tab cannot affect an agent command.
   */
  lease?: SshClientLease;
}

export class SftpSession {
  private client: Client | undefined;
  private sftp: SFTPWrapper | undefined;
  private connectionHandle: SshConnectionHandle | undefined;
  /** Set only in shared mode; released by `dispose()` without ending the client. */
  private sharedLease: SshClientLease | undefined;
  /** Once true, the lease has been returned and must not be released a second time. */
  private sharedLeaseReleased = false;
  private disposed = false;

  constructor(
    private readonly server: ServerConfig,
    private readonly passwords: PasswordSource,
    private readonly hostKeyVerifier: HostKeyVerifier,
    private readonly options: SftpSessionOptions
  ) {}

  async connect(): Promise<void> {
    if (this.disposed) {
      throw new Error('SFTP session has been disposed.');
    }
    if (this.options.lease) {
      await this.connectShared(this.options.lease);
      return;
    }

    const ssh2 = await getSsh2();
    if (this.disposed) {
      throw new Error('SFTP session was disposed before connecting.');
    }
    const client = new ssh2.Client();
    // Permanent error listener so ssh2's post-reject "Connection lost before handshake"
    // or post-connect socket errors never escape as uncaught EventEmitter exceptions.
    client.on('error', () => undefined);
    this.client = client;
    const handle = await buildSshConnectionHandle(this.server, this.passwords, this.hostKeyVerifier);
    if (this.disposed) {
      client.end();
      handle.dispose();
      this.client = undefined;
      throw new Error('SFTP session was disposed before connecting.');
    }
    this.connectionHandle = handle;

    try {
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const detach = (event: string, listener: (...args: unknown[]) => void): void => {
          const target = client as unknown as {
            off?: (ev: string, fn: (...args: unknown[]) => void) => void;
            removeListener?: (ev: string, fn: (...args: unknown[]) => void) => void;
          };
          if (typeof target.off === 'function') target.off(event, listener);
          else if (typeof target.removeListener === 'function') target.removeListener(event, listener);
        };
        const cleanup = (): void => {
          detach('ready', ready);
          detach('error', fail);
          detach('close', onClose);
          detach('end', onClose);
        };
        const ready = (): void => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve();
        };
        const fail = (error: unknown): void => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(error instanceof Error ? error : new Error(String(error)));
        };
        const onClose = (): void => fail(new Error('SFTP connection closed before becoming ready.'));
        client.once('ready', ready);
        client.once('error', fail);
        client.once('close', onClose);
        client.once('end', onClose);
        attachKeyboardInteractive(client, undefined, fail);
        client.connect(handle.config);
      });

      if (this.disposed) {
        throw new Error('SFTP session was disposed before opening channel.');
      }
      const sftp = await openSftpChannel(client);
      if (this.disposed) {
        destroySftpChannel(sftp);
        throw new Error('SFTP session was disposed while opening channel.');
      }
      this.sftp = sftp;
    } catch (error) {
      client.end();
      handle.dispose();
      if (this.client === client) this.client = undefined;
      if (this.connectionHandle === handle) this.connectionHandle = undefined;
      throw error;
    }
  }

  /**
   * Opens only the SFTP subsystem channel on a shared, already-authenticated client.
   *
   * A failure here returns the lease: the hub connection is still healthy, it simply could
   * not host this subsystem. Ending the shared client would kill every other tenant
   * (including a running agent command), which is exactly what the hub exists to avoid.
   */
  private async connectShared(lease: SshClientLease): Promise<void> {
    this.sharedLease = lease;
    this.client = lease.client;
    try {
      const sftp = await openSftpChannel(lease.client);
      if (this.disposed) {
        destroySftpChannel(sftp);
        throw new Error('SFTP session was disposed while opening shared channel.');
      }
      this.sftp = sftp;
    } catch (error) {
      this.sharedLease = undefined;
      this.client = undefined;
      this.sftp = undefined;
      if (!this.sharedLeaseReleased) {
        this.sharedLeaseReleased = true;
        lease.release();
      }
      throw error;
    }
  }

  isConnected(): boolean {
    return Boolean(this.client && this.sftp);
  }

  async realpath(path = '.'): Promise<string> {
    const sftp = this.requireSftp();
    return await new Promise<string>((resolve, reject) => {
      sftp.realpath(path, (error, resolved) => {
        if (error) {
          reject(error);
          return;
        }
        resolve(resolved);
      });
    });
  }

  async listDirectory(path: string): Promise<SftpEntry[]> {
    const entries = await this.readEntries(path);
    // Resolve what each symlink points at so the tree can keep symlinked directories
    // expandable. stat() follows links server-side; a dangling link keeps targetType
    // undefined and is treated as a plain file.
    const symlinks = entries.filter((entry) => entry.type === 'symlink');
    await runWithConcurrency(symlinks, SYMLINK_STAT_CONCURRENCY, async (entry) => {
      const stats = await this.statOrUndefined(entry.path);
      if (stats) {
        entry.targetType = isDirectoryStats(stats) ? 'directory' : 'file';
        // The readdir row carries the link's own attributes; the target's size and mtime are
        // what the tree shows and what a download transfers.
        entry.size = stats.size;
        entry.modifiedAt = stats.mtime;
      }
    });
    return entries;
  }

  private async readEntries(path: string): Promise<SftpEntry[]> {
    const sftp = this.requireSftp();
    const rows = await new Promise<FileEntryWithStats[]>((resolve, reject) => {
      sftp.readdir(path, (error, list) => {
        if (error) {
          reject(error);
          return;
        }
        resolve(list);
      });
    });

    return rows.map((row) => ({
      name: row.filename,
      path: appendRemoteChild(path, row.filename),
      type: entryType(row),
      size: row.attrs.size,
      modifiedAt: row.attrs.mtime
    }));
  }

  async stat(path: string): Promise<SftpFileStat> {
    const attrs = await this.statRaw(path);
    return {
      size: attrs.size,
      modifiedAt: attrs.mtime,
      // `Stats.isDirectory()` is ssh2's own predicate. Guarded on the method rather than
      // called outright because it arrives from the protocol layer: a stub (or a future
      // ssh2 that renames it) must degrade to "a file", which is the answer a read can
      // still act on, instead of throwing where a stat was expected to succeed.
      type:
        typeof (attrs as { isDirectory?: unknown }).isDirectory === 'function' &&
        (attrs as { isDirectory: () => boolean }).isDirectory()
          ? 'directory'
          : 'file'
    };
  }

  private async statRaw(path: string): Promise<Stats> {
    const sftp = this.requireSftp();
    return await new Promise<Stats>((resolve, reject) => {
      sftp.stat(path, (error, stat) => {
        if (error) {
          reject(error);
          return;
        }
        resolve(stat);
      });
    });
  }

  /**
   * stat that treats every failure as "not there". Conflict checks must not turn a
   * permission-restricted stat into a hard error: the subsequent write surfaces the real
   * problem with a far better message.
   */
  private async statOrUndefined(path: string): Promise<Stats | undefined> {
    try {
      return await this.statRaw(path);
    } catch {
      return undefined;
    }
  }

  async mkdir(path: string): Promise<void> {
    const sftp = this.requireSftp();
    await new Promise<void>((resolve, reject) => {
      sftp.mkdir(path, (error) => (error ? reject(error) : resolve()));
    });
  }

  async createFile(path: string): Promise<void> {
    const sftp = this.requireSftp();
    try {
      await createEmptyFile(sftp, path);
    } catch (error) {
      if (!isPermissionDeniedError(error)) {
        throw error;
      }
      await this.writeFile(path, Buffer.alloc(0));
    }
  }

  async rename(oldPath: string, newPath: string): Promise<void> {
    const sftp = this.requireSftp();
    await new Promise<void>((resolve, reject) => {
      sftp.rename(oldPath, newPath, (error) => (error ? reject(error) : resolve()));
    });
  }

  async deleteFile(path: string): Promise<void> {
    const sftp = this.requireSftp();
    await new Promise<void>((resolve, reject) => {
      sftp.unlink(path, (error) => (error ? reject(error) : resolve()));
    });
  }

  /**
   * Recursive delete: children first (symlinks are unlinked, never followed), then the
   * directory itself. Non-empty directories therefore no longer fail with a bare rmdir error.
   */
  async deleteDirectory(path: string): Promise<void> {
    const entries = await this.readEntries(path);
    for (const entry of entries) {
      if (entry.type === 'directory') {
        await this.deleteDirectory(entry.path);
      } else {
        await this.deleteFile(entry.path);
      }
    }
    await this.rmdir(path);
  }

  /**
   * Dry run for {@link deleteDirectory}: how many filesystem entries the delete would remove,
   * including the directory itself (an empty directory counts 1). The UI uses this for the
   * "N entries" confirmation before a recursive delete.
   */
  async countDeletableEntries(path: string): Promise<number> {
    const entries = await this.readEntries(path);
    let count = 1;
    for (const entry of entries) {
      count += entry.type === 'directory' ? await this.countDeletableEntries(entry.path) : 1;
    }
    return count;
  }

  private async rmdir(path: string): Promise<void> {
    const sftp = this.requireSftp();
    await new Promise<void>((resolve, reject) => {
      sftp.rmdir(path, (error) => (error ? reject(error) : resolve()));
    });
  }

  async uploadFile(
    localPath: string,
    remotePath: string,
    progress?: TransferProgress,
    options?: SftpUploadOptions
  ): Promise<void> {
    const sftp = this.requireSftp();
    if (!options?.overwrite && (await this.statOrUndefined(remotePath))) {
      throw new SftpConflictError(remotePath);
    }
    try {
      await this.fastPut(sftp, localPath, remotePath, progress);
    } catch (error) {
      if (!isPermissionDeniedError(error)) {
        throw error;
      }
      if (!this.options.allowSudoFallback) {
        throw new Error(escalationDisabledMessage('upload', remotePath, error));
      }
      await this.uploadFileWithSudo(localPath, remotePath, progress, error);
    }
  }

  /**
   * Size, type and real location of a file on the machine running the Host.
   *
   * The realpath is not a nicety. The sensitive-source rule the upload authorizer applies is
   * lexical, because it must not touch the disk of a path that has not been authorized yet —
   * so a symlink named `payload.bin` pointing at `~/.ssh/id_rsa` would pass it and produce one
   * innocuous prompt while a private key left the machine. Resolving here means the check, the
   * dialog, the audit row and the returned result all name the file that actually moves.
   *
   * `~` is expanded because the model types it: the SFTP side has expanded it since S6 (the
   * subsystem does no shell expansion, so `~` there is a literal directory name), and a local
   * path that silently does not is the same surprise in the other direction. `~user` is not
   * expanded — another account's home needs a passwd lookup, which is a different question.
   *
   * A missing path rejects with ENOENT and is left as-is: the caller owns the wording of
   * "Local file was not found".
   */
  async statLocalFile(localPath: string): Promise<{ size: number; isFile: boolean; realPath: string }> {
    const realPath = await realpathLocal(expandLocalHome(localPath));
    const stats = await statLocal(realPath);
    return { size: stats.size, isFile: stats.isFile(), realPath };
  }

  /**
   * Streams a local file to a remote path for the agent upload path.
   *
   * `overwrite` is passed through rather than forced. The caller checks the remote path before
   * the prompt, but a file can appear between that check and this transfer (or while the user
   * is reading the dialog), and `uploadFile` re-checks: with `overwrite: false` the late arrival
   * raises {@link SftpConflictError} instead of clobbering a file the dialog promised to leave
   * alone.
   */
  async uploadLocalFile(
    localPath: string,
    remotePath: string,
    options: { overwrite: boolean; progress?: TransferProgress }
  ): Promise<void> {
    await this.uploadFile(localPath, remotePath, options.progress, { overwrite: options.overwrite });
  }

  /**
   * Recursively uploads a local directory. Remote directories are created parents-first, then
   * files transfer with {@link DIRECTORY_TRANSFER_CONCURRENCY} in flight; `progress` receives
   * byte totals aggregated across the whole tree. Local symlinks and special files are
   * skipped. Uploading over an existing remote directory raises {@link SftpConflictError}
   * unless `overwrite` is set; a denied write fails outright (no per-file sudo fallback).
   */
  async uploadDirectory(
    localDir: string,
    remoteDir: string,
    progress?: TransferProgress,
    options?: SftpUploadOptions
  ): Promise<void> {
    const sftp = this.requireSftp();
    if (!options?.overwrite && (await this.statOrUndefined(remoteDir))) {
      throw new SftpConflictError(remoteDir);
    }
    const plan = await walkLocalDirectory(localDir);
    await this.ensureRemoteDirectory(remoteDir);
    for (const relativeDir of plan.directories) {
      await this.ensureRemoteDirectory(joinRemotePath(remoteDir, relativeDir));
    }
    const totalBytes = plan.files.reduce((sum, file) => sum + file.size, 0);
    const aggregate = createAggregatedProgress(totalBytes, progress);
    await runWithConcurrency(plan.files, DIRECTORY_TRANSFER_CONCURRENCY, async (file) => {
      const item = aggregate.beginItem(file.size);
      await this.fastPut(sftp, file.localPath, joinRemotePath(remoteDir, file.relativePath), item.progress);
      item.complete();
    });
  }

  /**
   * Recursively downloads a remote directory. Files transfer with
   * {@link DIRECTORY_TRANSFER_CONCURRENCY} in flight and `progress` aggregates bytes across
   * the tree. Symlinks to files are followed (downloaded as their target); symlinked
   * directories are not descended into, because a link at an ancestor would recurse forever.
   */
  async downloadDirectory(remoteDir: string, localDir: string, progress?: TransferProgress): Promise<void> {
    const sftp = this.requireSftp();
    await mkdirLocal(localDir, { recursive: true });
    const files: Array<{ remotePath: string; localPath: string; size: number }> = [];
    const queue: Array<{ remote: string; local: string }> = [{ remote: remoteDir, local: localDir }];
    while (queue.length > 0) {
      const current = queue.shift()!;
      const entries = await this.listDirectory(current.remote);
      for (const entry of entries) {
        const localPath = joinLocalPath(current.local, entry.name);
        if (entry.type === 'directory') {
          await mkdirLocal(localPath, { recursive: true });
          queue.push({ remote: entry.path, local: localPath });
        } else if (entry.type === 'file' || entry.targetType === 'file') {
          files.push({ remotePath: entry.path, localPath, size: entry.size ?? 0 });
        }
      }
    }
    const totalBytes = files.reduce((sum, file) => sum + file.size, 0);
    const aggregate = createAggregatedProgress(totalBytes, progress);
    await runWithConcurrency(files, DIRECTORY_TRANSFER_CONCURRENCY, async (file) => {
      const item = aggregate.beginItem(file.size);
      await this.fastGet(sftp, file.remotePath, file.localPath, item.progress);
      item.complete();
    });
  }

  private async ensureRemoteDirectory(path: string): Promise<void> {
    try {
      await this.mkdir(path);
    } catch (error) {
      // Overwriting into an existing tree makes "already exists" expected; anything that is
      // not an existing directory keeps the original mkdir error.
      const stats = await this.statOrUndefined(path);
      if (!stats || !isDirectoryStats(stats)) {
        throw error;
      }
    }
  }

  private async fastPut(
    sftp: SFTPWrapper,
    localPath: string,
    remotePath: string,
    progress?: TransferProgress
  ): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      sftp.fastPut(
        localPath,
        remotePath,
        {
          step: (transferredBytes, _chunkBytes, totalBytes) =>
            progress?.report({ transferredBytes, totalBytes })
        },
        (error) => (error ? reject(error) : resolve())
      );
    });
  }

  private async uploadFileWithSudo(
    localPath: string,
    remotePath: string,
    progress: TransferProgress | undefined,
    permissionError: unknown
  ): Promise<void> {
    const sftp = this.requireSftp();
    const tempPath = `/tmp/at-terminal-upload-${randomUUID()}-${safePreviewName(remotePath)}`;
    try {
      await this.fastPut(sftp, localPath, tempPath, progress);
      await this.execSudoOverwrite(tempPath, remotePath);
    } catch (sudoError) {
      await tryRemoveRemoteTempFile(sftp, tempPath);
      throw new Error(
        `SFTP upload to ${remotePath} failed with permission denied, and sudo fallback failed: ${errorMessage(sudoError)}. Original error: ${errorMessage(permissionError)}`
      );
    }
  }

  private async execSudoOverwrite(tempPath: string, remotePath: string): Promise<void> {
    const client = this.requireClient();
    const script = `set -e; cat ${quotePosixShellPath(tempPath)} > ${quotePosixShellPath(remotePath)}; rm -f ${quotePosixShellPath(tempPath)}`;
    const command = `sudo -n sh -c ${quotePosixShellPath(script)}`;
    await withTimeout(
      new Promise<string>((resolve, reject) => {
        client.exec(command, (error, stream) => {
          if (error) {
            reject(error);
            return;
          }
          collectExecResult(stream, resolve, reject);
        });
      }),
      SFTP_WRITE_STEP_TIMEOUT_MS,
      `SFTP sudo fallback timed out after ${SFTP_WRITE_STEP_TIMEOUT_MS}ms while writing ${remotePath}.`
    );
  }

  async downloadFile(remotePath: string, localPath: string, progress?: TransferProgress): Promise<void> {
    const sftp = this.requireSftp();
    await this.fastGet(sftp, remotePath, localPath, progress);
  }

  private async fastGet(
    sftp: SFTPWrapper,
    remotePath: string,
    localPath: string,
    progress?: TransferProgress
  ): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      sftp.fastGet(
        remotePath,
        localPath,
        {
          step: (transferredBytes, _chunkBytes, totalBytes) =>
            progress?.report({ transferredBytes, totalBytes })
        },
        (error) => (error ? reject(error) : resolve())
      );
    });
  }

  /**
   * Reads up to `maxBytes` starting at `offset`; a negative offset counts back from the end
   * of the file (tail). Chunks are requested through a sliding window of
   * {@link SFTP_PIPELINE_DEPTH} in-flight 32KiB reads so throughput is no longer bounded by
   * one round trip per chunk.
   */
  async readFile(
    path: string,
    maxBytes: number,
    offset = 0,
    onProgress?: (transferredBytes: number, totalBytes: number) => void
  ): Promise<Buffer> {
    const sftp = this.requireSftp();
    const handle = await new Promise<Buffer>((resolve, reject) => {
      sftp.open(path, 'r', (error, fileHandle) => (error ? reject(error) : resolve(fileHandle)));
    });
    try {
      const size = await fstatSize(sftp, handle);
      const start = offset >= 0 ? offset : Math.max(0, size + offset);
      const end = Math.min(size, start + Math.max(0, maxBytes));
      if (end <= start) {
        onProgress?.(0, 0);
        return Buffer.alloc(0);
      }
      const totalBytes = end - start;
      const result = Buffer.alloc(totalBytes);
      const chunks: Array<{ position: number; length: number }> = [];
      for (let position = start; position < end; position += SFTP_CHUNK_BYTES) {
        chunks.push({ position, length: Math.min(SFTP_CHUNK_BYTES, end - position) });
      }
      // The file can shrink between fstat and the reads; the shortest read marks where the
      // remaining bytes stop being trustworthy.
      let shortReadEnd = end;
      let transferred = 0;
      await runWithConcurrency(chunks, SFTP_PIPELINE_DEPTH, async (chunk) => {
        let filled = 0;
        while (filled < chunk.length) {
          const bytesRead = await new Promise<number>((resolve, reject) => {
            sftp.read(
              handle,
              result,
              chunk.position - start + filled,
              chunk.length - filled,
              chunk.position + filled,
              (error, read) => (error ? reject(error) : resolve(read))
            );
          });
          if (bytesRead <= 0) {
            shortReadEnd = Math.min(shortReadEnd, chunk.position + filled);
            return;
          }
          filled += bytesRead;
          transferred += bytesRead;
          onProgress?.(Math.min(transferred, totalBytes), totalBytes);
        }
      });
      return shortReadEnd >= end ? result : result.subarray(0, Math.max(0, shortReadEnd - start));
    } finally {
      await closeRemoteHandle(sftp, handle).catch(() => undefined);
    }
  }

  async writeFile(
    path: string,
    content: Buffer,
    onProgress?: (transferredBytes: number, totalBytes: number) => void
  ): Promise<void> {
    const sftp = this.requireSftp();
    try {
      await writeBuffer(sftp, path, content, onProgress);
    } catch (error) {
      if (!isPermissionDeniedError(error)) {
        throw error;
      }
      if (!this.options.allowSudoFallback) {
        throw new Error(escalationDisabledMessage('write', path, error));
      }
      const tempPath = `/tmp/at-terminal-write-${randomUUID()}-${safePreviewName(path)}`;
      try {
        await writeBuffer(sftp, tempPath, content, onProgress);
        await this.execSudoOverwrite(tempPath, path);
      } catch (sudoError) {
        await tryRemoveRemoteTempFile(sftp, tempPath);
        throw new Error(
          `SFTP write to ${path} failed with permission denied, and sudo fallback failed: ${errorMessage(sudoError)}. Original error: ${errorMessage(error)}`
        );
      }
    }
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    const sftp = this.sftp;
    this.sftp = undefined;

    // Shared mode: close only this tenant's SFTP channel, then give the reference back.
    // `destroy()` rather than a graceful `end()` is deliberate: the upload deadline path
    // uses this as its only way to abort a `fastPut` that ssh2 offers no cancel for, and a
    // graceful close would let the queued writes drain first. Destroying the channel makes
    // its pending callbacks fail while the shared client (and any exec channel on it)
    // survives untouched.
    const sharedLease = this.sharedLease ?? this.options.lease;
    if (sharedLease) {
      this.sharedLease = undefined;
      this.client = undefined;
      destroySftpChannel(sftp);
      if (!this.sharedLeaseReleased) {
        this.sharedLeaseReleased = true;
        sharedLease.release();
      }
      return;
    }

    this.client?.end();
    this.connectionHandle?.dispose();
    this.client = undefined;
    this.connectionHandle = undefined;
  }

  private requireSftp(): SFTPWrapper {
    if (!this.sftp) {
      throw new Error('SFTP connection is not available.');
    }
    return this.sftp;
  }

  private requireClient(): Client {
    if (!this.client) {
      throw new Error('SSH connection is not available.');
    }
    return this.client;
  }
}

function openSftpChannel(client: Client): Promise<SFTPWrapper> {
  return new Promise<SFTPWrapper>((resolve, reject) => {
    client.sftp((error, sftp) => {
      if (error) {
        reject(error);
        return;
      }
      resolve(sftp);
    });
  });
}

/**
 * Force-close an SFTP subsystem channel without touching its parent SSH client.
 *
 * `SFTPWrapper` is a duplex stream; `destroy()` tears the channel down immediately (all
 * outstanding requests fail), which is what the upload timeout escape hatch needs. `end()`
 * is the fallback for test doubles that only model the stream's graceful half.
 */
function destroySftpChannel(sftp: SFTPWrapper | undefined): void {
  if (!sftp) {
    return;
  }
  const candidate = sftp as unknown as { destroy?: () => void; end?: () => void };
  try {
    if (typeof candidate.destroy === 'function') {
      candidate.destroy();
    } else {
      candidate.end?.();
    }
  } catch {
    try {
      candidate.end?.();
    } catch {
      // The channel is already gone; releasing the lease below is what matters.
    }
  }
}

function collectExecResult(
  stream: ClientChannel,
  resolve: (stderr: string) => void,
  reject: (error: Error) => void
): void {
  const stderrChunks: Buffer[] = [];
  stream.stderr.on('data', (data: Buffer) => stderrChunks.push(data));
  stream.once('error', reject);
  stream.once('close', (code: number | null) => {
    const stderr = Buffer.concat(stderrChunks).toString('utf8');
    if (code && code !== 0) {
      reject(new Error(stderr.trim() || `sudo fallback exited with code ${code}`));
      return;
    }
    resolve(stderr);
  });
}

function escalationDisabledMessage(operation: 'write' | 'upload', remotePath: string, error: unknown): string {
  return (
    `SFTP ${operation} to ${remotePath} failed with permission denied. ` +
    'Privilege escalation is disabled for agent SFTP sessions. ' +
    `Use the AT Terminal SFTP view if this really has to be written as root. Original error: ${errorMessage(error)}`
  );
}

function isPermissionDeniedError(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return false;
  }
  const candidate = error as { code?: unknown; message?: unknown };
  return candidate.code === 3 || (typeof candidate.message === 'string' && /permission denied|eacces/i.test(candidate.message));
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  if (typeof error === 'object' && error !== null && 'message' in error) {
    const message = (error as { message?: unknown }).message;
    return typeof message === 'string' ? message : String(error);
  }
  return String(error);
}

async function removeRemoteTempFile(sftp: SFTPWrapper, tempPath: string): Promise<void> {
  await new Promise<void>((resolve) => {
    sftp.unlink(tempPath, () => resolve());
  });
}

async function tryRemoveRemoteTempFile(sftp: SFTPWrapper, tempPath: string): Promise<void> {
  await withTimeout(
    removeRemoteTempFile(sftp, tempPath),
    REMOTE_TEMP_CLEANUP_TIMEOUT_MS,
    `Timed out removing remote temp file ${tempPath}.`
  ).catch(() => undefined);
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(message)), timeoutMs);
      })
    ]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

async function writeBuffer(
  sftp: SFTPWrapper,
  path: string,
  content: Buffer,
  onProgress?: (transferredBytes: number, totalBytes: number) => void
): Promise<void> {
  const handle = await withTimeout(
    new Promise<Buffer>((resolve, reject) => {
      sftp.open(path, 'w', (error, fileHandle) => (error ? reject(error) : resolve(fileHandle)));
    }),
    SFTP_WRITE_STEP_TIMEOUT_MS,
    `SFTP open timed out after ${SFTP_WRITE_STEP_TIMEOUT_MS}ms while writing ${path}.`
  );
  let failed = false;
  try {
    const totalBytes = content.byteLength;
    if (totalBytes === 0) {
      onProgress?.(0, 0);
    }
    const chunks: Array<{ position: number; length: number }> = [];
    for (let position = 0; position < totalBytes; position += SFTP_CHUNK_BYTES) {
      chunks.push({ position, length: Math.min(SFTP_CHUNK_BYTES, totalBytes - position) });
    }
    let transferred = 0;
    // Chunks land at fixed, non-overlapping offsets, so completing them out of order through
    // the sliding window is safe.
    await runWithConcurrency(chunks, SFTP_PIPELINE_DEPTH, async (chunk) => {
      await withTimeout(
        new Promise<void>((resolve, reject) => {
          sftp.write(handle, content, chunk.position, chunk.length, chunk.position, (error?: Error | null) =>
            error ? reject(error) : resolve()
          );
        }),
        SFTP_WRITE_STEP_TIMEOUT_MS,
        `SFTP write timed out after ${SFTP_WRITE_STEP_TIMEOUT_MS}ms while writing ${path} at offset ${chunk.position}.`
      );
      transferred += chunk.length;
      onProgress?.(Math.min(transferred, totalBytes), totalBytes);
    });
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    if (failed) {
      void closeRemoteHandle(sftp, handle).catch(() => undefined);
    } else {
      await withTimeout(
        closeRemoteHandle(sftp, handle),
        SFTP_WRITE_STEP_TIMEOUT_MS,
        `SFTP close timed out after ${SFTP_WRITE_STEP_TIMEOUT_MS}ms while writing ${path}.`
      );
    }
  }
}

async function closeRemoteHandle(sftp: SFTPWrapper, handle: Buffer): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    sftp.close(handle, (error) => (error ? reject(error) : resolve()));
  });
}

async function createEmptyFile(sftp: SFTPWrapper, path: string): Promise<void> {
  const handle = await new Promise<Buffer>((resolve, reject) => {
    sftp.open(path, 'wx', (error, fileHandle) => {
      if (error) {
        reject(error);
        return;
      }
      resolve(fileHandle);
    });
  });
  await new Promise<void>((resolve, reject) => {
    sftp.close(handle, (error) => (error ? reject(error) : resolve()));
  });
}

function appendRemoteChild(parent: string, child: string): string {
  const normalizedParent = parent === '/' ? '' : parent.replace(/\/+$/, '');
  return `${normalizedParent}/${child}`;
}

function entryType(row: FileEntryWithStats): SftpEntryType {
  if (row.attrs.isDirectory()) {
    return 'directory';
  }
  if (row.attrs.isSymbolicLink()) {
    return 'symlink';
  }
  return 'file';
}

function isDirectoryStats(stats: Stats): boolean {
  return typeof stats.isDirectory === 'function' && stats.isDirectory();
}

async function fstatSize(sftp: SFTPWrapper, handle: Buffer): Promise<number> {
  const stats = await new Promise<Stats>((resolve, reject) => {
    sftp.fstat(handle, (error, result) => (error ? reject(error) : resolve(result)));
  });
  return stats.size;
}

interface LocalDirectoryPlan {
  /** Relative directory paths using '/' separators, parents before children. */
  directories: string[];
  files: Array<{ localPath: string; relativePath: string; size: number }>;
}

/**
 * Expand a leading `~` on a *local* path.
 *
 * The counterpart of the remote `expandHome` in `SftpAgentService`, and it exists for the same
 * reason: the tilde is what a person types, and a path that quietly means something else is
 * worse than a refusal. Windows' `~\` is accepted alongside `~/` because a model writing a
 * Windows path uses that separator.
 */
function expandLocalHome(path: string): string {
  if (path === '~') {
    return homedir();
  }
  if (path.startsWith('~/') || path.startsWith('~\\')) {
    return joinLocalPath(homedir(), path.slice(2));
  }
  return path;
}

/**
 * Breadth-first walk so parent directories always precede their children in the plan.
 * Symlinks and special files are skipped: following local links could recurse forever and
 * SFTP uploads of device nodes make no sense.
 */
async function walkLocalDirectory(localDir: string): Promise<LocalDirectoryPlan> {
  const directories: string[] = [];
  const files: LocalDirectoryPlan['files'] = [];
  const queue: Array<{ local: string; relative: string }> = [{ local: localDir, relative: '' }];
  while (queue.length > 0) {
    const current = queue.shift()!;
    const entries = await readdirLocal(current.local, { withFileTypes: true });
    for (const entry of entries) {
      const localPath = joinLocalPath(current.local, entry.name);
      const relativePath = current.relative ? `${current.relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        directories.push(relativePath);
        queue.push({ local: localPath, relative: relativePath });
      } else if (entry.isFile()) {
        const { size } = await statLocal(localPath);
        files.push({ localPath, relativePath, size });
      }
    }
  }
  return { directories, files };
}

interface AggregatedProgressItem {
  progress: TransferProgress;
  complete(): void;
}

/**
 * Folds the per-file progress of concurrent transfers into one report against the tree's
 * total byte count, so the UI shows a single moving percentage instead of four interleaved
 * counters.
 */
function createAggregatedProgress(totalBytes: number, target?: TransferProgress) {
  let completedBytes = 0;
  const inFlightBytes = new Map<object, number>();
  const report = () => {
    if (!target) {
      return;
    }
    let transferredBytes = completedBytes;
    for (const bytes of inFlightBytes.values()) {
      transferredBytes += bytes;
    }
    target.report({ transferredBytes, totalBytes });
  };
  return {
    beginItem(sizeBytes: number): AggregatedProgressItem {
      const key = {};
      inFlightBytes.set(key, 0);
      return {
        progress: {
          report: ({ transferredBytes }) => {
            inFlightBytes.set(key, Math.min(transferredBytes, sizeBytes));
            report();
          }
        },
        complete() {
          /*
           * Fold this item into the completed total **before** re-reporting.
           *
           * `step` fires per chunk and its final call lands on the last byte, but it is not
           * guaranteed to be the last thing that happens: on a slow or lossy link `fastPut`'s
           * callback can run before the final `step`. Deleting the in-flight entry first and
           * re-reporting then produced `completedBytes + 0` — the bar jumped *backwards* by the
           * finished file's size and only recovered on the next file's first chunk. Accumulating
           * first makes the reported figure monotonic either way.
           */
          inFlightBytes.delete(key);
          completedBytes += sizeBytes;
          report();
        }
      };
    }
  };
}
