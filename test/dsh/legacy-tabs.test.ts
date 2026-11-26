import { describe, expect, it } from 'vitest';

import { closeLegacyTabs, type LegacySidebarRight } from '../../src/platform/dsh/client/legacyTabs';

function service(tabs: Array<{ tabId?: unknown; kind?: unknown }>, closes: string[] = [], throws = false): LegacySidebarRight {
  return {
    openTabs: { getSnapshot: () => tabs },
    close(tabId: string) {
      if (throws) throw new Error('gone');
      closes.push(tabId);
    }
  };
}

describe('legacy rightbar tab cleanup', () => {
  it('closes only the old AT Terminal kinds', () => {
    const closes: string[] = [];
    const count = closeLegacyTabs(
      service(
        [
          { tabId: 'a', kind: 'at-terminal' },
          { tabId: 'b', kind: 'at-terminal-session' },
          { tabId: 'c', kind: 'at-terminal-monitor' },
          { tabId: 'd', kind: 'files' },
          { tabId: 'e', kind: 'terminal' }
        ],
        closes
      )
    );

    expect(count).toBe(3);
    expect(closes).toEqual(['a', 'b', 'c']);
  });

  it('logs and continues when one close throws', () => {
    const log: string[] = [];
    const closes: string[] = [];
    const flaky: LegacySidebarRight = {
      openTabs: { getSnapshot: () => [{ tabId: 'a', kind: 'at-terminal' }, { tabId: 'b', kind: 'at-terminal' }] },
      close(tabId) {
        if (tabId === 'a') throw new Error('gone');
        closes.push(tabId);
      }
    };

    expect(closeLegacyTabs(flaky, (message) => log.push(message))).toBe(1);
    expect(closes).toEqual(['b']);
    expect(log[0]).toContain('legacy tab close failed a');
  });

  it('survives an unavailable inventory', () => {
    const log: string[] = [];
    const count = closeLegacyTabs(
      {
        openTabs: {
          getSnapshot: () => {
            throw new Error('no layout');
          }
        },
        close: () => undefined
      },
      (message) => log.push(message)
    );

    expect(count).toBe(0);
    expect(log[0]).toContain('legacy tab inventory unavailable');
  });
});
