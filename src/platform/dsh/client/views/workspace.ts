/**
 * The AT Terminal main-panel workspace: logo row, persistent asset rail, terminal canvas,
 * and an embedded Agent conversation rail.
 *
 * The page deliberately has three columns under a single logo bar. The asset rail is a
 * navigator, not a page: selecting a row shows its detail in the centre; double-clicking a
 * row opens a terminal tab. Terminal tabs belong to the centre column only, so the asset rail
 * and the Agent rail never disappear when the user switches terminals.
 *
 * State is read from `workspace.ts` through the registration's `hooks.workspace` source. The
 * centre body is the only React subtree that changes when the active terminal changes;
 * `sessions.ts` keeps the socket and output ring outside React.
 */

import React, { type ReactElement } from 'react';

import { closeRegular, terminalRegular } from '../icons';
import { useTabBadge } from '../sessions';
import type { Translate } from '../models';
import type { ContextMenuService } from '../menuFocus';
import type { FileActionsService } from '../body';
import { AtTerminalBody } from '../body';
import { AtTerminalSessionBody } from '../body-session';
import { AtTerminalMonitorBody, type MonitorHudFace } from './monitorPane';
import { AtTerminalAssetRail } from './assetRail';
import { AtTerminalAssetDetail } from './assetDetail';
import { AtTerminalChatRail } from './chatPanel';
import type { ChatSessionSnapshot } from '../chatSession';
import { activeWorkspaceTab, type WorkspaceSnapshot, type WorkspaceTab } from '../workspace';
import { h, type El } from './shared';

export interface AtTerminalWorkspaceProps extends Record<string, unknown> {
  t: Translate;
  /** Converted by the slot renderer from `inject.hooks.workspace`. */
  useWorkspace: <T>(selector: (snapshot: WorkspaceSnapshot) => T) => T;
  /** Converted by the slot renderer from `inject.hooks.chatSession`. */
  useChatSession?: <T>(selector: (snapshot: ChatSessionSnapshot) => T) => T;
  chatSessionActions?: {
    createSession: () => void;
    selectSession: (sessionId: string) => void;
  };
  openSessionTab: (serverId: string) => boolean;
  openMonitorTab: (options?: {
    serverId?: string;
    target?: 'hardware' | 'agent_execution';
  }) => boolean;
  selectTab: (id: string) => void;
  closeTab: (id: string) => void;
  selectServer: (id: string) => void;
  contextMenus?: () => ContextMenuService | undefined;
  useContextMenu?: () => { getTriggerProps?: unknown };
  fileActions?: () => FileActionsService | undefined;
  hud?: MonitorHudFace;
  /** Supplied by the renderer because `main` declares an `at-terminal.chat` session child. */
  SessionProvider?: (props: Record<string, unknown>) => unknown;
  renderSlot?: (key: string, owner?: Record<string, unknown>) => unknown;
}

/** One terminal tab. Session numbers disambiguate multiple terminals to one server. */
function WorkspaceTabButton(props: {
  tab: WorkspaceTab;
  active: boolean;
  ordinal: number;
  duplicateServer: boolean;
  t: Translate;
  onSelect: () => void;
  onClose: () => void;
}): El {
  const { tab, active, t } = props;
  const badge = useTabBadge(tab.kind === 'session' ? tab.id : '');
  const fallback = tab.kind === 'session' ? t('session.label') : t('workspace.monitor');
  const base = badge?.label !== undefined && badge.label !== '' ? badge.label : fallback;
  const label = tab.kind === 'session' && props.duplicateServer ? `${base} · ${props.ordinal}` : base;
  const closable = tab.kind !== 'assets';

  return h(
    'div',
    { className: 'att-workspace-tab-wrap', 'data-at-terminal-tab-kind': tab.kind },
    h(
      'button',
      {
        type: 'button',
        role: 'tab',
        'aria-selected': active,
        'aria-label': label,
        title: label,
        className: `att-workspace-tab${active ? ' active' : ''}`,
        'data-at-terminal-tab': tab.id,
        onClick: props.onSelect
      },
      badge !== undefined
        ? h('span', {
            className: 'att-workspace-dot',
            'data-at-terminal-tab-state': badge.kind,
            'aria-hidden': 'true'
          })
        : null,
      h('span', { className: 'att-workspace-tab-label' }, label),
      badge !== undefined
        ? h('span', { className: 'att-sr-only' }, t(`terminal.state.${badge.kind === 'problem' ? 'disconnected' : badge.kind}`))
        : null
    ),
    closable
      ? h(
          'button',
          {
            type: 'button',
            className: 'att-workspace-tab-close',
            'aria-label': t('workspace.closeTab', { name: label }),
            title: t('workspace.closeTab', { name: label }),
            onClick: (event: { stopPropagation?: () => void }) => {
              event.stopPropagation?.();
              props.onClose();
            }
          },
          closeRegular({ size: 12 })
        )
      : null
  );
}

/** Move selection within the tab strip with the arrow keys. */
function onTabKeyDown(
  event: { key?: string; currentTarget?: unknown; preventDefault?: () => void },
  tabs: readonly WorkspaceTab[],
  activeId: string,
  onSelect: (id: string) => void
): void {
  if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
  event.preventDefault?.();
  const index = tabs.findIndex((tab) => tab.id === activeId);
  if (index < 0 || tabs.length === 0) return;
  const delta = event.key === 'ArrowLeft' ? -1 : 1;
  const next = tabs[(index + delta + tabs.length) % tabs.length];
  if (next !== undefined) onSelect(next.id);
}

/** Render the workspace shell. */
export function AtTerminalWorkspace(props: AtTerminalWorkspaceProps): ReactElement {
  const { t } = props;
  const snapshot = props.useWorkspace((value) => value);
  const chat = props.useChatSession?.((value) => value) ?? {
    status: 'unavailable' as const,
    sessionId: null,
    reference: null,
    agentPreset: null,
    sessions: []
  };
  const [managerOpen, setManagerOpen] = React.useState(false);
  const active = activeWorkspaceTab(snapshot);
  const visibleTabs = snapshot.tabs.filter((tab) => tab.kind !== 'assets');

  // Ordinals only matter when one server has more than one live terminal. Compute them once
  // per render so the tab label and the accessible name cannot disagree.
  const serverCounts = new Map<string, number>();
  for (const tab of visibleTabs) {
    if (tab.kind === 'session' && tab.serverId !== undefined) {
      serverCounts.set(tab.serverId, (serverCounts.get(tab.serverId) ?? 0) + 1);
    }
  }
  const seen = new Map<string, number>();
  const ordinals = new Map<string, number>();
  for (const tab of visibleTabs) {
    if (tab.kind === 'session' && tab.serverId !== undefined) {
      const next = (seen.get(tab.serverId) ?? 0) + 1;
      seen.set(tab.serverId, next);
      ordinals.set(tab.id, next);
    }
  }

  const openSession = (serverId: string): void => {
    if (serverId !== '') void props.openSessionTab(serverId);
  };

  const renderChatSlot = props.renderSlot === undefined ? undefined : () => props.renderSlot?.('at-terminal.chat', {});

  return h(
    'section',
    { className: 'att-root att-workspace-root', 'data-at-terminal-workspace': '' },
    h(
      'header',
      { className: 'att-workspace-logo' },
      h('span', { className: 'att-workspace-logo-mark' }, 'AT'),
      h('span', { className: 'att-workspace-logo-title' }, t('type.label')),
      h('span', { className: 'att-workspace-logo-sub' }, t('workspace.subtitle')),
      h('span', { className: 'att-workspace-logo-spacer' }),
      h('button', { type: 'button', className: 'att-workspace-logo-action', title: t('workspace.newTerminal'), onClick: () => {
        const selected = snapshot.selectedServerId;
        if (selected !== '') openSession(selected);
      } }, '＋'),
      h('button', { type: 'button', className: 'att-workspace-logo-action', title: t('workspace.manage'), onClick: () => setManagerOpen(true) }, '⋯')
    ),
    h(
      'div',
      { className: 'att-workspace-grid' },
      h(AtTerminalAssetRail, {
        t,
        selectedServerId: snapshot.selectedServerId,
        onSelect: (id: string) => props.selectServer(id),
        onOpenSession: openSession,
        onSelectTab: (id: string) => props.selectTab(id),
        sessionTabs: visibleTabs,
        onManage: () => setManagerOpen(true),
        onOpenMonitor: () => {
          void props.openMonitorTab({ target: 'hardware' });
        }
      }),
      h(
        'section',
        { className: 'att-terminal-column' },
        h(
          'div',
          {
            className: 'att-terminal-tabs',
            role: 'tablist',
            'aria-label': t('workspace.tabs.label'),
            onKeyDown: (event: { key?: string; preventDefault?: () => void }) =>
              onTabKeyDown(event, visibleTabs, snapshot.activeTabId, props.selectTab)
          },
          ...visibleTabs.map((tab) =>
            h(WorkspaceTabButton, {
              key: tab.id,
              tab,
              active: tab.id === snapshot.activeTabId,
              ordinal: ordinals.get(tab.id) ?? 1,
              duplicateServer: tab.kind === 'session' && tab.serverId !== undefined && (serverCounts.get(tab.serverId) ?? 0) > 1,
              t,
              onSelect: () => props.selectTab(tab.id),
              onClose: () => props.closeTab(tab.id)
            })
          ),
          h('button', {
            type: 'button',
            className: 'att-terminal-tab-add',
            title: t('workspace.newTerminal'),
            onClick: () => {
              if (snapshot.selectedServerId !== '') openSession(snapshot.selectedServerId);
            }
          }, '＋')
        ),
        active.kind === 'assets'
          ? h(AtTerminalAssetDetail, {
              t,
              selectedServerId: snapshot.selectedServerId,
              onConnect: openSession,
              onManage: () => setManagerOpen(true),
              onOpenMonitor: (serverId: string) => {
                void props.openMonitorTab({ target: 'hardware', serverId });
              }
            })
          : active.kind === 'session'
            ? h(AtTerminalSessionBody, {
                key: active.id,
                tabKey: active.id,
                serverId: active.serverId ?? '',
                openMonitorTab: props.openMonitorTab,
                contextMenus: props.contextMenus,
                useContextMenu: props.useContextMenu,
                fileActions: props.fileActions
              })
            : h(AtTerminalMonitorBody, {
                key: active.id,
                t,
                initialTarget: active.target,
                initialServerId: active.monitorServerId,
                hud: props.hud
              })
      ),
      h(AtTerminalChatRail, {
        t,
        status: chat.status,
        session: chat.reference,
        agentPreset: chat.agentPreset,
        sessions: chat.sessions,
        activeSessionId: chat.sessionId,
        onSelectSession: (id: string) => props.chatSessionActions?.selectSession(id),
        onNewSession: props.chatSessionActions === undefined ? undefined : () => props.chatSessionActions?.createSession(),
        SessionProvider: props.SessionProvider,
        renderChatSlot
      })
    ),
    managerOpen
      ? h(
          'div',
          { className: 'att-asset-manager-overlay', role: 'dialog', 'aria-modal': 'true', 'aria-label': t('workspace.manage') },
          h('button', {
            type: 'button',
            className: 'att-asset-manager-close',
            'aria-label': t('dialog.close'),
            onClick: () => setManagerOpen(false)
          }, '×'),
          h(AtTerminalBody, {
            tabKey: 'assets',
            openSessionTab: props.openSessionTab,
            openMonitorTab: props.openMonitorTab,
            contextMenus: props.contextMenus,
            useContextMenu: props.useContextMenu,
            fileActions: props.fileActions
          })
        )
      : null
  );
}
