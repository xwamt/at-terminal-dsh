import { describe, expect, it, vi } from 'vitest';
import { AGENT_AUDIT_FILE_NAME, AgentAuditLog } from '../../src/agent/AgentAuditLog';

function fakeFs() {
  const appended: Array<{ path: string; data: string }> = [];
  const mkdirs: string[] = [];
  const renamed: Array<{ from: string; to: string }> = [];
  const renamesAtAppendCount: number[] = [];
  let size = 0;
  return {
    appended,
    mkdirs,
    renamed,
    renamesAtAppendCount,
    setSize(next: number) {
      size = next;
    },
    fs: {
      mkdir: vi.fn(async (path: string) => {
        mkdirs.push(path);
        return undefined;
      }),
      appendFile: vi.fn(async (path: string, data: string) => {
        appended.push({ path, data });
        size += Buffer.byteLength(data, 'utf8');
      }),
      stat: vi.fn(async () => ({ size })),
      rename: vi.fn(async (from: string, to: string) => {
        renamed.push({ from, to });
        renamesAtAppendCount.push(appended.length);
        size = 0;
      })
    }
  };
}

function fakeChannel() {
  const lines: string[] = [];
  const dispose = vi.fn();
  return { lines, dispose, channel: { appendLine: (line: string) => lines.push(line), dispose } };
}

describe('AgentAuditLog', () => {
  it('writes one JSONL line per tool call to the channel and the storage file', async () => {
    const { appended, mkdirs, fs } = fakeFs();
    const { lines, channel } = fakeChannel();
    const log = new AgentAuditLog({
      storageDir: '/globalStorage',
      channel,
      now: () => Date.UTC(2026, 7, 27, 12, 0, 0),
      fs
    });

    log.record({
      serverId: 'server-1',
      terminalId: 'terminal-1',
      tool: 'run_remote_command',
      command: 'systemctl status nginx',
      reasonCode: 'auto_approved',
      exitCode: 0,
      durationMs: 42,
      truncated: false
    });
    await log.flush();

    expect(lines).toHaveLength(1);
    expect(appended).toHaveLength(1);
    expect(appended[0].path.replaceAll('\\', '/')).toBe(`/globalStorage/${AGENT_AUDIT_FILE_NAME}`);
    expect(mkdirs[0].replaceAll('\\', '/')).toBe('/globalStorage');
    expect(appended[0].data.endsWith('\n')).toBe(true);
    expect(JSON.parse(lines[0])).toEqual({
      time: '2026-08-27T12:00:00.000Z',
      serverId: 'server-1',
      terminalId: 'terminal-1',
      tool: 'run_remote_command',
      command: 'systemctl status nginx',
      reasonCode: 'auto_approved',
      exitCode: 0,
      durationMs: 42,
      truncated: false
    });
    expect(JSON.parse(appended[0].data)).toEqual(JSON.parse(lines[0]));
  });

  it('redacts sensitive command text before recording it anywhere', async () => {
    const { appended, fs } = fakeFs();
    const { lines, channel } = fakeChannel();
    const log = new AgentAuditLog({ storageDir: '/s', channel, now: () => 0, fs });

    log.record({
      serverId: 'server-1',
      tool: 'run_remote_command',
      command: 'mysql -u root password=hunter2',
      reasonCode: 'user_approved'
    });
    await log.flush();

    expect(lines[0]).not.toContain('hunter2');
    expect(lines[0]).toContain('password=[REDACTED]');
    expect(appended[0].data).not.toContain('hunter2');
  });

  it('records path-based tools without a command field', async () => {
    const { fs } = fakeFs();
    const { lines, channel } = fakeChannel();
    const log = new AgentAuditLog({ storageDir: '/s', channel, now: () => 1_000, fs });

    log.record({
      serverId: 'server-1',
      tool: 'sftp_delete',
      path: '/srv/app/old.log',
      reasonCode: 'user_cancelled',
      durationMs: 5
    });
    await log.flush();

    const entry = JSON.parse(lines[0]);
    expect(entry.path).toBe('/srv/app/old.log');
    expect(entry.command).toBeUndefined();
    expect(entry.time).toBe('1970-01-01T00:00:01.000Z');
  });

  it('serializes concurrent records in order', async () => {
    const { appended, fs } = fakeFs();
    const { channel } = fakeChannel();
    const log = new AgentAuditLog({ storageDir: '/s', channel, now: () => 0, fs });

    log.record({ tool: 'a', reasonCode: 'ok' });
    log.record({ tool: 'b', reasonCode: 'ok' });
    log.record({ tool: 'c', reasonCode: 'ok' });
    await log.flush();

    expect(appended.map((entry) => JSON.parse(entry.data).tool)).toEqual(['a', 'b', 'c']);
  });

  it('rotates agent-audit.jsonl to .1 before the next write once it reaches maxFileBytes', async () => {
    const fake = fakeFs();
    const { channel } = fakeChannel();
    const log = new AgentAuditLog({
      storageDir: '/globalStorage',
      channel,
      now: () => 0,
      maxFileBytes: 512,
      fs: fake.fs
    });

    fake.setSize(512);
    log.record({ tool: 'a', reasonCode: 'ok' });
    await log.flush();

    expect(fake.renamed).toHaveLength(1);
    expect(fake.renamed[0]?.from.endsWith(`/${AGENT_AUDIT_FILE_NAME}`)).toBe(true);
    expect(fake.renamed[0]?.to.endsWith(`/${AGENT_AUDIT_FILE_NAME}.1`)).toBe(true);
    expect(fake.appended).toHaveLength(1);
  });

  it('does not rename a file that is still below maxFileBytes', async () => {
    const fake = fakeFs();
    const { channel } = fakeChannel();
    const log = new AgentAuditLog({
      storageDir: '/globalStorage',
      channel,
      now: () => 0,
      maxFileBytes: 512,
      fs: fake.fs
    });

    fake.setSize(511);
    log.record({ tool: 'a', reasonCode: 'ok' });
    await log.flush();

    expect(fake.renamed).toEqual([]);
    expect(fake.appended).toHaveLength(1);
  });

  it('keeps steady-state writes to one mkdir and one stat across many records', async () => {
    const fake = fakeFs();
    const { channel } = fakeChannel();
    const log = new AgentAuditLog({
      storageDir: '/globalStorage',
      channel,
      now: () => 0,
      maxFileBytes: 1024 * 1024,
      fs: fake.fs
    });

    for (let index = 0; index < 20; index += 1) {
      log.record({ tool: `tool-${index}`, reasonCode: 'ok' });
    }
    await log.flush();

    expect(fake.appended).toHaveLength(20);
    // Directory creation happens once, size initialisation once: the other 19 writes only append.
    expect(fake.fs.mkdir).toHaveBeenCalledTimes(1);
    expect(fake.fs.stat).toHaveBeenCalledTimes(1);
    expect(fake.renamed).toEqual([]);
  });

  it('rotates to .1 when the estimated size crosses maxFileBytes', async () => {
    const fake = fakeFs();
    const { channel } = fakeChannel();
    const lineBytes = Buffer.byteLength(
      `${JSON.stringify({ time: new Date(0).toISOString(), tool: 'a', reasonCode: 'ok' })}\n`,
      'utf8'
    );
    const log = new AgentAuditLog({
      storageDir: '/globalStorage',
      channel,
      now: () => 0,
      maxFileBytes: lineBytes * 2,
      fs: fake.fs
    });

    for (let index = 0; index < 4; index += 1) {
      log.record({ tool: 'a', reasonCode: 'ok' });
    }
    await log.flush();

    expect(fake.appended).toHaveLength(4);
    expect(fake.appended.every((entry) => Buffer.byteLength(entry.data, 'utf8') === lineBytes)).toBe(true);
    expect(fake.renamed).toHaveLength(1);
    expect(fake.renamed[0]?.to.endsWith(`/${AGENT_AUDIT_FILE_NAME}.1`)).toBe(true);
    // The first two lines filled the file to exactly maxFileBytes; the third rotated it and
    // started the fresh file, the fourth appended to that fresh file.
    expect(fake.renamesAtAppendCount).toEqual([2]);
    expect(fake.fs.stat).toHaveBeenCalledTimes(2);
  });

  it('rebuilds the directory once and retries when appendFile reports ENOENT', async () => {
    const fake = fakeFs();
    const { channel } = fakeChannel();
    const log = new AgentAuditLog({
      storageDir: '/globalStorage',
      channel,
      now: () => 0,
      maxFileBytes: 1024 * 1024,
      fs: fake.fs
    });
    fake.fs.appendFile.mockRejectedValueOnce(
      Object.assign(new Error('ENOENT: no such file or directory'), { code: 'ENOENT' })
    );

    log.record({ tool: 'a', reasonCode: 'ok' });
    await log.flush();

    expect(fake.fs.mkdir).toHaveBeenCalledTimes(2);
    expect(fake.fs.appendFile).toHaveBeenCalledTimes(2);
    expect(fake.appended).toHaveLength(1);

    log.record({ tool: 'b', reasonCode: 'ok' });
    await log.flush();

    // The retry re-established the directory; later records do not mkdir again.
    expect(fake.fs.mkdir).toHaveBeenCalledTimes(2);
    expect(fake.appended).toHaveLength(2);
  });

  it('never fails the tool call when the file write fails', async () => {
    const { channel, lines } = fakeChannel();
    const log = new AgentAuditLog({
      storageDir: '/s',
      channel,
      now: () => 0,
      fs: {
        mkdir: vi.fn(async () => {
          throw new Error('disk full');
        }),
        appendFile: vi.fn(async () => {
          throw new Error('disk full');
        })
      }
    });

    expect(() => log.record({ tool: 'run_remote_command', reasonCode: 'ok' })).not.toThrow();
    await expect(log.flush()).resolves.toBeUndefined();
    // The channel line still lands even when the file is unwritable.
    expect(lines).toHaveLength(1);

    // The log keeps accepting entries after a failure.
    log.record({ tool: 'sftp_read_file', reasonCode: 'ok' });
    await expect(log.flush()).resolves.toBeUndefined();
    expect(lines).toHaveLength(2);
  });

  it('dispose forwards to the channel', () => {
    const { channel, dispose } = fakeChannel();
    const log = new AgentAuditLog({ storageDir: '/s', channel, now: () => 0, fs: fakeFs().fs });

    log.dispose();

    expect(dispose).toHaveBeenCalledTimes(1);
  });
});
