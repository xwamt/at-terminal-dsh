import { describe, expect, it, vi } from 'vitest';

import {
  createChatSessionController,
  OPS_AGENT_PRESET,
  OPS_WORKSPACE_TITLE,
  type ChatSessionReference,
  type ChatSessionsService,
  type ChatUiWorkspaceService,
  type ChatWorkspacesService
} from '../../src/platform/dsh/client/chatSession';

function sessionsStub(options: {
  onRetain?: () => void;
  retainThrows?: boolean;
  byId?: Record<string, {
    retainedBy?: Record<string, number>;
    projectionValues?: { agentPreset?: unknown };
    displayTitle?: string;
    title?: string;
    blank?: boolean;
    updatedAt?: number;
  }>;
} = {}) {
  const listeners = new Set<() => void>();
  const reference: ChatSessionReference = { sessionId: 'session-ops', release: vi.fn() };
  return {
    list: {
      getSnapshot: () => ({ byId: options.byId ?? {} }),
      subscribe(listener: () => void) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      }
    },
    retain: vi.fn(() => {
      options.onRetain?.();
      if (options.retainThrows === true) throw new Error('retain failed');
      return reference;
    }),
    publish() {
      for (const listener of [...listeners]) listener();
    }
  };
}

function workspacesStub(items: Array<{ id?: string; workspaceId?: string; title: string; sessionIds?: string[] }>) {
  const listeners = new Set<() => void>();
  return {
    list: {
      getSnapshot: () => ({ items }),
      subscribe(listener: () => void) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      }
    },
    publish() {
      for (const listener of [...listeners]) listener();
    }
  };
}

describe('AT ops chat session controller', () => {
  it('moves from unavailable to ready when the host publishes its services late', async () => {
    const sessions = sessionsStub();
    const workspaces = workspacesStub([{ workspaceId: 'workspace-ops', title: OPS_WORKSPACE_TITLE, sessionIds: ['session-ops'] }]);
    const uiWorkspace = { connectWorkspace: vi.fn(async () => 'session-ops') };
    const controller = createChatSessionController(null, null, null);

    // A dynamic plugin is applied before the workspace services mount; the rail must not latch
    // its first 'unavailable' snapshot.
    expect(controller.source.getSnapshot().status).toBe('unavailable');
    controller.connect(sessions, workspaces, uiWorkspace);
    await vi.waitFor(() => {
      expect(controller.source.getSnapshot().status).toBe('ready');
    });
    controller.dispose();
  });

  it('creates an at-ops session in the at运维 workspace and retains it', async () => {
    const sessions = sessionsStub();
    const workspaces = workspacesStub([{ workspaceId: 'workspace-ops', title: OPS_WORKSPACE_TITLE, sessionIds: [] }]);
    const uiWorkspace = { connectWorkspace: vi.fn(async () => 'session-ops') };
    const controller = createChatSessionController(sessions, workspaces, uiWorkspace);

    await vi.waitFor(() => {
      expect(uiWorkspace.connectWorkspace).toHaveBeenCalledWith('workspace-ops', {
        agentPreset: OPS_AGENT_PRESET
      });
    });
    await vi.waitFor(() => {
      expect(controller.source.getSnapshot().status).toBe('ready');
    });
    expect(controller.source.getSnapshot().sessionId).toBe('session-ops');
    expect(controller.source.getSnapshot().agentPreset).toBe(OPS_AGENT_PRESET);
    expect(sessions.retain).toHaveBeenCalledWith('session-ops', {
      source: 'at-terminal-chat',
      facets: { conversation: true }
    });
    controller.dispose();
  });

  it('refreshes the historical dropdown after the current session is already attached', async () => {
    const byId: Record<string, { title?: string; blank?: boolean; updatedAt?: number }> = {};
    const sessions = sessionsStub({ byId });
    const items = [{ workspaceId: 'workspace-ops', title: OPS_WORKSPACE_TITLE, sessionIds: ['session-ops'] }];
    const workspaces = workspacesStub(items);
    const uiWorkspace = { connectWorkspace: vi.fn(async () => 'session-ops') };
    const controller = createChatSessionController(sessions, workspaces, uiWorkspace);

    await vi.waitFor(() => {
      expect(controller.source.getSnapshot().status).toBe('ready');
    });
    expect(controller.source.getSnapshot().sessions.map((session) => session.id)).toEqual(['session-ops']);

    byId['session-history'] = { title: '历史会话', blank: false, updatedAt: 3 };
    items[0].sessionIds.push('session-history');
    sessions.publish();
    workspaces.publish();

    expect(controller.source.getSnapshot().sessions.map((session) => session.id)).toEqual([
      'session-ops',
      'session-history'
    ]);
    controller.dispose();
  });

  it('lists at-ops sessions and switches the rail without changing the main view', () => {
    const sessions = sessionsStub({
      byId: {
        'session-a': { projectionValues: { agentPreset: OPS_AGENT_PRESET }, displayTitle: 'A', blank: false, updatedAt: 1 },
        'session-b': { projectionValues: { agentPreset: OPS_AGENT_PRESET }, displayTitle: 'B', blank: false, updatedAt: 2 }
      }
    });
    const workspaces = workspacesStub([{ workspaceId: 'workspace-ops', title: OPS_WORKSPACE_TITLE, sessionIds: ['session-a', 'session-b'] }]);
    const uiWorkspace = { connectWorkspace: vi.fn(async () => 'session-a') };
    const controller = createChatSessionController(sessions, workspaces, uiWorkspace);

    expect(controller.source.getSnapshot().sessions.map((session) => session.id)).toEqual(['session-a', 'session-b']);
    controller.selectSession('session-b');
    expect(controller.source.getSnapshot().sessionId).toBe('session-b');
    expect(sessions.retain).toHaveBeenCalledWith('session-b', {
      source: 'at-terminal-chat',
      facets: { conversation: true }
    });
    controller.dispose();
  });

  it('keeps historical rows visible when DSH omits their projection hints', () => {
    const sessions = sessionsStub({
      byId: {
        'session-a': { title: '历史会话 A', blank: false, updatedAt: 1 },
        'session-b': { projectionValues: { agentPreset: OPS_AGENT_PRESET }, title: '当前会话 B', blank: false, updatedAt: 2 }
      }
    });
    const workspaces = workspacesStub([
      { workspaceId: 'workspace-ops', title: OPS_WORKSPACE_TITLE, sessionIds: ['session-a', 'session-b'] }
    ]);
    const uiWorkspace = { connectWorkspace: vi.fn(async () => 'session-b') };
    const controller = createChatSessionController(sessions, workspaces, uiWorkspace);

    expect(controller.source.getSnapshot().sessions.map((session) => session.id)).toEqual([
      'session-a',
      'session-b'
    ]);
    controller.selectSession('session-a');
    expect(controller.source.getSnapshot().sessionId).toBe('session-a');
    controller.dispose();
  });

  it('does not recurse when retain publishes a synchronous list change', async () => {
    let sessions!: ReturnType<typeof sessionsStub>;
    sessions = sessionsStub({ onRetain: () => sessions.publish() });
    const workspaces = workspacesStub([{ workspaceId: 'workspace-ops', title: OPS_WORKSPACE_TITLE, sessionIds: ['session-ops'] }]);
    const uiWorkspace = { connectWorkspace: vi.fn(async () => 'session-ops') };
    const controller = createChatSessionController(sessions, workspaces, uiWorkspace);

    await vi.waitFor(() => {
      expect(controller.source.getSnapshot().status).toBe('ready');
    });
    expect(controller.source.getSnapshot().reference?.sessionId).toBe('session-ops');
    controller.dispose();
  });

  it('stays empty when the ops workspace has not been created', () => {
    const sessions = sessionsStub();
    const workspaces = workspacesStub([]);
    const uiWorkspace = { connectWorkspace: vi.fn(async () => 'session-ops') };
    const controller = createChatSessionController(sessions, workspaces, uiWorkspace);

    expect(controller.source.getSnapshot().status).toBe('empty');
    expect(uiWorkspace.connectWorkspace).not.toHaveBeenCalled();
    controller.dispose();
  });

  it('releases the prior reference on createSession() and keeps the newly created session across workspace syncs', async () => {
    const released: string[] = [];
    const sessionsById: Record<string, { title?: string; blank?: boolean; updatedAt?: number; projectionValues?: { agentPreset?: unknown } }> = {
      'session-old': { projectionValues: { agentPreset: OPS_AGENT_PRESET }, title: '旧会话', blank: false, updatedAt: 1 }
    };
    const listSubscribers = new Set<() => void>();
    const sessions: ChatSessionsService = {
      list: {
        getSnapshot: () => ({ byId: sessionsById }),
        subscribe: (listener) => {
          listSubscribers.add(listener);
          return () => listSubscribers.delete(listener);
        }
      },
      retain: (id) => ({
        sessionId: id,
        release: () => {
          released.push(id);
        }
      })
    };
    const workspaceSubscribers = new Set<() => void>();
    let workspaceSessionIds = ['session-old'];
    const workspaces: ChatWorkspacesService = {
      list: {
        getSnapshot: () => ({
          items: [{ workspaceId: 'workspace-ops', title: OPS_WORKSPACE_TITLE, sessionIds: workspaceSessionIds }]
        }),
        subscribe: (listener) => {
          workspaceSubscribers.add(listener);
          return () => workspaceSubscribers.delete(listener);
        }
      }
    };
    let resolveCreate!: (id: string) => void;
    const uiWorkspace: ChatUiWorkspaceService = {
      connectWorkspace: vi.fn(() => new Promise<string>((resolve) => {
        resolveCreate = resolve;
      }))
    };

    const controller = createChatSessionController(sessions, workspaces, uiWorkspace);
    expect(controller.source.getSnapshot().sessionId).toBe('session-old');

    controller.createSession();
    expect(released).toEqual(['session-old']);
    expect(controller.source.getSnapshot().status).toBe('loading');

    // A list update arriving while connectWorkspace is pending must not snap back to session-old.
    for (const listener of workspaceSubscribers) listener();
    expect(controller.source.getSnapshot().status).toBe('loading');

    // Resolving connectWorkspace before workspace.sessionIds updates must attach session-new, not snap back.
    sessionsById['session-new'] = { projectionValues: { agentPreset: OPS_AGENT_PRESET }, title: '新会话', blank: true, updatedAt: 2 };
    resolveCreate('session-new');
    await vi.waitFor(() => {
      expect(controller.source.getSnapshot().sessionId).toBe('session-new');
    });
    for (const listener of workspaceSubscribers) listener();
    expect(controller.source.getSnapshot().sessionId).toBe('session-new');

    workspaceSessionIds = ['session-old', 'session-new'];
    for (const listener of workspaceSubscribers) listener();
    expect(controller.source.getSnapshot().sessionId).toBe('session-new');

    controller.dispose();
    expect(released).toEqual(['session-old', 'session-new']);
  });
});
