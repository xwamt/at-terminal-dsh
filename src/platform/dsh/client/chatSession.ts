/**
 * The Session binding behind the AT Terminal Agent rail.
 *
 * The rail is not the main view's conversation. It is a dedicated **AT 运维模式** session in the
 * **at运维** workspace created by the Host half when the plugin is installed. The controller finds
 * that workspace, reuses its first session when one exists, and otherwise asks the Sessions
 * service to create one with the plugin's `at-ops` agent preset. The embedded conversation then
 * uses that SessionReference, so switching terminal tabs never changes the assistant's context.
 */

/** Title the Host half creates for the operations workspace. */
export const OPS_WORKSPACE_TITLE = 'at运维';

/** Agent preset id declared by this bundle's Host patch. */
export const OPS_AGENT_PRESET = 'at-ops';

/** The SessionReference shape this module needs; the real object satisfies it. */
export interface ChatSessionReference {
  readonly sessionId: string;
  release(): void;
}

/** A Workspace row as the client workspace service exposes it. */
export interface ChatWorkspaceView {
  /** Workspace Controller's real row uses `workspaceId`; `id` is a test/legacy fallback. */
  readonly workspaceId?: string;
  readonly id?: string;
  readonly title: string;
  readonly path?: string;
  readonly sessionIds?: readonly string[];
}

/** Minimal workspaces-service face used by the controller. */
export interface ChatWorkspacesService {
  list: {
    getSnapshot(): { items: readonly ChatWorkspaceView[] };
    subscribe(listener: () => void): () => void;
  };
}

/** Minimal sessions-service face used by the controller. */
export interface ChatSessionsService {
  list: {
    getSnapshot(): {
      byId: Record<string, {
        retainedBy?: Partial<Record<string, number>>;
        displayTitle?: string;
        title?: string;
        blank?: boolean;
        updatedAt?: number;
        projectionValues?: { agentPreset?: unknown };
      }>;
    };
    subscribe(listener: () => void): () => void;
  };
  retain(
    target: string,
    options: { source: string; facets?: { conversation?: true } }
  ): ChatSessionReference;
}

/** Minimal uiWorkspace face: creates a Session in a Workspace with a preset. */
export interface ChatUiWorkspaceService {
  connectWorkspace(workspaceId: string, options?: { agentPreset?: string }): Promise<string>;
}

export interface ChatSessionListItem {
  readonly id: string;
  readonly title: string;
  readonly blank: boolean;
  readonly updatedAt: number;
  readonly agentPreset: string | null;
}

export interface ChatSessionSnapshot {
  readonly status: 'loading' | 'ready' | 'empty' | 'unavailable';
  readonly sessionId: string | null;
  readonly reference: ChatSessionReference | null;
  /** The real preset recorded by the session, when the host has projected it. */
  readonly agentPreset: string | null;
  /** Every at-ops session in the at运维 workspace, in workspace order. */
  readonly sessions: readonly ChatSessionListItem[];
}

export interface ChatSessionSource {
  getSnapshot(): ChatSessionSnapshot;
  subscribe(listener: () => void): () => void;
}

export interface ChatSessionController {
  readonly source: ChatSessionSource;
  /**
   * Attach the services once the host publishes them.
   *
   * A dynamic plugin is activated before some of the workspace services exist, and a probe at
   * apply time would latch `unavailable` for the lifetime of the tab. `connect` lets the
   * controller move from that first snapshot to a live subscription without recreating the
   * source object the slot already holds.
   */
  connect(
    sessions: ChatSessionsService | null,
    workspaces: ChatWorkspacesService | null,
    uiWorkspace: ChatUiWorkspaceService | null
  ): void;
  /** Create a new at-ops conversation in the workspace (or reuse its blank). */
  createSession(): void;
  /** Switch the Agent rail to another at-ops session without changing the main panel. */
  selectSession(sessionId: string): void;
  dispose(): void;
}

/** Whether two rail rows are the same list, so a subscription refresh does not repaint. */
function sameSessionList(
  left: readonly ChatSessionListItem[],
  right: readonly ChatSessionListItem[]
): boolean {
  return left.length === right.length && left.every((item, index) => {
    const other = right[index];
    return other !== undefined
      && item.id === other.id
      && item.title === other.title
      && item.blank === other.blank
      && item.updatedAt === other.updatedAt
      && item.agentPreset === other.agentPreset;
  });
}

/**
 * Observe the at运维 workspace and retain one reference for its chat Session.
 *
 * A missing workspace (Host plugin did not activate `workspaceRegistry`) degrades to `empty`;
 * a missing services composition degrades to `unavailable`. Creation is retried only when the
 * workspace appears, not on every render, and `ownedSessionId` bridges the short interval
 * between `uiWorkspace.connectWorkspace()` returning and the workspace follow publishing `sessionIds`.
 */
export function createChatSessionController(
  initialSessions: ChatSessionsService | null,
  initialWorkspaces: ChatWorkspacesService | null,
  initialUiWorkspace: ChatUiWorkspaceService | null
): ChatSessionController {
  let sessions = initialSessions;
  let workspaces = initialWorkspaces;
  let uiWorkspace = initialUiWorkspace;
  let snapshot: ChatSessionSnapshot = {
    status: sessions === null || workspaces === null || uiWorkspace === null ? 'unavailable' : 'loading',
    sessionId: null,
    reference: null,
    agentPreset: null,
    sessions: [],
  };
  const listeners = new Set<() => void>();
  let unsubscribeSessions: (() => void) | null = null;
  let unsubscribeWorkspaces: (() => void) | null = null;
  let ownedSessionId: string | null = null;
  let pendingCreatedSessionId: string | null = null;
  let activeWorkspaceId: string | null = null;
  let creatingForWorkspace: string | null = null;
  let retaining = false;
  let disposed = false;

  const releaseCurrent = (): void => {
    const ref = snapshot.reference;
    if (ref !== null) {
      snapshot = { ...snapshot, reference: null };
      try {
        ref.release();
      } catch {}
    }
  };

  type ChatSessionNext = Omit<ChatSessionSnapshot, 'sessions'> & {
    sessions?: readonly ChatSessionListItem[];
  };

  const publish = (next: ChatSessionNext): void => {
    const full: ChatSessionSnapshot = { ...next, sessions: next.sessions ?? snapshot.sessions };
    if (full.status === snapshot.status && full.sessionId === snapshot.sessionId
      && full.reference === snapshot.reference && full.agentPreset === snapshot.agentPreset
      && full.sessions.length === snapshot.sessions.length
      && full.sessions.every((item, index) => item.id === snapshot.sessions[index]?.id
        && item.title === snapshot.sessions[index]?.title
        && item.blank === snapshot.sessions[index]?.blank
        && item.updatedAt === snapshot.sessions[index]?.updatedAt
        && item.agentPreset === snapshot.sessions[index]?.agentPreset)) {
      return;
    }
    snapshot = full;
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch {
        // One view listener must not stop the others.
      }
    }
  };

  const attach = (id: string | null, sessionsForView: readonly ChatSessionListItem[] = snapshot.sessions): void => {
    if (disposed) return;
    if (id === snapshot.sessionId && (id === null || snapshot.status === 'ready')) {
      if (!sameSessionList(snapshot.sessions, sessionsForView)) {
        publish({ ...snapshot, sessions: sessionsForView });
      }
      return;
    }
    // `sessions.retain` publishes a retention change synchronously, which re-enters
    // `sync` through its list subscription. Without this guard the first retain recurses
    // forever before `snapshot` can record the id.
    if (retaining) return;
    retaining = true;
    releaseCurrent();
    if (id === null) {
      retaining = false;
      publish({ status: 'empty', sessionId: null, reference: null, agentPreset: null, sessions: sessionsForView });
      return;
    }
    try {
      const row = sessions?.list.getSnapshot().byId[id];
      const recorded = row?.projectionValues?.agentPreset;
      const agentPreset = typeof recorded === 'string' ? recorded : OPS_AGENT_PRESET;
      const reference =
        sessions?.retain(id, { source: 'at-terminal-chat', facets: { conversation: true } }) ?? null;
      if (disposed) {
        try {
          reference?.release();
        } catch {}
        return;
      }
      publish(reference === null
        ? { status: 'empty', sessionId: null, reference: null, agentPreset, sessions: sessionsForView }
        : { status: 'ready', sessionId: id, reference, agentPreset, sessions: sessionsForView });
    } catch {
      publish({ status: 'empty', sessionId: null, reference: null, agentPreset: null, sessions: sessionsForView });
    } finally {
      retaining = false;
    }
  };

  const sessionList = (workspace: ChatWorkspaceView): readonly ChatSessionListItem[] => {
    const rows = sessions?.list.getSnapshot().byId ?? {};
    return (workspace.sessionIds ?? []).flatMap((id) => {
      const row = rows[id];
      // The at运维 workspace is owned by this plugin, so a member row without a loaded
      // `agentPreset` projection is still an at-ops conversation. DSH 0.3's list snapshot
      // can omit that projection for cold rows until their history is opened; filtering on
      // it alone made every historical conversation disappear from the rail.
      const preset = typeof row?.projectionValues?.agentPreset === 'string'
        ? row.projectionValues.agentPreset
        : OPS_AGENT_PRESET;
      if (preset !== OPS_AGENT_PRESET) return [];
      return [{
        id,
        title: row?.displayTitle ?? row?.title ?? id,
        blank: row?.blank === true,
        updatedAt: row?.updatedAt ?? 0,
        agentPreset: preset
      }];
    });
  };

  const sync = (): void => {
    if (disposed || sessions === null || workspaces === null || uiWorkspace === null) return;
    let workspace: ChatWorkspaceView | undefined;
    try {
      workspace = workspaces.list.getSnapshot().items.find(
        (item) => item.title === OPS_WORKSPACE_TITLE || item.path?.endsWith('/at-ops') === true
      );
    } catch {
      releaseCurrent();
      publish({ status: 'unavailable', sessionId: null, reference: null, agentPreset: null });
      return;
    }
    if (workspace === undefined) {
      ownedSessionId = null;
      pendingCreatedSessionId = null;
      activeWorkspaceId = null;
      releaseCurrent();
      publish({ status: 'empty', sessionId: null, reference: null, agentPreset: null, sessions: [] });
      return;
    }

    const workspaceId = workspace.workspaceId ?? workspace.id;
    if (workspaceId === undefined || workspaceId === '') {
      releaseCurrent();
      publish({ status: 'empty', sessionId: null, reference: null, agentPreset: null, sessions: [] });
      return;
    }
    activeWorkspaceId = workspaceId;
    const nextSessions = sessionList(workspace);
    const atOps = nextSessions.map((item) => item.id);
    if (pendingCreatedSessionId !== null && atOps.includes(pendingCreatedSessionId)) {
      pendingCreatedSessionId = null;
    }
    if (creatingForWorkspace === workspaceId) {
      if (!sameSessionList(snapshot.sessions, nextSessions)) {
        publish({ ...snapshot, sessions: nextSessions });
      }
      return;
    }
    const keepOwned =
      ownedSessionId !== null &&
      (atOps.includes(ownedSessionId) || ownedSessionId === pendingCreatedSessionId);
    const existing = keepOwned ? ownedSessionId : atOps[0];
    if (existing !== null && existing !== undefined && existing !== '') {
      ownedSessionId = existing;
      attach(existing, nextSessions);
      return;
    }

    ownedSessionId = null;
    creatingForWorkspace = workspaceId;
    releaseCurrent();
    publish({ status: 'loading', sessionId: null, reference: null, agentPreset: null, sessions: nextSessions });
    void uiWorkspace.connectWorkspace(workspaceId, { agentPreset: OPS_AGENT_PRESET }).then(
      (id) => {
        if (disposed) return;
        if (id === '') {
          publish({ status: 'empty', sessionId: null, reference: null, agentPreset: null, sessions: nextSessions });
          return;
        }
        ownedSessionId = id;
        pendingCreatedSessionId = id;
        attach(id, nextSessions);
      },
      () => {
        if (disposed) return;
        publish({ status: 'empty', sessionId: null, reference: null, agentPreset: null, sessions: nextSessions });
      }
    ).finally(() => {
      creatingForWorkspace = null;
    });
  };

  const subscribe = (): void => {
    unsubscribeSessions?.();
    unsubscribeWorkspaces?.();
    unsubscribeSessions = null;
    unsubscribeWorkspaces = null;
    if (disposed) return;
    if (sessions === null || workspaces === null || uiWorkspace === null) {
      releaseCurrent();
      publish({ status: 'unavailable', sessionId: null, reference: null, agentPreset: null });
      return;
    }
    try {
      unsubscribeSessions = sessions.list.subscribe(sync);
      unsubscribeWorkspaces = workspaces.list.subscribe(sync);
      sync();
    } catch {
      releaseCurrent();
      publish({ status: 'unavailable', sessionId: null, reference: null, agentPreset: null });
    }
  };

  if (sessions !== null && workspaces !== null && uiWorkspace !== null) subscribe();

  return {
    source: {
      getSnapshot: () => snapshot,
      subscribe(listener) {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      }
    },
    connect(nextSessions, nextWorkspaces, nextUiWorkspace) {
      if (disposed) return;
      if (nextSessions === sessions && nextWorkspaces === workspaces && nextUiWorkspace === uiWorkspace) return;
      sessions = nextSessions;
      workspaces = nextWorkspaces;
      uiWorkspace = nextUiWorkspace;
      subscribe();
    },
    createSession() {
      if (disposed || activeWorkspaceId === null || uiWorkspace === null || creatingForWorkspace === activeWorkspaceId) return;
      creatingForWorkspace = activeWorkspaceId;
      releaseCurrent();
      publish({ status: 'loading', sessionId: null, reference: null, agentPreset: null });
      void uiWorkspace.connectWorkspace(activeWorkspaceId, { agentPreset: OPS_AGENT_PRESET }).then(
        (id) => {
          if (disposed) return;
          if (id === '') {
            publish({ status: 'empty', sessionId: null, reference: null, agentPreset: null });
            return;
          }
          ownedSessionId = id;
          pendingCreatedSessionId = id;
          attach(id, snapshot.sessions);
        },
        () => {
          if (disposed) return;
          publish({ status: 'empty', sessionId: null, reference: null, agentPreset: null });
        }
      ).finally(() => {
        creatingForWorkspace = null;
      });
    },
    selectSession(sessionId) {
      if (disposed || sessionId === '' || sessionId === snapshot.sessionId) return;
      const row = sessions?.list.getSnapshot().byId[sessionId];
      const recorded = row?.projectionValues?.agentPreset;
      if (typeof recorded === 'string' && recorded !== OPS_AGENT_PRESET) return;
      pendingCreatedSessionId = null;
      ownedSessionId = sessionId;
      attach(sessionId);
    },
    dispose() {
      disposed = true;
      unsubscribeSessions?.();
      unsubscribeWorkspaces?.();
      unsubscribeSessions = null;
      unsubscribeWorkspaces = null;
      sessions = null;
      workspaces = null;
      uiWorkspace = null;
      releaseCurrent();
      snapshot = { status: 'unavailable', sessionId: null, reference: null, agentPreset: null, sessions: [] };
      listeners.clear();
    }
  };
}
