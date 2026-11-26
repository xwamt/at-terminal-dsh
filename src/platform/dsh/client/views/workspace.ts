/**
 * The AT Terminal main-panel workspace.
 *
 * This is the only surface the `main` slot hosts for this plugin. It is a page
 * shell, not a decoration: a header with the workspace brand and its internal
 * tab strip, then exactly one body — the server manager, one live SSH session,
 * or the monitor page. The body components are the same ones the old right
 * sidebar used, now given their tab identity as plain props instead of a frame
 * `useTabInfo()` record.
 *
 * The component is deliberately state-light. The tab list and selection come
 * from `workspace.ts` through the registration's `hooks.workspace` source, so
 * switching the main panel to the Conversation and back re-mounts this shell
 * with the same tabs and never loses a connection. Only the active body is
 * mounted; the session registry (not React) owns the PTY and its output ring.
 *
 * No `@deepseek-ai/dsh-client-ui-*` component is imported: the tab strip is a
 * small local control built from the theme tokens, matching the host's row and
 * focus geometry rather than borrowing an implementation that is not part of
 * the browser module baseline.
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
import { activeWorkspaceTab, type WorkspaceSnapshot, type WorkspaceTab } from '../workspace';
import { h, type El } from './shared';

export interface AtTerminalWorkspaceProps extends Record<string, unknown> {
  t: Translate;
  /** Converted by the slot renderer from `inject.hooks.workspace`; reads the store. */
  useWorkspace: <T>(selector: (snapshot: WorkspaceSnapshot) => T) => T;
  openSessionTab: (serverId: string) => boolean;
  openMonitorTab: (options?: {
    serverId?: string;
    target?: 'hardware' | 'agent_execution';
  }) => boolean;
  selectTab: (id: string) => void;
  closeTab: (id: string) => void;
  contextMenus?: () => ContextMenuService | undefined;
  useContextMenu?: () => { getTriggerProps?: unknown };
  fileActions?: () => FileActionsService | undefined;
  hud?: MonitorHudFace;
}

/** One tab button plus its close affordance. */
function WorkspaceTabButton(props: {
  tab: WorkspaceTab;
  active: boolean;
  t: Translate;
  onSelect: () => void;
  onClose: () => void;
}): El {
  const { tab, active, t } = props;
  // The hook is called unconditionally: the tab list may reorder, and a hook
  // that only ran for session tabs would change the hook count between
  // renders the moment a tab closes.
  const badge = useTabBadge(tab.kind === 'session' ? tab.id : '');
  const fallback = tab.kind === 'session'
    ? t('session.label')
    : tab.kind === 'monitor'
      ? t('workspace.monitor')
      : t('workspace.assets');
  const label = badge?.label !== undefined && badge.label !== '' ? badge.label : fallback;
  const closable = tab.kind !== 'assets';

  return h(
    'div',
    {
      className: 'att-workspace-tab-wrap',
      'data-at-terminal-tab-kind': tab.kind
    },
    h(
      'button',
      {
        type: 'button',
        role: 'tab',
        'aria-selected': active,
        'aria-label': label,
        title: label,
        className: 'att-workspace-tab',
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
        ? h(
            'span',
            { className: 'att-sr-only' },
            t(`terminal.state.${badge.kind === 'problem' ? 'disconnected' : badge.kind}`)
          )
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

/**
 * Render the workspace shell.
 *
 * `useWorkspace(selector => selector)` deliberately selects the whole snapshot:
 * the tab list and active id are one coherent render unit, and a selector that
 * split them could render a tab strip from one revision and a body from another.
 */
export function AtTerminalWorkspace(props: AtTerminalWorkspaceProps): ReactElement {
  const { t } = props;
  const snapshot = props.useWorkspace((value) => value);
  const active = activeWorkspaceTab(snapshot);

  return h(
    'section',
    {
      className: 'att-root att-workspace-root',
      'data-at-terminal-workspace': ''
    },
    h(
      'header',
      { className: 'att-workspace-bar' },
      h(
        'div',
        { className: 'att-workspace-brand' },
        terminalRegular({ size: 16 }),
        h('span', { className: 'att-workspace-brand-label' }, t('type.label'))
      ),
      h(
        'div',
        {
          className: 'att-workspace-tabs',
          role: 'tablist',
          'aria-label': t('workspace.tabs.label'),
          onKeyDown: (event: { key?: string; preventDefault?: () => void }) =>
            onTabKeyDown(event, snapshot.tabs, snapshot.activeTabId, props.selectTab)
        },
        ...snapshot.tabs.map((tab) =>
          h(WorkspaceTabButton, {
            key: tab.id,
            tab,
            active: tab.id === snapshot.activeTabId,
            t,
            onSelect: () => props.selectTab(tab.id),
            onClose: () => props.closeTab(tab.id)
          })
        )
      )
    ),
    h(
      'div',
      { className: 'att-workspace-body' },
      active.kind === 'assets'
        ? h(AtTerminalBody, {
            key: active.id,
            tabKey: active.id,
            openSessionTab: props.openSessionTab,
            openMonitorTab: props.openMonitorTab,
            contextMenus: props.contextMenus,
            useContextMenu: props.useContextMenu,
            fileActions: props.fileActions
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
    )
  );
}
