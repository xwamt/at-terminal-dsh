import { describe, expect, it, vi } from 'vitest';

import { HardwareMetricsCollector, METRICS_PROBE_SCRIPT } from '../../src/agent/HardwareMetricsCollector';
import type { ServerConfig } from '../../src/config/schema';
import type { RemoteCommandExecutor } from '../../src/agent/RemoteCommandExecutor';

function server(id = 'server-1'): ServerConfig {
  return {
    id,
    label: id,
    host: `${id}.example.com`,
    port: 22,
    username: 'root',
    authType: 'password',
    keepAliveInterval: 30,
    encoding: 'utf-8',
    createdAt: 1,
    updatedAt: 1
  };
}

function probe(disk: string, memory = 'MemTotal: 1000 kB\nMemFree: 400 kB\n'): string {
  return [
    '===UPTIME===',
    ' 10:00 up 1 day, load average: 0.10, 0.20, 0.30',
    '===STAT===',
    'cpu  100 0 100 800 0 0 0 0',
    '===MEM===',
    memory.trim(),
    '===DISK===',
    disk.trim(),
    '===NET===',
    'Inter-|   Receive                                                |  Transmit',
    ' face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed',
    '  eth0: 500 1 0 0 0 0 0 0 300 1 0 0 0 0 0 0',
    '===PS===',
    ' 1234 root 1.0 1.0 node'
  ].join('\n');
}

describe('HardwareMetricsCollector', () => {
  it('probes a reduced /proc/stat, filtered df and a single capped ps pipeline', () => {
    // Only aggregate/per-core CPU lines: /proc/stat's `intr` line alone can be several KB.
    expect(METRICS_PROBE_SCRIPT).toContain('grep "^cpu" /proc/stat');
    expect(METRICS_PROBE_SCRIPT).not.toContain('cat /proc/stat');

    // Pseudo filesystems are filtered in a single df call (keeping overlay for container /) with
    // a BusyBox/BSD fallback when -x is unsupported.
    const filteredDf = 'df -k -P -x tmpfs -x devtmpfs -x squashfs';
    expect(METRICS_PROBE_SCRIPT).toContain(filteredDf);
    expect(METRICS_PROBE_SCRIPT).not.toContain('-x overlay');
    expect(METRICS_PROBE_SCRIPT).toContain('|| df -k -P 2>/dev/null');

    // head must apply to either ps variant, not only the second branch of ||.
    expect(METRICS_PROBE_SCRIPT).toContain(
      '{ ps -eo pid,user,%cpu,%mem,comm --sort=-%cpu 2>/dev/null || ps -eo pid,user,%cpu,%mem,comm -r 2>/dev/null; } | head -n 6'
    );
    expect(METRICS_PROBE_SCRIPT.match(/head -n 6/g)).toHaveLength(1);
  });

  it('coalesces concurrent getMetrics() calls for one server behind one probe', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const execute = vi.fn(async () => {
      await gate;
      return { exitCode: 0, stdout: probe('Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/sdb1 104857600 52428800 52428800 50% /mnt/storage'), stderr: '' };
    });
    const collector = new HardwareMetricsCollector({
      executor: { execute } as unknown as RemoteCommandExecutor,
      now: () => 1000
    });

    const first = collector.getMetrics(server());
    const second = collector.getMetrics(server());
    await Promise.resolve();
    expect(execute).toHaveBeenCalledTimes(1);
    release();
    const [a, b] = await Promise.all([first, second]);

    expect(execute).toHaveBeenCalledTimes(1);
    expect(a).toBe(b);
  });

  it('recognises a real block device mounted below /mnt instead of discarding it', () => {
    const collector = new HardwareMetricsCollector({ now: () => 1000 });
    const parsed = collector.parseProbeOutput(
      'server-1',
      probe('Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/sdb1 104857600 52428800 52428800 50% /mnt/storage'),
      1000
    );

    expect(parsed.disk.mounts).toEqual([
      {
        fs: '/dev/sdb1',
        mount: '/mnt/storage',
        totalBytes: 104857600 * 1024,
        usedBytes: 52428800 * 1024,
        usePercent: 50
      }
    ]);
  });

  it('returns no mounts instead of fabricating a 50 GiB /dev/root disk', () => {
    const collector = new HardwareMetricsCollector({ now: () => 1000 });
    const parsed = collector.parseProbeOutput(
      'server-1',
      probe('Filesystem 1024-blocks Used Available Capacity Mounted on'),
      1000
    );

    expect(parsed.disk.mounts).toEqual([]);
  });

  it('reports zero memory instead of inventing 8 GiB total / 4 GiB free', () => {
    const collector = new HardwareMetricsCollector({ now: () => 1000 });
    const parsed = collector.parseProbeOutput('server-1', probe('', ''), 1000);

    expect(parsed.memory).toMatchObject({ totalBytes: 0, usedBytes: 0, freeBytes: 0 });
  });

  it('parses a Linux probe and ignores pseudo filesystem rows', () => {
    const collector = new HardwareMetricsCollector({ now: () => 1000 });
    const output = [
      '===UPTIME===',
      ' 10:00:00 up 10 days,  3:21,  2 users,  load average: 0.50, 0.40, 0.30',
      '===STAT===',
      'cpu  100 0 100 800 0 0 0 0',
      'cpu0 50 0 50 400 0 0 0 0',
      'cpu1 50 0 50 400 0 0 0 0',
      '===MEM===',
      'MemTotal:       1000000 kB',
      'MemFree:         200000 kB',
      'MemAvailable:    500000 kB',
      'Cached:          100000 kB',
      '===DISK===',
      'Filesystem 1024-blocks Used Available Capacity Mounted on',
      '/dev/sda1 10485760 5242880 5242880 50% /',
      'tmpfs 65536 0 65536 0% /dev',
      'devtmpfs 65536 0 65536 0% /dev',
      'overlay 2097152 1024 2096128 1% /var/lib/docker/overlay2/abc',
      'squashfs 1024 1024 0 100% /snap/core',
      '/dev/sdb1 20971520 10485760 10485760 50% /data',
      '===NET===',
      'Inter-|   Receive                                                |  Transmit',
      ' face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed',
      '  eth0: 500 1 0 0 0 0 0 0 300 1 0 0 0 0 0 0',
      '===PS===',
      'PID USER %CPU %MEM COMMAND',
      '1234 root 12.5 3.2 node',
      '2345 www 5.0 1.0 nginx'
    ].join('\n');

    const parsed = collector.parseProbeOutput('linux', output, 1000);

    expect(parsed.cpu.loadAvg).toEqual([0.5, 0.4, 0.3]);
    expect(parsed.cpu.usagePercent).toBe(13);
    expect(parsed.cpu.cores).toEqual([13, 13]);
    expect(parsed.memory.totalBytes).toBe(1_000_000 * 1024);
    expect(parsed.memory.freeBytes).toBe(500_000 * 1024);
    expect(parsed.memory.cachedBytes).toBe(100_000 * 1024);
    expect(parsed.disk.mounts.map((mount) => mount.mount)).toEqual(['/', '/data']);
    expect(parsed.processes).toEqual([
      { pid: 1234, user: 'root', cpuPercent: 12.5, memPercent: 3.2, command: 'node' },
      { pid: 2345, user: 'www', cpuPercent: 5, memPercent: 1, command: 'nginx' }
    ]);
  });

  it('parses a macOS probe without /proc/stat and with BSD df/netstat output', () => {
    const collector = new HardwareMetricsCollector({ now: () => 1000 });
    const output = [
      '===UPTIME===',
      '10:00  up 1 day,  2 users, load averages: 1.50 1.25 1.00',
      '===STAT===',
      '',
      '===MEM===',
      '17179869184',
      '===DISK===',
      'Filesystem 1024-blocks Used Available Capacity Mounted on',
      '/dev/disk1s1 488245288 120000000 350000000 26% /',
      'devfs 100 100 0 100% /dev',
      'map auto_home 0 0 0 100% /System/Volumes/Data',
      '===NET===',
      'Name Mtu Network Address Ipkts Ierrs Ibytes Opkts Oerrs Obytes Coll',
      'en0 1500 <Link#4> aa:bb:cc:dd:ee:ff 1000 0 500000 500 0 300000 0',
      '===PS===',
      'PID USER %CPU %MEM COMMAND',
      '123 root 10.0 2.0 node'
    ].join('\n');

    const parsed = collector.parseProbeOutput('mac', output, 1000);

    // No /proc/stat: the CPU falls back to load average, exactly as before the probe slimming.
    expect(parsed.cpu.loadAvg).toEqual([1.5, 1.25, 1]);
    expect(parsed.cpu.usagePercent).toBe(38);
    expect(parsed.cpu.cores).toEqual([38]);
    expect(parsed.memory.totalBytes).toBe(17_179_869_184);
    expect(parsed.memory.freeBytes).toBe(Math.round(17_179_869_184 * 0.4));
    expect(parsed.disk.mounts.map((mount) => mount.mount)).toEqual(['/']);
    expect(parsed.network).toEqual({ rxBytesPerSec: 0, txBytesPerSec: 0 });
    expect(parsed.processes).toHaveLength(1);
    expect(parsed.processes[0]).toMatchObject({ pid: 123, user: 'root', command: 'node' });
  });

  it('handles BusyBox df/ps output without inventing process rows', () => {
    const collector = new HardwareMetricsCollector({ now: () => 1000 });
    const output = [
      '===UPTIME===',
      ' 10:00:00 up 1 day, load average: 0.00, 0.01, 0.05',
      '===STAT===',
      'cpu  200 0 100 700 0 0 0 0',
      'cpu0 200 0 100 700 0 0 0 0',
      '===MEM===',
      'MemTotal:        512000 kB',
      'MemFree:         100000 kB',
      'MemAvailable:    300000 kB',
      '===DISK===',
      'Filesystem           1024-blocks    Used Available Capacity Mounted on',
      '/dev/root                512000  300000    212000      59% /',
      'tmpfs                      1024       0      1024       0% /tmp',
      '===PS===',
      'PID   USER     TIME  COMMAND',
      '    1 root      0:00 init',
      '    2 root      0:00 kthreadd'
    ].join('\n');

    const parsed = collector.parseProbeOutput('busybox', output, 1000);

    expect(parsed.cpu.usagePercent).toBe(0);
    expect(parsed.memory.totalBytes).toBe(512_000 * 1024);
    expect(parsed.memory.freeBytes).toBe(300_000 * 1024);
    expect(parsed.disk.mounts.map((mount) => mount.mount)).toEqual(['/']);
    // BusyBox ps has no %CPU/%MEM columns; its rows must be skipped rather than misread.
    expect(parsed.processes).toEqual([]);
  });
});
