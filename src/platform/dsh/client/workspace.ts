/**
 * The AT Terminal workspace: the tabs of the main-panel workspace, held outside React.
 *
 * The main panel is a root-scoped `main` key whose component is unmounted whenever
 * another panel (the Conversation, Plugins, …) is selected. That is the host's
 * deliberate render rule — `AppFrame` renders only `entryKey: panelId ?? 'conversation'`
 * — so no terminal connection, no tab order and no selected tab may live in a
 * component's `useState`. This module is the one source of truth for all three.
 *
 * The model is deliberately small: a fixed `assets` home tab, zero or more
 * `session` tabs (one live SSH terminal each), and one optional `monitor` tab.
 * Connections themselves stay in `sessions.ts`; this store only names them and
 * calls the injected `disposeSessionTab` callback when a tab is closed, which
 * keeps the store free of session/transport imports and cheap to test.
 *
 * Persistence is intentionally limited to identity — which tabs exist, which
 * server each connects to, and which one was selected. It never stores output,
 * passwords, expanded SFTP directories or editor buffers: those belong to the
 * live session or to `tabState.ts`, and a stale screen would be worse than a
 * fresh connection. A missing or malformed record falls back to the assets tab;
 * a storage failure leaves the in-memory workspace usable.
 */

/** The fixed home tab; it always exists and cannot be closed. */
export const ASSETS_TAB_ID = 'assets';

/** The single monitor tab's id. Reopening it updates rather than duplicates. */
export const MONITOR_TAB_ID = 'monitor';

/** Key for the browser-side workspace record. Versioned so a future shape can migrate. */
export const WORKSPACE_STORAGE_KEY = 'dsh.at-terminal.workspace.v2';

/** The five internally-rendered workspace surfaces. */
export type WorkspaceTabKind = 'assets' | 'session' | 'file' | 'asset-form' | 'monitor';

/** One workspace tab. `assets` has no extra fields. */
export interface WorkspaceTab {
  readonly id: string;
  readonly kind: WorkspaceTabKind;
  /** session: the SSH server this tab connects to. */
  readonly serverId?: string;
  /** file: remote file opened from a live session. */
  readonly sessionId?: string;
  readonly hostTerminalId?: string;
  readonly serverLabel?: string;
  readonly filePath?: string;
  readonly fileMode?: 'view' | 'edit';
  /** asset-form: server id being edited, or empty/absent for a new server. */
  readonly formServerId?: string;
  readonly formServerLabel?: string;
  /** monitor: the sub-page the agent or user asked for. */
  readonly target?: 'hardware' | 'agent_execution';
  /** monitor: an explicitly named server; empty/absent means the active connection. */
  readonly monitorServerId?: string;
}

export interface OpenFileTabInput {
  readonly sessionId: string;
  readonly hostTerminalId?: string;
  readonly serverId?: string;
  readonly serverLabel?: string;
  readonly path: string;
  readonly mode: 'view' | 'edit';
}

export interface OpenAssetFormTabInput {
  readonly serverId?: string;
  readonly serverLabel?: string;
}

/** Immutable snapshot consumed by the workspace view and shortcut commands. */
export interface WorkspaceSnapshot {
  readonly tabs: readonly WorkspaceTab[];
  readonly activeTabId: string;
  /** The server highlighted in the persistent asset rail. */
  readonly selectedServerId: string;
}

/** The bare `getSnapshot`/`subscribe` shape DSH's slot renderer accepts as a hook source. */
export interface WorkspaceSource {
  getSnapshot(): WorkspaceSnapshot;
  subscribe(listener: () => void): () => void;
}

/** Storage subset used by the store; `Storage` satisfies it and tests can fake it. */
export interface WorkspaceStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface WorkspaceStore extends WorkspaceSource {
  /** Ensure the assets tab exists and select it. Returns its id. */
  ensureAssets(): string;
  /** Open a new session tab for one server. Multiple tabs for one server are allowed. */
  openSession(serverId: string): string;
  /** Open (or focus) a file editor/viewer tab in the centre workbench. */
  openFile(input: OpenFileTabInput): string;
  /** Open (or focus) an asset create/edit form tab in the centre workbench. */
  openAssetForm(input?: OpenAssetFormTabInput): string;
  /** Update a file tab's mode or hostTerminalId in place. */
  updateFileTab(id: string, patch: { mode?: 'view' | 'edit'; hostTerminalId?: string }): void;
  /** Close any asset-form tabs targeting a deleted server. */
  closeTabsForAsset(serverId: string): void;
  /** Open the singleton monitor tab, or retarget the one already present. */
  openMonitor(input: { target: 'hardware' | 'agent_execution'; serverId?: string }): string;
  /** Highlight one server in the asset rail (does not open a terminal). */
  selectServer(id: string): void;
  /** Select an existing tab; unknown ids are ignored. */
  selectTab(id: string): void;
  /** Close a session/file/asset-form/monitor tab. The assets tab ignores this call. */
  closeTab(id: string): void;
}

export interface WorkspaceStoreOptions {
  /** Defaults to `window.localStorage` when present. `null` disables persistence. */
  storage?: WorkspaceStorage | null;
  /** Test seam; defaults to `crypto.randomUUID()` or a timestamp+counter. */
  newId?: () => string;
  /** Called before a session tab is removed, so the owner can close its PTY and UI bucket. */
  disposeSessionTab?: (tab: WorkspaceTab) => void;
}

interface PersistedWorkspace {
  version: 1;
  tabs: WorkspaceTab[];
  activeTabId: string;
  selectedServerId?: string;
}

const MAX_TABS = 32;

let generatedId = 0;

function defaultNewId(): string {
  const cryptoApi = typeof crypto !== 'undefined' ? crypto : undefined;
  if (cryptoApi !== undefined && typeof cryptoApi.randomUUID === 'function') {
    return `session-${cryptoApi.randomUUID()}`;
  }
  generatedId += 1;
  return `session-${Date.now().toString(36)}-${generatedId.toString(36)}`;
}

function defaultStorage(): WorkspaceStorage | null {
  try {
    return typeof window !== 'undefined' ? window.localStorage : null;
  } catch {
    // A browser that refuses storage in this context (private mode, disabled
    // storage) is a working in-memory workspace, not an activation failure.
    return null;
  }
}

/** The assets tab is frozen and shared: it has no per-instance state. */
const ASSETS_TAB: WorkspaceTab = Object.freeze({ id: ASSETS_TAB_ID, kind: 'assets' });

function isTabKind(value: unknown): value is WorkspaceTabKind {
  return value === 'assets' || value === 'session' || value === 'file' || value === 'asset-form' || value === 'monitor';
}

function isTab(value: unknown): value is WorkspaceTab {
  if (value === null || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  if (typeof record.id !== 'string' || record.id === '') return false;
  if (!isTabKind(record.kind)) return false;
  if (record.kind === 'session' && (typeof record.serverId !== 'string' || record.serverId === '')) {
    return false;
  }
  if (record.kind === 'file') {
    if (typeof record.sessionId !== 'string' || record.sessionId === '') return false;
    if (typeof record.filePath !== 'string' || record.filePath === '') return false;
    if (record.fileMode !== undefined && record.fileMode !== 'view' && record.fileMode !== 'edit') return false;
  }
  if (record.kind === 'asset-form') {
    if (record.formServerId !== undefined && typeof record.formServerId !== 'string') return false;
    if (record.formServerLabel !== undefined && typeof record.formServerLabel !== 'string') return false;
  }
  if (record.kind === 'monitor') {
    if (record.target !== undefined && record.target !== 'hardware' && record.target !== 'agent_execution') {
      return false;
    }
    if (record.monitorServerId !== undefined && typeof record.monitorServerId !== 'string') return false;
  }
  return true;
}

function normalizeTabs(value: unknown): WorkspaceTab[] {
  const tabs: WorkspaceTab[] = [ASSETS_TAB];
  if (!Array.isArray(value)) return tabs;
  const seen = new Set<string>([ASSETS_TAB_ID]);
  for (const candidate of value) {
    if (!isTab(candidate)) continue;
    const tab = candidate as WorkspaceTab;
    if (tab.kind === 'assets') continue;
    if (tab.kind === 'session' && tab.serverId === undefined) continue;
    if (seen.has(tab.id)) continue;
    seen.add(tab.id);
    tabs.push(tab);
    if (tabs.length >= MAX_TABS) break;
  }
  return tabs;
}

function parsePersisted(raw: string | null): { tabs: WorkspaceTab[]; activeTabId: string; selectedServerId: string } | null {
  if (raw === null || raw === '') return null;
  try {
    const parsed = JSON.parse(raw) as Partial<PersistedWorkspace> | null;
    if (parsed === null || typeof parsed !== 'object' || parsed.version !== 1) return null;
    const tabs = normalizeTabs(parsed.tabs);
    const active = typeof parsed.activeTabId === 'string' ? parsed.activeTabId : '';
    const activeTabId = tabs.some((tab) => tab.id === active) ? active : ASSETS_TAB_ID;
    const selectedServerId = typeof parsed.selectedServerId === 'string' ? parsed.selectedServerId : '';
    return { tabs, activeTabId, selectedServerId };
  } catch {
    return null;
  }
}

function initialSnapshot(storage: WorkspaceStorage | null): WorkspaceSnapshot {
  const restored = storage === null ? null : (() => {
    try {
      return parsePersisted(storage.getItem(WORKSPACE_STORAGE_KEY));
    } catch {
      return null;
    }
  })();
  if (restored === null) return { tabs: [ASSETS_TAB], activeTabId: ASSETS_TAB_ID, selectedServerId: '' };
  return restored;
}

/**
 * Create one workspace store.
 *
 * A store is created once in `apply`; the main-panel component mounts and unmounts
 * around it and reads a stable snapshot. Every mutation computes the next snapshot
 * first, then publishes it once, so a listener never observes a half-updated tab list.
 */
export function createWorkspaceStore(options: WorkspaceStoreOptions = {}): WorkspaceStore {
  const storage = options.storage === undefined ? defaultStorage() : options.storage;
  const newId = options.newId ?? defaultNewId;
  const disposeSessionTab = options.disposeSessionTab;
  let snapshot = initialSnapshot(storage);
  let warnedStorage = false;
  const listeners = new Set<() => void>();

  const persist = (next: WorkspaceSnapshot): void => {
    if (storage === null) return;
    const payload: PersistedWorkspace = {
      version: 1,
      tabs: next.tabs.map((tab) => ({ ...tab })),
      activeTabId: next.activeTabId,
      selectedServerId: next.selectedServerId,
    };
    try {
      storage.setItem(WORKSPACE_STORAGE_KEY, JSON.stringify(payload));
    } catch {
      if (!warnedStorage) {
        warnedStorage = true;
        console.warn('at-terminal: workspace storage is unavailable; continuing in memory');
      }
    }
  };

  const commit = (
    tabs: readonly WorkspaceTab[],
    activeTabId: string,
    selectedServerId: string = snapshot.selectedServerId
  ): void => {
    const next: WorkspaceSnapshot = { tabs: [...tabs], activeTabId, selectedServerId };
    snapshot = next;
    persist(next);
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch {
        // One broken view must not stop the others from updating.
      }
    }
  };

  const find = (id: string): WorkspaceTab | undefined => snapshot.tabs.find((tab) => tab.id === id);

  return {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    ensureAssets() {
      if (snapshot.activeTabId === ASSETS_TAB_ID && snapshot.tabs[0]?.id === ASSETS_TAB_ID) {
        return ASSETS_TAB_ID;
      }
      const rest = snapshot.tabs.filter((tab) => tab.kind !== 'assets');
      commit([ASSETS_TAB, ...rest], ASSETS_TAB_ID);
      return ASSETS_TAB_ID;
    },

    openSession(serverId) {
      if (serverId === '') return this.ensureAssets();
      const tab: WorkspaceTab = { id: newId(), kind: 'session', serverId };
      commit([...snapshot.tabs, tab], tab.id, serverId);
      return tab.id;
    },

    openFile(input) {
      if (input.sessionId === '' || input.path === '') return snapshot.activeTabId;
      const existing = snapshot.tabs.find(
        (tab) => tab.kind === 'file' && tab.sessionId === input.sessionId && tab.filePath === input.path
      );
      if (existing !== undefined) {
        const nextMode = input.mode === 'edit' ? 'edit' : existing.fileMode ?? input.mode;
        const nextHostId = input.hostTerminalId ?? existing.hostTerminalId ?? '';
        const nextLabel = input.serverLabel ?? existing.serverLabel;
        const updated: WorkspaceTab = {
          ...existing,
          fileMode: nextMode,
          hostTerminalId: nextHostId,
          ...(nextLabel !== undefined ? { serverLabel: nextLabel } : {})
        };
        const tabs = snapshot.tabs.map((candidate) => (candidate.id === existing.id ? updated : candidate));
        commit(tabs, existing.id);
        return existing.id;
      }
      const rawId = newId();
      const id = rawId.startsWith('session-') ? `file-${rawId.slice('session-'.length)}` : `file-${rawId}`;
      const tab: WorkspaceTab = {
        id,
        kind: 'file',
        sessionId: input.sessionId,
        hostTerminalId: input.hostTerminalId ?? '',
        serverId: input.serverId ?? '',
        serverLabel: input.serverLabel ?? '',
        filePath: input.path,
        fileMode: input.mode
      };
      commit([...snapshot.tabs, tab], tab.id);
      return tab.id;
    },

    openAssetForm(input = {}) {
      const targetId = input.serverId ?? '';
      const existing = snapshot.tabs.find(
        (tab) => tab.kind === 'asset-form' && (tab.formServerId ?? '') === targetId
      );
      if (existing !== undefined) {
        const nextLabel = input.serverLabel ?? existing.formServerLabel ?? '';
        if (nextLabel !== (existing.formServerLabel ?? '')) {
          const updated: WorkspaceTab = { ...existing, formServerLabel: nextLabel };
          const tabs = snapshot.tabs.map((candidate) => (candidate.id === existing.id ? updated : candidate));
          commit(tabs, existing.id, targetId !== '' ? targetId : snapshot.selectedServerId);
        } else {
          commit(snapshot.tabs, existing.id, targetId !== '' ? targetId : snapshot.selectedServerId);
        }
        return existing.id;
      }
      const rawId = newId();
      const id = rawId.startsWith('session-') ? `asset-form-${rawId.slice('session-'.length)}` : `asset-form-${rawId}`;
      const tab: WorkspaceTab = {
        id,
        kind: 'asset-form',
        formServerId: targetId,
        formServerLabel: input.serverLabel ?? ''
      };
      commit([...snapshot.tabs, tab], tab.id, targetId !== '' ? targetId : snapshot.selectedServerId);
      return tab.id;
    },

    updateFileTab(id, patch) {
      const existing = find(id);
      if (existing === undefined || existing.kind !== 'file') return;
      const next: WorkspaceTab = {
        ...existing,
        ...(patch.mode !== undefined ? { fileMode: patch.mode } : {}),
        ...(patch.hostTerminalId !== undefined ? { hostTerminalId: patch.hostTerminalId } : {})
      };
      if (next.fileMode === existing.fileMode && next.hostTerminalId === existing.hostTerminalId) return;
      const tabs = snapshot.tabs.map((candidate) => (candidate.id === id ? next : candidate));
      commit(tabs, snapshot.activeTabId);
    },

    closeTabsForAsset(serverId) {
      if (serverId === '') return;
      const matching = snapshot.tabs.filter(
        (tab) => tab.kind === 'asset-form' && tab.formServerId === serverId
      );
      for (const tab of matching) {
        this.closeTab(tab.id);
      }
    },

    openMonitor(input) {
      const existing = snapshot.tabs.find((tab) => tab.kind === 'monitor');
      const tab: WorkspaceTab = {
        id: existing?.id ?? MONITOR_TAB_ID,
        kind: 'monitor',
        target: input.target,
        monitorServerId: input.serverId ?? '',
      };
      const tabs = existing === undefined
        ? [...snapshot.tabs, tab]
        : snapshot.tabs.map((candidate) => (candidate.id === existing.id ? tab : candidate));
      commit(tabs, tab.id, input.serverId ?? snapshot.selectedServerId);
      return tab.id;
    },

    selectServer(id) {
      if (snapshot.selectedServerId === id) return;
      commit(snapshot.tabs, snapshot.activeTabId, id);
    },

    selectTab(id) {
      if (find(id) === undefined || snapshot.activeTabId === id) return;
      commit(snapshot.tabs, id);
    },

    closeTab(id) {
      const tab = find(id);
      if (tab === undefined || tab.kind === 'assets') return;
      disposeSessionTab?.(tab);
      const remaining = snapshot.tabs.filter((candidate) => candidate.id !== id);
      let active = snapshot.activeTabId;
      if (active === id) {
        const index = snapshot.tabs.findIndex((candidate) => candidate.id === id);
        const fallback = snapshot.tabs[index + 1] ?? snapshot.tabs[index - 1] ?? ASSETS_TAB;
        active = fallback.kind === 'assets' ? ASSETS_TAB_ID : fallback.id;
      }
      if (remaining.length === 0) {
        commit([ASSETS_TAB], ASSETS_TAB_ID);
        return;
      }
      commit(remaining, active);
    },
  };
}

/** The active tab, falling back to assets if a corrupted snapshot names nothing. */
export function activeWorkspaceTab(snapshot: WorkspaceSnapshot): WorkspaceTab {
  return snapshot.tabs.find((tab) => tab.id === snapshot.activeTabId) ?? ASSETS_TAB;
}
