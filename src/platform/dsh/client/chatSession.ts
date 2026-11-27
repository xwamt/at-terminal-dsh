/**
 * The Session binding behind the AT Terminal Agent rail.
 *
 * The embedded conversation has to be a real DSH Conversation occurrence, so it needs a
 * `SessionReference`. The first version follows the main view's selected Session: ui-workspace
 * marks that selection with `retainedBy.mainView`, which is visible in `ctx.sessions.list`.
 * This keeps the accent panel alive when the user switches the centre panel to AT Terminal and
 * means the right rail is a real conversation with the same DSH agent, not a decorative chat
 * facade. If no Session is selected, the rail renders a clear empty state instead of inventing
 * a session.
 */

/** The SessionReference shape this module needs; the real object satisfies it. */
export interface ChatSessionReference {
  readonly sessionId: string;
  release(): void;
}

/** Minimal sessions-service face used by the controller. */
export interface ChatSessionsService {
  list: {
    getSnapshot(): {
      byId: Record<string, { retainedBy?: Partial<Record<string, number>> }>;
    };
    subscribe(listener: () => void): () => void;
  };
  retain(target: string, options: { source: string }): ChatSessionReference;
}

export interface ChatSessionSnapshot {
  readonly status: 'ready' | 'empty' | 'unavailable';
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
 * Observe the main-view selection and retain exactly one reference for the chat rail.
 * A service that is absent (older host / isolated test) degrades to `unavailable`; a
 * missing selected Session degrades to `empty`.
 */
export function createChatSessionController(service: ChatSessionsService | null): ChatSessionController {
  let snapshot: ChatSessionSnapshot = {
    status: service === null ? 'unavailable' : 'empty',
    sessionId: null,
    reference: null,
  };
  const listeners = new Set<() => void>();
  let unsubscribe: (() => void) | null = null;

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

  const sync = (): void => {
    if (service === null) return;
    let selected: string | null = null;
    try {
      const list = service.list.getSnapshot();
      for (const [id, row] of Object.entries(list.byId)) {
        if ((row.retainedBy?.mainView ?? 0) > 0) {
          selected = id;
          break;
        }
      }
    } catch {
      publish({ status: 'unavailable', sessionId: null, reference: null });
      return;
    }
    if (selected === snapshot.sessionId) return;
    snapshot.reference?.release();
    if (selected === null) {
      publish({ status: 'empty', sessionId: null, reference: null });
      return;
    }
    try {
      const reference = service.retain(selected, { source: 'at-terminal-chat' });
      publish({ status: 'ready', sessionId: selected, reference });
    } catch {
      publish({ status: 'empty', sessionId: selected, reference: null });
    }
  };

  if (service !== null) {
    try {
      unsubscribe = service.list.subscribe(sync);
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
      unsubscribe?.();
      unsubscribe = null;
      snapshot.reference?.release();
      snapshot = { status: 'unavailable', sessionId: null, reference: null };
      listeners.clear();
    }
  };
}
