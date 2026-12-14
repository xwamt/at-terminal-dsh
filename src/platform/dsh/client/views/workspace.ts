/**
 * The AT Terminal main-panel workspace: logo bar, resizable & collapsible three-column
 * workbench — persistent asset rail | multifunctional centre tabs (terminal / file editor /
 * asset editor / monitor) | embedded Agent conversation rail.
 *
 * State is read from `workspace.ts` through the registration's `hooks.workspace` source.
 * `sessions.ts` keeps WebSockets and output rings outside React; `workspaceLayout.ts`
 * persists rail widths and collapse flags.
 */

import React, { type ReactElement } from 'react';

import {
  brandMarkRegular,
  closeRegular,
  editRegular,
  fileRegular,
  gaugeRegular,
  panelLeftRegular,
  panelRightRegular,
  plusRegular
} from '../icons';
import { primaryModifierLabel } from '../../../../../webview/terminal/platform';
import { useTabBadge } from '../sessions';
import { clearTabState, isTabDirty, useTabDirty } from '../tabState';
import { serverViews, text, type ServerView, type Translate } from '../models';
import type { ContextMenuService } from '../menuFocus';
import { useHostRead, type FileActionsService } from '../body';
import { AtTerminalSessionBody } from '../body-session';
import { AtTerminalMonitorBody, type MonitorHudFace } from './monitorPane';
import { AtTerminalAssetRail } from './assetRail';
import { AtTerminalAssetDetail } from './assetDetail';
import { AtTerminalAssetFormBody } from './assetFormBody';
import { AtTerminalFileTabBody } from './fileTabBody';
import { AtTerminalChatRail } from './chatPanel';
import { renderConfirmDialog, type ConfirmDialogProps } from './dialogs';
import type { ChatSessionSnapshot } from '../chatSession';
import {
  activeWorkspaceTab,
  type OpenAssetFormTabInput,
  type OpenFileTabInput,
  type WorkspaceSnapshot,
  type WorkspaceTab
} from '../workspace';
import {
  clampLeftWidth,
  clampRightWidth,
  DEFAULT_LEFT_WIDTH,
  DEFAULT_RIGHT_WIDTH,
  readWorkbenchLayout,
  resolveGridColumns,
  saveWorkbenchLayout,
  type WorkbenchLayoutState
} from '../workspaceLayout';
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
  openFileTab?: (input: OpenFileTabInput) => string;
  openAssetFormTab?: (input?: OpenAssetFormTabInput) => string;
  updateFileTab?: (id: string, patch: { mode?: 'view' | 'edit'; hostTerminalId?: string }) => void;
  closeTabsForAsset?: (serverId: string) => void;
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

interface PendingConfirm {
  request: Omit<ConfirmDialogProps, 't' | 'onConfirm' | 'onClose'>;
  resolve(answer: boolean): void;
}

function fileBasename(path: string): string {
  const parts = path.split('/').filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : path;
}

/** One centre workbench tab: terminal session, file editor, asset form, or monitor. */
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
  const dirty = useTabDirty(tab.id);

  let label = '';
  let tooltip = '';
  let leading: El | null = null;

  if (tab.kind === 'session') {
    const fallback = t('session.label');
    const base = badge?.label !== undefined && badge.label !== '' ? badge.label : fallback;
    label = props.duplicateServer ? `${base} · ${props.ordinal}` : base;
    tooltip = label;
    if (badge !== undefined) {
      leading = h('span', {
        className: 'att-workspace-dot',
        'data-at-terminal-tab-state': badge.kind,
        'aria-hidden': 'true'
      });
    }
  } else if (tab.kind === 'file') {
    const path = tab.filePath ?? '';
    const name = fileBasename(path) || t('mode.sftp');
    const serverSuffix = tab.serverLabel !== undefined && tab.serverLabel !== '' ? ` · ${tab.serverLabel}` : '';
    label = name;
    tooltip = `${path}${serverSuffix}`;
    leading = h('span', { className: 'att-workspace-tab-icon', 'aria-hidden': 'true' }, fileRegular({ size: 13 }));
  } else if (tab.kind === 'asset-form') {
    const isNew = (tab.formServerId ?? '') === '';
    label = isNew
      ? t('workspace.newAsset')
      : t('workspace.editAsset', { name: tab.formServerLabel || tab.formServerId || '' });
    tooltip = label;
    leading = h('span', { className: 'att-workspace-tab-icon', 'aria-hidden': 'true' }, editRegular({ size: 13 }));
  } else {
    label = t('workspace.monitor');
    tooltip = label;
    leading = h('span', { className: 'att-workspace-tab-icon', 'aria-hidden': 'true' }, gaugeRegular({ size: 13 }));
  }

  const closable = tab.kind !== 'assets';

  return h(
    'div',
    {
      className: `att-workspace-tab-wrap${active ? ' active' : ''}`,
      'data-at-terminal-tab-kind': tab.kind,
      'data-dirty': dirty ? 'true' : 'false',
      // Middle-click closes the tab, matching every tab strip the user already has in their
      // browser. The close button is the discoverable route; this is the fast one. `auxclick`
      // fires for the middle button on the element that was pressed, so the wrapper owns it
      // and the inner tab button does not have to know about a gesture it does not use.
      onMouseDown: (event: { button?: number; preventDefault?: () => void }) => {
        if (event.button === 1 && closable) event.preventDefault?.();
      },
      onAuxClick: (event: { button?: number; preventDefault?: () => void; stopPropagation?: () => void }) => {
        if (event.button !== 1 || !closable) return;
        event.preventDefault?.();
        event.stopPropagation?.();
        props.onClose();
      }
    },
    h(
      'button',
      {
        type: 'button',
        role: 'tab',
        'aria-selected': active,
        'aria-label': label,
        title: tooltip,
        className: `att-workspace-tab${active ? ' active' : ''}`,
        'data-at-terminal-tab': tab.id,
        onClick: props.onSelect
      },
      leading,
      h('span', { className: 'att-workspace-tab-label' }, label),
      dirty ? h('span', { className: 'att-workspace-tab-dirty', 'aria-hidden': 'true' }) : null,
      tab.kind === 'session' && badge !== undefined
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

/** Render the workbench shell. */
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

  const [catalogRevision, setCatalogRevision] = React.useState(0);
  const serversState = useHostRead<{ servers?: unknown }>('servers.list', catalogRevision);
  const servers = serversState.kind === 'ok' ? serverViews(serversState.result) : [];
  const [layout, setLayout] = React.useState<WorkbenchLayoutState>(() => readWorkbenchLayout());
  const layoutRef = React.useRef<WorkbenchLayoutState>(layout);
  layoutRef.current = layout;

  const [containerWidth, setContainerWidth] = React.useState(0);
  const containerWidthRef = React.useRef(0);
  containerWidthRef.current = containerWidth;

  const [resizingSide, setResizingSide] = React.useState<'left' | 'right' | null>(null);
  const gridRef = React.useRef<HTMLElement | null>(null);
  const resizeCleanupRef = React.useRef<(() => void) | null>(null);
  const [confirm, setConfirm] = React.useState<PendingConfirm | null>(null);
  const [toast, setToast] = React.useState<string | null>(null);
  const toastTimerRef = React.useRef<number | null>(null);

  const showToast = (message: string): void => {
    setToast(message);
    if (typeof window === 'undefined') return;
    if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => {
      setToast(null);
      toastTimerRef.current = null;
    }, 2600);
  };

  React.useEffect(
    () => () => {
      if (typeof window !== 'undefined' && toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
      resizeCleanupRef.current?.();
      resizeCleanupRef.current = null;
    },
    []
  );

  /**
   * Desktop shortcuts for the two rails.
   *
   * Uses `Cmd/Ctrl+Alt+B/J` so it never collides with DSH's own `Cmd/Ctrl+B` left-sidebar
   * toggle, tmux's `Ctrl+B` prefix, `Ctrl+J` newline, or rich-text bold inside inputs.
   */
  React.useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const onKey = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.shiftKey || !event.altKey) return;
      if (!(event.metaKey || event.ctrlKey)) return;
      const key = String(event.key).toLowerCase();
      if (key !== 'b' && key !== 'j') return;
      if (typeof document !== 'undefined' && document.querySelector('.att-overlay') !== null) return;
      const target = event.target as HTMLElement | null;
      if (
        target !== null &&
        typeof target.closest === 'function' &&
        (target.closest('.xterm, input, textarea, select, [contenteditable], [role="textbox"]') !== null ||
          target.isContentEditable)
      ) {
        return;
      }
      event.preventDefault();
      if (key === 'b') toggleLeftCollapsed();
      else toggleRightCollapsed();
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
    };
    // The toggles read `layoutRef`, so the listener can bind once.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Measure grid width so resizable rails always respect a readable centre minimum width
  React.useEffect(() => {
    const node = gridRef.current;
    if (node === null || typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect?.width;
      if (typeof width === 'number' && width > 0) setContainerWidth(width);
    });
    observer.observe(node);
    return () => {
      observer.disconnect();
    };
  }, []);

  const commitLayout = (next: WorkbenchLayoutState): void => {
    setLayout(next);
    saveWorkbenchLayout(next);
  };

  const toggleLeftCollapsed = (): void => {
    commitLayout({ ...layoutRef.current, leftCollapsed: !layoutRef.current.leftCollapsed });
  };

  const toggleRightCollapsed = (): void => {
    commitLayout({ ...layoutRef.current, rightCollapsed: !layoutRef.current.rightCollapsed });
  };

  const startResize = (side: 'left' | 'right', clientX: number): void => {
    if (typeof window === 'undefined') return;
    resizeCleanupRef.current?.();
    const drawn = resolveGridColumns(layoutRef.current, containerWidthRef.current);
    const startWidth = side === 'left' ? drawn.left : drawn.right;
    setResizingSide(side);
    const onMove = (moveEvent: PointerEvent): void => {
      const delta = moveEvent.clientX - clientX;
      const total = containerWidthRef.current;
      // The *drawn* width of the opposite rail, not the stored preference: a shrunken container
      // can render a narrower rail than the one persisted, and reserving the larger number would
      // stop this drag short of the width actually available.
      const now = resolveGridColumns(layoutRef.current, total);
      const opposite = side === 'left' ? now.right : now.left;
      const nextWidth =
        side === 'left'
          ? clampLeftWidth(startWidth + delta, total, opposite)
          : clampRightWidth(startWidth - delta, total, opposite);
      setLayout((prev) => (side === 'left' ? { ...prev, leftWidth: nextWidth } : { ...prev, rightWidth: nextWidth }));
    };
    const cleanup = (): void => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      if (resizeCleanupRef.current === cleanup) {
        resizeCleanupRef.current = null;
      }
    };
    const onUp = (): void => {
      cleanup();
      setResizingSide(null);
      saveWorkbenchLayout(layoutRef.current);
    };
    resizeCleanupRef.current = cleanup;
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  };

  const onResizerKeyDown = (side: 'left' | 'right', event: { key?: string; preventDefault?: () => void }): void => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault?.();
    const step = event.key === 'ArrowLeft' ? -16 : 16;
    const total = containerWidthRef.current;
    const drawn = resolveGridColumns(layoutRef.current, total);
    if (side === 'left') {
      commitLayout({
        ...layoutRef.current,
        leftWidth: clampLeftWidth(drawn.left + step, total, drawn.right)
      });
    } else {
      commitLayout({
        ...layoutRef.current,
        rightWidth: clampRightWidth(drawn.right - step, total, drawn.left)
      });
    }
  };

  const requestConfirm = (
    request: Omit<ConfirmDialogProps, 't' | 'onConfirm' | 'onClose'>
  ): Promise<boolean> => new Promise<boolean>((resolve) => setConfirm({ request, resolve }));

  const answerConfirm = (answer: boolean): void => {
    const pending = confirm;
    if (pending === null) return;
    setConfirm(null);
    pending.resolve(answer);
  };

  const handleCloseTab = (tab: WorkspaceTab): void => {
    if (!isTabDirty(tab.id)) {
      clearTabState(tab.id);
      props.closeTab(tab.id);
      return;
    }
    const name = tab.kind === 'file' ? (tab.filePath ?? '') : (tab.formServerLabel || t('workspace.newAsset'));
    const message =
      tab.kind === 'file'
        ? t('workspace.fileCloseConfirm', { name })
        : t('form.discardConfirm');
    const confirmLabel = tab.kind === 'file' ? t('sftp.discard') : t('form.discard');
    void (async () => {
      const discard = await requestConfirm({
        title: t('dialog.confirmDiscardTitle'),
        message,
        confirmLabel,
        danger: true
      });
      if (!discard) return;
      clearTabState(tab.id);
      props.closeTab(tab.id);
    })();
  };

  const active = activeWorkspaceTab(snapshot);
  const visibleTabs = snapshot.tabs.filter((tab) => tab.kind !== 'assets');

  // Ordinals only matter when one server has more than one live terminal.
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

  const openNewServerTab = (): void => {
    props.openAssetFormTab?.({});
  };

  const openEditServerTab = (server: ServerView): void => {
    props.openAssetFormTab?.({ serverId: text(server.id), serverLabel: text(server.label) });
  };

  const renderChatSlot =
    props.renderSlot === undefined
      ? undefined
      : () =>
          props.renderSlot?.('at-terminal.chat', {
            onWorkspaceSelected: () => props.chatSessionActions?.createSession()
          });

  // The Agent rail names the server the workbench is currently pointed at: the active tab's
  // server when it has one, otherwise the rail's selection.
  const activeServerId =
    active.kind === 'session'
      ? active.serverId ?? ''
      : active.kind === 'file'
        ? active.serverId ?? ''
        : active.kind === 'asset-form'
          ? active.formServerId ?? ''
          : active.kind === 'monitor'
            ? active.monitorServerId ?? ''
            : '';
  const chatTargetId = activeServerId !== '' ? activeServerId : snapshot.selectedServerId;
  const chatTargetServer = servers.find((server) => text(server.id) === chatTargetId);
  const chatTargetLabel =
    chatTargetServer !== undefined
      ? text(chatTargetServer.label)
      : active.kind === 'file' && active.serverLabel !== undefined
        ? active.serverLabel
        : active.kind === 'asset-form' && active.formServerLabel !== undefined
          ? active.formServerLabel
          : chatTargetId;

  const effective = resolveGridColumns(layout, containerWidth);
  const gridTracks: string[] = [];
  if (layout.leftCollapsed) gridTracks.push('24px');
  if (!layout.leftCollapsed) gridTracks.push(`${effective.left}px`, '5px');
  gridTracks.push('minmax(0, 1fr)');
  if (!layout.rightCollapsed) gridTracks.push('5px', `${effective.right}px`);
  if (layout.rightCollapsed) gridTracks.push('24px');

  return h(
    'section',
    {
      className: `att-root att-workspace-root${resizingSide !== null ? ' is-resizing' : ''}`,
      'data-at-terminal-workspace': ''
    },
    h(
      'header',
      { className: 'att-workspace-logo' },
      h('span', { className: 'att-workspace-logo-mark', 'aria-hidden': 'true' }, brandMarkRegular({ size: 32 })),
      h('span', { className: 'att-workspace-logo-title' }, t('type.label')),
      h('span', { className: 'att-workspace-logo-sub' }, t('workspace.subtitle')),
      h('span', { className: 'att-workspace-logo-spacer' }),
    ),
    h(
      'div',
      {
        className: 'att-workspace-grid',
        ref: gridRef,
        style: { gridTemplateColumns: gridTracks.join(' ') }
      },
      layout.leftCollapsed
        ? h(
            'button',
            {
              type: 'button',
              className: 'att-rail-restore att-rail-restore-left',
              title: `${t('workspace.toggleLeftShow')} (${primaryModifierLabel()}+Alt+B)`,
              'aria-label': t('workspace.toggleLeftShow'),
              onClick: toggleLeftCollapsed,
              'data-at-terminal-action': 'toggle-left-rail'
            },
            panelLeftRegular({ size: 15 })
          )
        : h(AtTerminalAssetRail, {
            t,
            selectedServerId: snapshot.selectedServerId,
            catalogRevision,
            onCatalogChanged: () => setCatalogRevision((value) => value + 1),
            onSelect: (id: string) => props.selectServer(id),
            onOpenSession: openSession,
            onSelectTab: (id: string) => props.selectTab(id),
            onCloseTab: (id: string) => props.closeTab(id),
            activeTabId: snapshot.activeTabId,
            sessionTabs: visibleTabs,
            onNewServer: openNewServerTab,
            onEditServer: openEditServerTab,
            onRemovedServer: (id: string) => {
              props.closeTabsForAsset?.(id);
              setCatalogRevision((value) => value + 1);
            },
            onOpenMonitor: (serverId?: string) => {
              void props.openMonitorTab({ target: 'hardware', serverId });
            },
            onCollapse: toggleLeftCollapsed,
            contextMenus: props.contextMenus,
            useContextMenu: props.useContextMenu as never,
            fileActions: props.fileActions
          }),
      layout.leftCollapsed
        ? null
        : h('div', {
            role: 'separator',
            'aria-orientation': 'vertical',
            'aria-label': t('workspace.resizerLeft'),
            title: t('workspace.resizerLeft'),
            tabIndex: 0,
            className: `att-resizer${resizingSide === 'left' ? ' is-active' : ''}`,
            'data-at-terminal-resizer': 'left',
            onPointerDown: (event: { clientX: number; preventDefault?: () => void }) => {
              event.preventDefault?.();
              startResize('left', event.clientX);
            },
            onDoubleClick: () => commitLayout({ ...layoutRef.current, leftWidth: DEFAULT_LEFT_WIDTH }),
            onKeyDown: (event: { key?: string; preventDefault?: () => void }) => onResizerKeyDown('left', event)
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
              onClose: () => handleCloseTab(tab)
            })
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'att-terminal-tab-add',
              title: t('workspace.newTerminal'),
              'aria-label': t('workspace.newTerminal'),
              disabled: snapshot.selectedServerId === '',
              onClick: () => {
                if (snapshot.selectedServerId !== '') openSession(snapshot.selectedServerId);
              }
            },
            plusRegular({ size: 13 })
          )
        ),
        active.kind === 'assets'
          ? h(AtTerminalAssetDetail, {
              t,
              selectedServerId: snapshot.selectedServerId,
              catalogRevision,
              sessionTabs: visibleTabs,
              onConnect: openSession,
              onSelectTab: (id: string) => props.selectTab(id),
              onEditServer: openEditServerTab,
              onNewServer: openNewServerTab,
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
                openFileTab: props.openFileTab,
                contextMenus: props.contextMenus,
                useContextMenu: props.useContextMenu,
                fileActions: props.fileActions
              })
            : active.kind === 'file'
              ? h(AtTerminalFileTabBody, {
                  key: active.id,
                  t,
                  tabKey: active.id,
                  sessionId: active.sessionId ?? '',
                  hostTerminalId: active.hostTerminalId ?? '',
                  serverId: active.serverId ?? '',
                  serverLabel: active.serverLabel ?? '',
                  filePath: active.filePath ?? '',
                  initialMode: active.fileMode ?? 'view',
                  onModeChange: (mode: 'view' | 'edit') => props.updateFileTab?.(active.id, { mode }),
                  onCloseTab: () => props.closeTab(active.id),
                  fileActions: props.fileActions
                })
              : active.kind === 'asset-form'
                ? h(AtTerminalAssetFormBody, {
                    key: active.id,
                    t,
                    tabKey: active.id,
                    serverId: active.formServerId ?? '',
                    catalogRevision,
                    onSaved: (savedServerId: string, label: string) => {
                      setCatalogRevision((value) => value + 1);
                      if (savedServerId !== '') props.selectServer(savedServerId);
                      props.closeTab(active.id);
                      showToast(t('form.saved', { label }));
                    },
                    onCancel: () => props.closeTab(active.id)
                  })
                : h(AtTerminalMonitorBody, {
                    key: active.id,
                    t,
                    initialTarget: active.target,
                    initialServerId: active.monitorServerId,
                    hud: props.hud
                  })
      ),
      layout.rightCollapsed
        ? h(
            'button',
            {
              type: 'button',
              className: 'att-rail-restore att-rail-restore-right',
              title: `${t('workspace.toggleRightShow')} (${primaryModifierLabel()}+Alt+J)`,
              'aria-label': t('workspace.toggleRightShow'),
              onClick: toggleRightCollapsed,
              'data-at-terminal-action': 'toggle-right-rail'
            },
            panelRightRegular({ size: 15 })
          )
        : h('div', {
            role: 'separator',
            'aria-orientation': 'vertical',
            'aria-label': t('workspace.resizerRight'),
            title: t('workspace.resizerRight'),
            tabIndex: 0,
            className: `att-resizer${resizingSide === 'right' ? ' is-active' : ''}`,
            'data-at-terminal-resizer': 'right',
            onPointerDown: (event: { clientX: number; preventDefault?: () => void }) => {
              event.preventDefault?.();
              startResize('right', event.clientX);
            },
            onDoubleClick: () => commitLayout({ ...layoutRef.current, rightWidth: DEFAULT_RIGHT_WIDTH }),
            onKeyDown: (event: { key?: string; preventDefault?: () => void }) => onResizerKeyDown('right', event)
          }),
      layout.rightCollapsed
        ? null
        : h(AtTerminalChatRail, {
            t,
            status: chat.status,
            targetLabel: chatTargetLabel,
            session: chat.reference,
            agentPreset: chat.agentPreset,
            sessions: chat.sessions,
            activeSessionId: chat.sessionId,
            onSelectSession: (id: string) => props.chatSessionActions?.selectSession(id),
            onNewSession: props.chatSessionActions === undefined ? undefined : () => props.chatSessionActions?.createSession(),
            onCollapse: toggleRightCollapsed,
            SessionProvider: props.SessionProvider,
            renderChatSlot
          })
    ),
    toast !== null
      ? h(
          'div',
          { className: 'att-workspace-toast', role: 'status', 'data-at-terminal-toast': '' },
          h('span', { className: 'att-workspace-toast-copy' }, toast),
          h(
            'button',
            {
              type: 'button',
              className: 'att-workspace-toast-close',
              'aria-label': t('dialog.close'),
              title: t('dialog.close'),
              onClick: () => setToast(null)
            },
            '×'
          )
        )
      : null,
    confirm !== null
      ? renderConfirmDialog({
          t,
          ...confirm.request,
          onConfirm: () => answerConfirm(true),
          onClose: () => answerConfirm(false)
        })
      : null
  );
}
