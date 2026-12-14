import { describe, expect, it, vi } from 'vitest';

import {
  ASSETS_TAB_ID,
  createWorkspaceStore,
  MONITOR_TAB_ID,
  WORKSPACE_STORAGE_KEY,
  type WorkspaceStorage,
} from '../../src/platform/dsh/client/workspace';

function memoryStorage(initial: Record<string, string> = {}): WorkspaceStorage & { values: Map<string, string>; writes: string[] } {
  const values = new Map(Object.entries(initial));
  const writes: string[] = [];
  return {
    values,
    writes,
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => {
      writes.push(key);
      values.set(key, value);
    },
  };
}

describe('workspace store', () => {
  it('starts with the assets tab selected', () => {
    const store = createWorkspaceStore({ storage: null });
    expect(store.getSnapshot()).toEqual({
      tabs: [{ id: ASSETS_TAB_ID, kind: 'assets' }],
      activeTabId: ASSETS_TAB_ID,
      selectedServerId: '',
    });
  });

  it('opens independent session tabs for the same server', () => {
    let n = 0;
    const store = createWorkspaceStore({ storage: null, newId: () => `session-${++n}` });
    const first = store.openSession('srv-1');
    const second = store.openSession('srv-1');

    expect(first).not.toBe(second);
    expect(store.getSnapshot().tabs.map((tab) => tab.id)).toEqual([ASSETS_TAB_ID, first, second]);
    expect(store.getSnapshot().activeTabId).toBe(second);
    expect(store.getSnapshot().tabs[1]).toMatchObject({ kind: 'session', serverId: 'srv-1' });
  });

  it('keeps one monitor tab and retargets it in place', () => {
    const store = createWorkspaceStore({ storage: null });
    const first = store.openMonitor({ target: 'hardware', serverId: 'srv-1' });
    const second = store.openMonitor({ target: 'agent_execution', serverId: 'srv-2' });

    expect(first).toBe(MONITOR_TAB_ID);
    expect(second).toBe(MONITOR_TAB_ID);
    expect(store.getSnapshot().tabs.filter((tab) => tab.kind === 'monitor')).toHaveLength(1);
    expect(store.getSnapshot().tabs.find((tab) => tab.id === MONITOR_TAB_ID)).toMatchObject({
      kind: 'monitor',
      target: 'agent_execution',
      monitorServerId: 'srv-2',
    });
    expect(store.getSnapshot().activeTabId).toBe(MONITOR_TAB_ID);
  });

  it('closes a session through the injected disposer and selects a neighbour', () => {
    let n = 0;
    const disposed: string[] = [];
    const store = createWorkspaceStore({
      storage: null,
      newId: () => `session-${++n}`,
      disposeSessionTab: (tab) => disposed.push(tab.id),
    });
    const first = store.openSession('srv-1');
    const second = store.openSession('srv-2');
    store.selectTab(first);
    store.closeTab(first);

    expect(disposed).toEqual([first]);
    expect(store.getSnapshot().tabs.map((tab) => tab.id)).toEqual([ASSETS_TAB_ID, second]);
    expect(store.getSnapshot().activeTabId).toBe(second);
  });

  it('selects a server without opening a terminal', () => {
    const store = createWorkspaceStore({ storage: null });
    store.selectServer('srv-1');

    expect(store.getSnapshot().selectedServerId).toBe('srv-1');
    expect(store.getSnapshot().tabs).toEqual([{ id: ASSETS_TAB_ID, kind: 'assets' }]);
    expect(store.getSnapshot().activeTabId).toBe(ASSETS_TAB_ID);
  });

  it('ignores closing the assets tab and unknown selections', () => {
    const store = createWorkspaceStore({ storage: null });
    store.closeTab(ASSETS_TAB_ID);
    store.selectTab('missing');

    expect(store.getSnapshot().tabs).toHaveLength(1);
    expect(store.getSnapshot().activeTabId).toBe(ASSETS_TAB_ID);
  });

  it('falls back to assets after the last session closes', () => {
    const store = createWorkspaceStore({ storage: null, newId: () => 'session-1' });
    const id = store.openSession('srv-1');
    store.closeTab(id);

    expect(store.getSnapshot()).toEqual({
      tabs: [{ id: ASSETS_TAB_ID, kind: 'assets' }],
      activeTabId: ASSETS_TAB_ID,
      selectedServerId: 'srv-1',
    });
  });

  it('persists and restores the tab identities and selection', () => {
    const storage = memoryStorage();
    let n = 0;
    const store = createWorkspaceStore({ storage, newId: () => `session-${++n}` });
    const id = store.openSession('srv-1');
    store.openMonitor({ target: 'agent_execution', serverId: 'srv-2' });
    store.selectTab(id);

    const raw = storage.values.get(WORKSPACE_STORAGE_KEY);
    expect(raw).toBeDefined();

    const restored = createWorkspaceStore({ storage });
    expect(restored.getSnapshot()).toEqual(store.getSnapshot());
    expect(restored.getSnapshot().tabs).toEqual([
      { id: ASSETS_TAB_ID, kind: 'assets' },
      { id, kind: 'session', serverId: 'srv-1' },
      { id: MONITOR_TAB_ID, kind: 'monitor', target: 'agent_execution', monitorServerId: 'srv-2' },
    ]);
  });

  it('falls back to assets for malformed, wrong-version, or invalid records', () => {
    for (const value of [
      '{',
      JSON.stringify({ version: 2, tabs: [], activeTabId: 'x' }),
      JSON.stringify({ version: 1, tabs: [{ id: 's', kind: 'session' }], activeTabId: 's' }),
      JSON.stringify({ version: 1, tabs: 'nope', activeTabId: 'x' }),
    ]) {
      const storage = memoryStorage({ [WORKSPACE_STORAGE_KEY]: value });
      const store = createWorkspaceStore({ storage });
      expect(store.getSnapshot()).toEqual({
        tabs: [{ id: ASSETS_TAB_ID, kind: 'assets' }],
        activeTabId: ASSETS_TAB_ID,
        selectedServerId: '',
      });
    }
  });

  it('continues in memory when storage writes throw', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const storage: WorkspaceStorage = {
      getItem: () => null,
      setItem: () => {
        throw new Error('quota');
      },
    };
    const store = createWorkspaceStore({ storage, newId: () => 'session-1' });
    const id = store.openSession('srv-1');

    expect(store.getSnapshot().activeTabId).toBe(id);
    expect(warn).toHaveBeenCalledTimes(1);

    store.openSession('srv-2');
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it('opens and deduplicates file tabs per session and path', () => {
    let n = 0;
    const store = createWorkspaceStore({ storage: null, newId: () => `session-${++n}` });
    const first = store.openFile({
      sessionId: 'sess-1',
      hostTerminalId: 'pty-1',
      serverId: 'srv-1',
      serverLabel: 'web-01',
      path: '/etc/hosts',
      mode: 'view'
    });
    expect(first).toBe('file-1');
    expect(store.getSnapshot().activeTabId).toBe('file-1');

    // Re-opening same file in edit mode reuses the same tab and upgrades mode
    const again = store.openFile({
      sessionId: 'sess-1',
      hostTerminalId: 'pty-1',
      serverId: 'srv-1',
      path: '/etc/hosts',
      mode: 'edit'
    });
    expect(again).toBe('file-1');
    expect(store.getSnapshot().tabs.filter((t) => t.kind === 'file')).toHaveLength(1);
    expect(store.getSnapshot().tabs.find((t) => t.id === 'file-1')?.fileMode).toBe('edit');

    // Different session with same path opens a distinct tab
    const other = store.openFile({
      sessionId: 'sess-2',
      hostTerminalId: 'pty-2',
      serverId: 'srv-2',
      path: '/etc/hosts',
      mode: 'view'
    });
    expect(other).not.toBe('file-1');
    expect(store.getSnapshot().tabs.filter((t) => t.kind === 'file')).toHaveLength(2);
  });

  it('opens, deduplicates, and closes asset-form tabs when the asset is deleted', () => {
    let n = 0;
    const store = createWorkspaceStore({ storage: null, newId: () => `session-${++n}` });
    const newForm = store.openAssetForm({});
    const newFormAgain = store.openAssetForm({});
    expect(newFormAgain).toBe(newForm);

    const editForm = store.openAssetForm({ serverId: 'srv-1', serverLabel: 'web-01' });
    const editFormAgain = store.openAssetForm({ serverId: 'srv-1', serverLabel: 'web-01' });
    expect(editFormAgain).toBe(editForm);
    expect(editForm).not.toBe(newForm);

    store.closeTabsForAsset('srv-1');
    expect(store.getSnapshot().tabs.some((t) => t.id === editForm)).toBe(false);
    expect(store.getSnapshot().tabs.some((t) => t.id === newForm)).toBe(true);
  });
});
