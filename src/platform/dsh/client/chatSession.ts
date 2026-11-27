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
        projectionValues?: { agentPreset?: unknown };
      }>;
    };
    subscribe(listener: () => void): () => void;
  };
  retain(target: string, options: { source: string }): ChatSessionReference;
}

/** Minimal uiWorkspace face: creates a Session in a Workspace with a preset. */
export interface ChatUiWorkspaceService {
  connectWorkspace(workspaceId: string, options?: { agentPreset?: string }): Promise<string>;
}

export interface ChatSessionSnapshot {
  readonly status: 'loading' | 'ready' | 'empty' | 'unavailable';
  readonly sessionId: string | null;
  readonly reference: ChatSessionReference | null;
}

export interface ChatSessionSource {
  getSnapshot(): ChatSessionSnapshot;
  subscribe(listener: () => void): () => void;
}

export interface ChatSessionController {
  readonly source: ChatSessionSource;
  dispose(): void;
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
  sessions: ChatSessionsService | null,
  workspaces: ChatWorkspacesService | null,
  uiWorkspace: ChatUiWorkspaceService | null
): ChatSessionController {
  let snapshot: ChatSessionSnapshot = {
    status: sessions === null || workspaces === null || uiWorkspace === null ? 'unavailable' : 'loading',
    sessionId: null,
    reference: null,
  };
  const listeners = new Set<() => void>();
  let unsubscribeSessions: (() => void) | null = null;
  let unsubscribeWorkspaces: (() => void) | null = null;
  let ownedSessionId: string | null = null;
  let creatingForWorkspace: string | null = null;
  let retaining = false;

  const publish = (next: ChatSessionSnapshot): void => {
    if (next.status === snapshot.status && next.sessionId === snapshot.sessionId && next.reference === snapshot.reference) {
      return;
    }
    snapshot = next;
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch {
        // One view listener must not stop the others.
      }
    }
  };

  const attach = (id: string | null): void => {
    if (id === snapshot.sessionId) return;
    // `sessions.retain` publishes a retention change synchronously, which re-enters
    // `sync` through its list subscription. Without this guard the first retain recurses
    // forever before `snapshot` can record the id.
    if (retaining) return;
    retaining = true;
    snapshot.reference?.release();
    if (id === null) {
      retaining = false;
      publish({ status: 'empty', sessionId: null, reference: null });
      return;
    }
    try {
      const reference = sessions?.retain(id, { source: 'at-terminal-chat' }) ?? null;
      publish(reference === null ? { status: 'empty', sessionId: id, reference: null } : { status: 'ready', sessionId: id, reference });
    } catch {
      publish({ status: 'empty', sessionId: id, reference: null });
    } finally {
      retaining = false;
    }
  };

  const sync = (): void => {
    if (sessions === null || workspaces === null || uiWorkspace === null) return;
    let workspace: ChatWorkspaceView | undefined;
    try {
      workspace = workspaces.list.getSnapshot().items.find(
        (item) => item.title === OPS_WORKSPACE_TITLE || item.path?.endsWith('/at-ops') === true
      );
    } catch {
      publish({ status: 'unavailable', sessionId: null, reference: null });
      return;
    }
    if (workspace === undefined) {
      ownedSessionId = null;
      snapshot.reference?.release();
      publish({ status: 'empty', sessionId: null, reference: null });
      return;
    }

    const workspaceId = workspace.workspaceId ?? workspace.id;
    if (workspaceId === undefined || workspaceId === '') {
      snapshot.reference?.release();
      publish({ status: 'empty', sessionId: null, reference: null });
      return;
    }

    const listed = workspace.sessionIds ?? [];
    const existing = listed.find((id) => {
      const row = sessions.list.getSnapshot().byId[id];
      return row?.projectionValues?.agentPreset === OPS_AGENT_PRESET;
    }) ?? ownedSessionId;
    if (existing !== null && existing !== undefined && existing !== '') {
      ownedSessionId = existing;
      attach(existing);
      return;
    }

    if (creatingForWorkspace === workspaceId) return;
    creatingForWorkspace = workspaceId;
    publish({ status: 'loading', sessionId: null, reference: null });
    void uiWorkspace.connectWorkspace(workspaceId, { agentPreset: OPS_AGENT_PRESET }).then(
      (id) => {
        if (id === '') {
          publish({ status: 'empty', sessionId: null, reference: null });
          return;
        }
        ownedSessionId = id;
        attach(id);
      },
      () => {
        publish({ status: 'empty', sessionId: null, reference: null });
      }
    ).finally(() => {
      creatingForWorkspace = null;
    });
  };

  if (sessions !== null && workspaces !== null && uiWorkspace !== null) {
    try {
      unsubscribeSessions = sessions.list.subscribe(sync);
      unsubscribeWorkspaces = workspaces.list.subscribe(sync);
      sync();
    } catch {
      publish({ status: 'unavailable', sessionId: null, reference: null });
    }
  }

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
    dispose() {
      unsubscribeSessions?.();
      unsubscribeWorkspaces?.();
      unsubscribeSessions = null;
      unsubscribeWorkspaces = null;
      snapshot.reference?.release();
      snapshot = { status: 'unavailable', sessionId: null, reference: null };
      listeners.clear();
    }
  };
}
