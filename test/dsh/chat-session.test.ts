import { describe, expect, it, vi } from 'vitest';

import {
  createChatSessionController,
  OPS_AGENT_PRESET,
  OPS_WORKSPACE_TITLE,
  type ChatSessionReference
} from '../../src/platform/dsh/client/chatSession';

function sessionsStub(options: { onRetain?: () => void; retainThrows?: boolean } = {}) {
  const listeners = new Set<() => void>();
  const reference: ChatSessionReference = { sessionId: 'session-ops', release: vi.fn() };
  return {
    list: {
      getSnapshot: () => ({ byId: {} }),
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
    expect(sessions.retain).toHaveBeenCalledWith('session-ops', { source: 'at-terminal-chat' });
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
});
