/**
 * Persistent asset rail: full server asset manager docked left of the workbench.
 *
 * Replaces the old fullscreen asset-manager overlay: search, grouped collapsible list,
 * toolbar actions (new, import, export, refresh), row hover quick actions, host/local
 * right-click context menu (connect, monitor, edit in centre tab, copy address, delete
 * with confirm dialog), and import/export modal flows all live here.
 */

import React, { type ReactElement } from 'react';

import { callRpc, postDiagnostic } from '../channel';
import { fileActionsFrom, useHostRead, type FileActionsService } from '../body';
import { moveRowFocus } from '../listNav';
import {
  SERVER_MENU_TARGET,
  setServerMenuBuilder,
  useMenuFocus,
  type ContextMenuService,
  type GetTriggerProps,
  type MenuAction,
  type MenuTarget
} from '../menuFocus';
import {
  asFailure,
  authLabel,
  count,
  groupServers,
  rpcError,
  saveDownload,
  serverViews,
  text,
  type ServerView,
  type Translate
} from '../models';
import type { WorkspaceTab } from '../workspace';
import {
  chevronDownRegular,
  chevronRightRegular,
  closeRegular,
  exportRegular,
  gaugeRegular,
  importRegular,
  overflowRegular,
  panelLeftRegular,
  plusRegular,
  refreshRegular,
  searchRegular,
  serverRegular,
  terminalRegular
} from '../icons';
import {
  renderConfirmDialog,
  renderExportDialog,
  renderImportDialog,
  type ConfirmDialogProps,
  type ExportDone,
  type ExportFailed,
  type ExportState,
  type ImportDone,
  type ImportFailed,
  type ImportState,
  type ImportSummary
} from './dialogs';
import { renderFailure, h, type El } from './shared';

export interface AtTerminalAssetRailProps extends Record<string, unknown> {
  t: Translate;
  selectedServerId: string;
  catalogRevision: number;
  onCatalogChanged: () => void;
  onSelect: (serverId: string) => void;
  onOpenSession: (serverId: string) => void;
  onSelectTab: (tabId: string) => void;
  onCloseTab?: (tabId: string) => void;
  /** The centre tab currently shown, so the matching 已连接 row can announce its selection. */
  activeTabId?: string;
  sessionTabs: readonly WorkspaceTab[];
  onNewServer: () => void;
  onEditServer: (server: ServerView) => void;
  onRemovedServer?: (serverId: string) => void;
  onOpenMonitor?: (serverId?: string) => void;
  onCollapse?: () => void;
  contextMenus?: () => ContextMenuService | undefined;
  useContextMenu?: () => { getTriggerProps?: GetTriggerProps };
  fileActions?: () => FileActionsService | undefined;
}

interface ServerListResult {
  servers?: unknown;
  groups?: string[];
}

interface AssetSummary {
  servers?: number;
  passwords?: number;
  privateKeyFiles?: number;
  privateKeyDirectory?: string;
}

interface MenuState {
  x: number;
  y: number;
  server: ServerView;
}

interface PendingConfirm {
  request: Omit<ConfirmDialogProps, 't' | 'onConfirm' | 'onClose'>;
  resolve(answer: boolean): void;
}

const RAIL_MENU_TAB_KEY = 'asset-rail';

function clampMenu(position: number, size: number, limit: number): number {
  return Math.max(8, Math.min(position, Math.max(8, limit - size)));
}

function menuAnchor(event: {
  clientX?: number;
  clientY?: number;
  currentTarget?: { getBoundingClientRect?: () => { left: number; bottom: number } };
}): { clientX: number; clientY: number } {
  const rect = event.currentTarget?.getBoundingClientRect?.();
  if (rect !== undefined && (event.clientX === undefined || event.clientX === 0)) {
    return { clientX: rect.left, clientY: rect.bottom };
  }
  return { clientX: Number(event.clientX ?? 0), clientY: Number(event.clientY ?? 0) };
}

function matches(server: ServerView, query: string): boolean {
  if (query === '') return true;
  const needle = query.toLowerCase();
  return [text(server.label), text(server.host), text(server.username), text(server.group)]
    .join(' ')
    .toLowerCase()
    .includes(needle);
}

function railIconButton(
  key: string,
  label: string,
  icon: El,
  onClick: () => void,
  disabled = false,
  action = key
): El {
  return h(
    'button',
    {
      key,
      type: 'button',
      className: 'att-rail-icon',
      title: label,
      'aria-label': label,
      disabled,
      onClick,
      'data-at-terminal-action': action
    },
    icon
  );
}

/** One row in the rail's overflow menu: icon + label, full-width hit area. */
function railMenuItem(
  key: string,
  label: string,
  icon: El,
  onClick: () => void,
  disabled = false,
  action = key
): El {
  return h(
    'button',
    {
      key,
      type: 'button',
      className: 'att-rail-menu-item',
      role: 'menuitem',
      disabled,
      onClick: () => {
        onClick();
      },
      'data-at-terminal-action': action
    },
    h('span', { className: 'att-rail-menu-leading', 'aria-hidden': 'true' }, icon),
    label
  );
}

/** One row in the persistent server list. */
function RailRow(props: {
  t: Translate;
  server: ServerView;
  selected: boolean;
  roving: boolean;
  hostMenu: boolean;
  menuTarget?: (server: ServerView) => MenuTarget;
  getTriggerProps?: GetTriggerProps;
  onOpenMenu?: (target: MenuTarget, point: { x: number; y: number }) => void;
  onRowMenu: (event: { preventDefault(): void; clientX: number; clientY: number }, server: ServerView) => void;
  onSelect: () => void;
  onOpenSession: () => void;
}): El {
  const { t, server, hostMenu } = props;
  const connected = server.connected === true;
  const target = hostMenu ? props.menuTarget?.(server) ?? null : null;

  const onKeyDown = (event: {
    key?: string;
    currentTarget?: { getBoundingClientRect?: () => { left: number; bottom: number } };
    preventDefault?: () => void;
    shiftKey?: boolean;
  }): void => {
    const key = String(event?.key ?? '');
    if (key === 'Enter') {
      event.preventDefault?.();
      props.onOpenSession();
      return;
    }
    if (!hostMenu && (key === 'ContextMenu' || (key === 'F10' && event?.shiftKey === true))) {
      event.preventDefault?.();
      props.onSelect();
      props.onRowMenu({ preventDefault() {}, ...menuAnchor(event) }, server);
      return;
    }
    if (key === ' ' || key === 'Spacebar') {
      event.preventDefault?.();
      props.onSelect();
      return;
    }
    moveRowFocus(event, '[data-at-terminal-row]');
  };

  const handlers: Record<string, unknown> = {
    tabIndex: props.roving ? 0 : -1,
    onClick: props.onSelect,
    onDoubleClick: props.onOpenSession,
    onKeyDown
  };
  if (!hostMenu) {
    handlers.onContextMenu = (event: { preventDefault(): void; clientX: number; clientY: number }) =>
      props.onRowMenu(event, server);
  }
  const triggerProps =
    hostMenu && target !== null && props.getTriggerProps !== undefined
      ? props.getTriggerProps(target, handlers)
      : handlers;

  return h(
    'div',
    {
      className: 'att-rail-row',
      role: 'option',
      'aria-selected': props.selected,
      tabIndex: props.roving ? 0 : -1,
      'data-at-terminal-row': text(server.id),
      'data-at-terminal-rail-row': text(server.id),
      ...triggerProps
    },
    h('span', { className: `att-rail-status${connected ? ' connected' : ''}`, 'aria-hidden': 'true' }),
    h(
      'span',
      { className: 'att-rail-copy' },
      h('span', { className: 'att-rail-name' }, text(server.label)),
      h('span', { className: 'att-rail-address' }, `${text(server.username)}@${text(server.host)}:${count(server.port)}`)
    ),
    h('span', { className: 'att-rail-auth' }, authLabel(t, server.authType)),
    h(
      'span',
      { className: 'att-rail-row-actions' },
      h(
        'button',
        {
          key: 'connect',
          type: 'button',
          className: 'att-row-action',
          title: t('servers.connect'),
          'aria-label': `${t('servers.connect')} ${text(server.label)}`,
          tabIndex: -1,
          onClick: (event: { stopPropagation(): void }) => {
            event.stopPropagation();
            props.onOpenSession();
          },
          'data-at-terminal-action': 'row-connect'
        },
        terminalRegular({ size: 14 })
      ),
      h(
        'button',
        {
          key: 'menu',
          type: 'button',
          className: 'att-row-action',
          title: t('servers.more'),
          'aria-label': `${t('servers.more')} ${text(server.label)}`,
          'aria-haspopup': 'menu',
          tabIndex: -1,
          onClick: (event: {
            stopPropagation(): void;
            clientX?: number;
            clientY?: number;
            currentTarget?: { getBoundingClientRect?: () => { left: number; bottom: number } };
          }) => {
            event.stopPropagation();
            props.onSelect();
            if (hostMenu && target !== null && props.onOpenMenu !== undefined) {
              const anchor = menuAnchor(event);
              props.onOpenMenu(target, { x: anchor.clientX, y: anchor.clientY });
            } else {
              props.onRowMenu({ preventDefault() {}, ...menuAnchor(event) }, server);
            }
          },
          'data-at-terminal-action': 'row-menu'
        },
        overflowRegular({ size: 14 })
      )
    )
  );
}

/** The rail. Owns the server catalog, search, context menu, import/export, and delete flows. */
export function AtTerminalAssetRail(props: AtTerminalAssetRailProps): ReactElement {
  const { t } = props;
  const [query, setQuery] = React.useState('');
  const [localRevision, setLocalRevision] = React.useState(0);
  const revision = props.catalogRevision + localRevision;

  const state = useHostRead<ServerListResult>('servers.list', revision);
  const summaryState = useHostRead<AssetSummary>('assets.summary', revision);
  const servers = state.kind === 'ok' ? serverViews(state.result) : [];

  const [expandedGroups, setExpandedGroups] = React.useState<string[]>([]);
  const [connectedCollapsed, setConnectedCollapsed] = React.useState(false);
  const [menu, setMenu] = React.useState<MenuState | null>(null);
  const [confirm, setConfirm] = React.useState<PendingConfirm | null>(null);
  const [removal, setRemoval] = React.useState<
    | { kind: 'idle' }
    | { kind: 'pending' }
    | { kind: 'ok'; label: string; removed: boolean }
    | { kind: 'failed'; code: string; message: string }
  >({ kind: 'idle' });

  // Import/export dialogs
  const [dialog, setDialog] = React.useState<'none' | 'import' | 'export'>('none');
  const [headMenuOpen, setHeadMenuOpen] = React.useState(false);
  const [toast, setToast] = React.useState<string | null>(null);
  const toastTimerRef = React.useRef<number | null>(null);
  const [includePasswords, setIncludePasswords] = React.useState(false);
  const [includePrivateKeys, setIncludePrivateKeys] = React.useState(false);
  const [exportPassword, setExportPassword] = React.useState('');
  const [exportState, setExportState] = React.useState<ExportState | ExportDone | ExportFailed>({ kind: 'idle' });

  const [importFileName, setImportFileName] = React.useState<string | null>(null);
  const [importPassword, setImportPassword] = React.useState('');
  const [importStrategy, setImportStrategy] = React.useState('skip');
  const [importState, setImportState] = React.useState<ImportState | ImportDone | ImportFailed>({ kind: 'idle' });
  const importReadRef = React.useRef<(() => Promise<string>) | null>(null);

  // Host context menu probing
  const contextMenuValue = props.contextMenus;
  const contextMenus =
    typeof contextMenuValue === 'function'
      ? (contextMenuValue as () => ContextMenuService | undefined)()
      : contextMenuValue !== null && typeof contextMenuValue === 'object'
        ? (contextMenuValue as ContextMenuService)
        : undefined;
  const useContextMenu = props.useContextMenu;
  const getTriggerProps =
    contextMenus !== undefined && typeof useContextMenu === 'function'
      ? useContextMenu().getTriggerProps
      : undefined;
  const hostMenu = contextMenus !== undefined && typeof getTriggerProps === 'function';

  const menuFocus = useMenuFocus(menu !== null, () => setMenu(null));

  const requestConfirm = (
    request: Omit<ConfirmDialogProps, 't' | 'onConfirm' | 'onClose'>
  ): Promise<boolean> => new Promise<boolean>((resolve) => setConfirm({ request, resolve }));

  const answerConfirm = (answer: boolean): void => {
    const pending = confirm;
    if (pending === null) return;
    setConfirm(null);
    pending.resolve(answer);
  };

  const showToast = (message: string): void => {
    setToast(message);
    if (typeof window === 'undefined') return;
    if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => {
      setToast(null);
      toastTimerRef.current = null;
    }, 2500);
  };

  React.useEffect(
    () => () => {
      if (typeof window !== 'undefined' && toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
    },
    []
  );

  // Drop the header's ⋯ menu on an outside press or Escape: a menu that can only be closed by
  // pressing its trigger again is a trap once the pointer has moved on.
  React.useEffect(() => {
    if (!headMenuOpen || typeof document === 'undefined') return undefined;
    const onDown = (event: { target?: unknown }): void => {
      const target = event.target as Element | null;
      if (target !== null && typeof target.closest === 'function' && target.closest('.att-rail-head') !== null) return;
      setHeadMenuOpen(false);
    };
    document.addEventListener('pointerdown', onDown);
    return () => document.removeEventListener('pointerdown', onDown);
  }, [headMenuOpen]);

  const refreshAll = (): void => {
    setLocalRevision((value) => value + 1);
    props.onCatalogChanged();
  };

  async function saveExportEnvelope(filename: string, envelope: unknown): Promise<string | null> {
    const fileActions = fileActionsFrom(props);
    if (fileActions === undefined) {
      saveDownload(filename, envelope);
      return filename;
    }
    const content = typeof envelope === 'string' ? envelope : JSON.stringify(envelope, null, 2);
    try {
      const result = await fileActions.save(
        {
          read: async () => new Blob([content], { type: 'application/json' }),
          name: filename,
          mediaType: 'application/json'
        },
        'download'
      );
      if (result.status === 'cancelled') return null;
      return result.status === 'saved' && result.path !== '' ? result.path : filename;
    } catch (error) {
      postDiagnostic(
        'warn',
        `fileActions.save failed; falling back to saveDownload: ${String((error as Error)?.message ?? error)}`,
        'export',
        null,
        null
      );
      saveDownload(filename, envelope);
      return filename;
    }
  }

  function runExport(): void {
    if (exportState.kind === 'pending') return;
    if (exportPassword === '') {
      setExportState({ kind: 'failed', ...asFailure(rpcError('bad-params', t('export.needPassword'))) });
      return;
    }
    setExportState({ kind: 'pending' });
    callRpc('assets.export', {
      includePasswords,
      includePrivateKeys,
      packagePassword: exportPassword
    }).then(
      async (result) => {
        const payload = (result ?? {}) as { filename?: unknown; omissions?: unknown; envelope?: unknown };
        const filename = text(payload.filename) || 'at-terminal-assets.at-terminal-assets';
        try {
          const shownName = await saveExportEnvelope(filename, payload.envelope);
          if (shownName === null) {
            setExportState({ kind: 'idle' });
            return;
          }
          setExportState({ kind: 'ok', filename: shownName, omissions: count(payload.omissions) });
        } catch (error) {
          setExportState({ kind: 'failed', ...asFailure(error) });
        }
      },
      (error: unknown) => setExportState({ kind: 'failed', ...asFailure(error) })
    );
  }

  function runImport(): void {
    if (importState.kind === 'pending') return;
    const read = importReadRef.current;
    if (read === null) {
      setImportState({ kind: 'failed', ...asFailure(rpcError('bad-params', t('import.needFile'))) });
      return;
    }
    if (importPassword === '') {
      setImportState({ kind: 'failed', ...asFailure(rpcError('bad-params', t('import.needPassword'))) });
      return;
    }
    setImportState({ kind: 'pending' });
    read()
      .then((envelope) =>
        callRpc('assets.import', { envelope, packagePassword: importPassword, strategy: importStrategy })
      )
      .then(
        (result) => {
          const payload = (result ?? {}) as { summary?: ImportSummary };
          setImportState({ kind: 'ok', summary: payload.summary ?? {} });
          refreshAll();
        },
        (error: unknown) => setImportState({ kind: 'failed', ...asFailure(error) })
      );
  }

  function copyAddress(server: ServerView): void {
    setMenu(null);
    const target = `${text(server.username)}@${text(server.host)}:${count(server.port)}`;
    const write = typeof navigator !== 'undefined' ? navigator.clipboard?.writeText(target) : undefined;
    if (write !== undefined) void write.catch(() => undefined);
    showToast(t('menu.copied', { target }));
  }

  function runRemove(server: ServerView): void {
    setMenu(null);
    void (async () => {
      const confirmed = await requestConfirm({
        title: t('dialog.confirmRemoveTitle'),
        message: t('servers.removeConfirm', { label: text(server.label) }),
        confirmLabel: t('menu.remove'),
        danger: true
      });
      if (!confirmed) return;
      setRemoval({ kind: 'pending' });
      callRpc('servers.remove', { id: text(server.id) }).then(
        (result) => {
          const payload = (result ?? {}) as { removed?: unknown };
          const id = text(server.id);
          setRemoval({ kind: 'ok', label: text(server.label), removed: payload.removed !== false });
          showToast(
            payload.removed === false
              ? t('servers.removeMissing')
              : t('servers.removed', { label: text(server.label) })
          );
          props.onRemovedServer?.(id);
          refreshAll();
        },
        (error: unknown) => setRemoval({ kind: 'failed', ...asFailure(error) })
      );
    })();
  }

  function serverMenuActions(value: Record<string, unknown>): MenuAction[] {
    const serverId = text(value.serverId);
    const server = servers.find((entry) => text(entry.id) === serverId);
    if (server === undefined) return [];
    const actions: MenuAction[] = [
      {
        id: 'connect',
        label: t('menu.connect'),
        run: () => props.onOpenSession(serverId)
      }
    ];
    if (props.onOpenMonitor !== undefined) {
      actions.push({
        id: 'monitor',
        label: t('monitor.title'),
        run: () => props.onOpenMonitor?.(serverId)
      });
    }
    actions.push(
      { id: 'edit', label: t('menu.edit'), run: () => props.onEditServer(server) },
      { id: 'copy', label: t('menu.copy'), run: () => copyAddress(server) },
      { id: 'remove', label: t('menu.remove'), run: () => runRemove(server), danger: true }
    );
    return actions;
  }

  React.useEffect(() => {
    if (!hostMenu) return undefined;
    return setServerMenuBuilder(RAIL_MENU_TAB_KEY, serverMenuActions);
  });

  const visible = servers.filter((server) => matches(server, query));
  const groups = groupServers(visible);
  const connected = servers.filter((server) => server.connected === true).length;
  const sessionTabs = props.sessionTabs.filter((tab) => tab.kind === 'session');
  const connectedRows = sessionTabs
    .filter((tab) => {
      const server = servers.find((entry) => text(entry.id) === tab.serverId);
      return server === undefined || matches(server, query);
    })
    .map((tab) => {
    const server = servers.find((entry) => text(entry.id) === tab.serverId);
    return {
      tab,
      label: server?.label === undefined ? tab.serverId ?? '' : text(server.label),
      address: server === undefined
        ? tab.serverId ?? ''
        : `${text(server.username)}@${text(server.host)}:${count(server.port)}`,
      ordinal: sessionTabs.filter((candidate) => candidate.serverId === tab.serverId).findIndex((candidate) => candidate.id === tab.id) + 1,
      auth: server === undefined ? '' : authLabel(t, server.authType)
    };
  });

  const selectedOnScreen = visible.some((server) => text(server.id) === props.selectedServerId);
  const rovingId = selectedOnScreen ? props.selectedServerId : text(visible[0]?.id ?? '');
  const busy = exportState.kind === 'pending' || importState.kind === 'pending' || removal.kind === 'pending';

  const searchActive = query.trim() !== '';
  const summaryDetail =
    summaryState.kind === 'ok'
      ? [
          t('summary.servers', { count: count(summaryState.result.servers) }),
          t('summary.passwords', { count: count(summaryState.result.passwords) }),
          t('summary.privateKeys', { count: count(summaryState.result.privateKeyFiles) })
        ].join(' · ')
      : '';

  return h(
    'aside',
    { className: 'att-asset-rail', 'data-at-terminal-asset-rail': '' },
    h(
      'header',
      {
        className: 'att-rail-head',
        onKeyDown: (event: { key?: string; preventDefault?: () => void }) => {
          if (event.key !== 'Escape' || !headMenuOpen) return;
          event.preventDefault?.();
          setHeadMenuOpen(false);
        }
      },
      h(
        'div',
        { className: 'att-rail-title-row' },
        h('span', { className: 'att-rail-title' }, t('servers.title')),
        h('span', { className: 'att-rail-count-pill' }, String(servers.length)),
        h(
          'div',
          { className: 'att-rail-head-actions' },
          railIconButton('new-server', t('toolbar.new'), plusRegular({ size: 14 }), props.onNewServer, busy),
          h(
            'button',
            {
              type: 'button',
              className: 'att-rail-icon',
              title: t('menu.more'),
              'aria-label': t('menu.more'),
              'aria-haspopup': 'menu',
              'aria-expanded': headMenuOpen,
              disabled: busy,
              onClick: () => setHeadMenuOpen((value) => !value),
              'data-at-terminal-action': 'rail-more'
            },
            overflowRegular({ size: 14 })
          ),
          props.onCollapse === undefined
            ? null
            : railIconButton(
                'collapse-left',
                t('workspace.toggleLeftHide'),
                panelLeftRegular({ size: 14 }),
                props.onCollapse,
                false,
                'rail-collapse-left'
              )
        )
      ),
      h(
        'div',
        { className: 'att-rail-head-menu', role: 'menu', 'aria-label': t('menu.more'), hidden: !headMenuOpen },
        railMenuItem(
          'import',
          t('toolbar.import'),
          importRegular({ size: 14 }),
          () => {
            setHeadMenuOpen(false);
            setImportState({ kind: 'idle' });
            setDialog('import');
          },
          busy,
          'import'
        ),
        railMenuItem(
          'export',
          t('toolbar.export'),
          exportRegular({ size: 14 }),
          () => {
            setHeadMenuOpen(false);
            setExportState({ kind: 'idle' });
            setDialog('export');
          },
          busy,
          'export'
        ),
        railMenuItem('refresh', t('rail.refresh'), refreshRegular({ size: 14 }), () => {
          setHeadMenuOpen(false);
          refreshAll();
        }, busy, 'refresh')
      ),
      h(
        'div',
        { className: 'att-rail-search-box' },
        h('span', { className: 'att-rail-search-icon', 'aria-hidden': 'true' }, searchRegular({ size: 13 })),
        h('input', {
          className: 'att-rail-search',
          type: 'search',
          value: query,
          placeholder: t('rail.search'),
          'aria-label': t('rail.search'),
          'data-at-terminal-search': 'servers',
          onChange: (event: { target?: { value?: unknown } }) => setQuery(String(event.target?.value ?? ''))
        }),
        searchActive
          ? h('span', { className: 'att-rail-search-count', 'data-at-terminal-search-count': '' }, `${visible.length}/${servers.length}`)
          : null
      )
    ),
    removal.kind === 'failed'
      ? h('div', { className: 'att-rail-notice-error' }, renderFailure(t, removal))
      : null,
    h(
      'div',
      { className: 'att-rail-scroll', role: 'listbox', 'aria-label': t('servers.title') },
      state.kind === 'pending'
        ? h('div', { className: 'att-rail-muted' }, t('servers.pending'))
        : state.kind === 'failed'
          ? h('div', { className: 'att-rail-error', role: 'alert' }, t('error.title'), ' · ', state.code)
          : h(
              'div',
              null,
              connectedRows.length > 0
                ? h(
                    'section',
                    { className: 'att-rail-group', key: 'connected' },
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'att-rail-group-head',
                        'aria-expanded': searchActive || !connectedCollapsed,
                        onClick: () => setConnectedCollapsed((prev) => !prev)
                      },
                      searchActive || !connectedCollapsed
                        ? chevronDownRegular({ size: 10, className: 'att-rail-chevron' })
                        : chevronRightRegular({ size: 10, className: 'att-rail-chevron' }),
                      h('span', null, t('rail.connected')),
                      h('span', { className: 'att-rail-group-count' }, String(connectedRows.length))
                    ),
                    ...(connectedCollapsed && !searchActive
                      ? []
                      : connectedRows.map((row) =>
                          h(
                            'div',
                            {
                              key: row.tab.id,
                              className: 'att-rail-row connected',
                              role: 'option',
                              'aria-selected': row.tab.id === props.activeTabId,
                              tabIndex: row.tab.id === props.activeTabId ? 0 : -1,
                              'data-at-terminal-rail-session': row.tab.id,
                              onClick: () => props.onSelectTab(row.tab.id)
                            },
                            h('span', { className: 'att-rail-status connected' }),
                            h(
                              'span',
                              { className: 'att-rail-copy' },
                              h('span', { className: 'att-rail-name' }, t('rail.sessionName', { name: row.label, index: row.ordinal })),
                              h('span', { className: 'att-rail-address' }, row.address)
                            ),
                            row.auth === '' ? null : h('span', { className: 'att-rail-auth' }, row.auth),
                            props.onCloseTab !== undefined
                              ? h(
                                  'span',
                                  { className: 'att-rail-row-actions' },
                                  h(
                                    'button',
                                    {
                                      type: 'button',
                                      className: 'att-row-action',
                                      title: t('workspace.closeTab', { name: row.label }),
                                      'aria-label': t('workspace.closeTab', { name: row.label }),
                                      tabIndex: -1,
                                      onClick: (event: { stopPropagation(): void }) => {
                                        event.stopPropagation();
                                        props.onCloseTab?.(row.tab.id);
                                      },
                                      'data-at-terminal-action': 'rail-session-close'
                                    },
                                    closeRegular({ size: 12 })
                                  )
                                )
                              : null
                          )
                        ))
                  )
                : null,
              groups.length === 0
                ? h(
                    'div',
                    { className: 'att-rail-empty', 'data-at-terminal-empty': query.trim() !== '' ? 'filtered' : 'none' },
                    h('div', { className: 'att-empty-icon', 'aria-hidden': 'true' }, serverRegular({ size: 22 })),
                    h('div', { className: 'att-rail-empty-title' }, query.trim() !== '' ? t('servers.noMatch') : t('rail.empty')),
                    h('div', { className: 'att-rail-empty-copy' }, query.trim() !== '' ? t('servers.noMatchHint') : t('servers.empty')),
                    query.trim() === ''
                      ? h(
                          'div',
                          { className: 'att-rail-empty-actions' },
                          h('button', { type: 'button', className: 'att-btn primary', onClick: props.onNewServer, 'data-at-terminal-action': 'empty-new' }, t('toolbar.new')),
                          h(
                            'button',
                            {
                              type: 'button',
                              className: 'att-btn',
                              onClick: () => {
                                setImportState({ kind: 'idle' });
                                setDialog('import');
                              },
                              'data-at-terminal-action': 'empty-import'
                            },
                            t('toolbar.import')
                          )
                        )
                      : null
                  )
                : groups.map((group) => {
                    const groupKey = group.name ?? '__ungrouped__';
                    // Groups start folded: the rail is a navigator, not a directory dump.
                    const isCollapsed = !searchActive && !expandedGroups.includes(groupKey);
                    return h(
                      'section',
                      { key: group.name ?? ':ungrouped', className: 'att-rail-group', 'data-at-terminal-group-wrap': group.name ?? '' },
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'att-rail-group-head',
                          'aria-expanded': !isCollapsed,
                          'data-at-terminal-group': group.name ?? '',
                          onClick: () =>
                            setExpandedGroups((prev) =>
                              prev.includes(groupKey) ? prev.filter((item) => item !== groupKey) : [...prev, groupKey]
                            )
                        },
                        isCollapsed
                          ? chevronRightRegular({ size: 10, className: 'att-rail-chevron' })
                          : chevronDownRegular({ size: 10, className: 'att-rail-chevron' }),
                        h('span', null, group.name ?? t('servers.ungrouped')),
                        h('span', { className: 'att-rail-group-count' }, String(group.servers.length))
                      ),
                      ...(isCollapsed
                        ? []
                        : group.servers.map((server) =>
                            h(RailRow, {
                              key: text(server.id),
                              t,
                              server,
                              selected: text(server.id) === props.selectedServerId,
                              roving: text(server.id) === rovingId,
                              hostMenu,
                              menuTarget: hostMenu
                                ? (entry: ServerView) => ({ kind: SERVER_MENU_TARGET, value: { tabKey: RAIL_MENU_TAB_KEY, serverId: text(entry.id) } })
                                : undefined,
                              getTriggerProps: hostMenu ? getTriggerProps : undefined,
                              onOpenMenu: hostMenu
                                ? (target: MenuTarget, point: { x: number; y: number }) => contextMenus?.open?.(target, point)
                                : undefined,
                              onRowMenu: (event: { preventDefault(): void; clientX: number; clientY: number }, entry: ServerView) => {
                                event.preventDefault();
                                props.onSelect(text(entry.id));
                                setMenu({
                                  x: clampMenu(event.clientX, 176, typeof window === 'undefined' ? 1024 : window.innerWidth),
                                  y: clampMenu(event.clientY, 176, typeof window === 'undefined' ? 768 : window.innerHeight),
                                  server: entry
                                });
                              },
                              onSelect: () => props.onSelect(text(server.id)),
                              onOpenSession: () => props.onOpenSession(text(server.id))
                            })
                          ))
                    );
                  })
            )
    ),
    h(
      'footer',
      { className: 'att-rail-foot' },
      summaryDetail !== ''
        ? h(
            'span',
            { className: 'att-rail-summary-hint', title: summaryDetail },
            `${t('summary.servers', { count: servers.length })}${connected > 0 ? ` · ${t('rail.connectedCount', { count: connected })}` : ''}`
          )
        : h('span', { className: 'att-rail-summary-hint' }, t('rail.connectedCount', { count: connected })),
      h('span', { className: 'att-rail-spacer' }),
      props.onOpenMonitor !== undefined
        ? railIconButton('rail-monitor', t('monitor.title'), gaugeRegular({ size: 14 }), () => props.onOpenMonitor?.(), false, 'rail-monitor')
        : null
    ),
    toast !== null
      ? h(
          'div',
          { className: 'att-rail-toast', role: 'status', 'data-at-terminal-rail-toast': '' },
          h('span', { className: 'att-rail-toast-copy' }, toast),
          h(
            'button',
            {
              type: 'button',
              className: 'att-rail-toast-close',
              'aria-label': t('dialog.close'),
              title: t('dialog.close'),
              onClick: () => setToast(null)
            },
            closeRegular({ size: 12 })
          )
        )
      : null,
    dialog === 'export'
      ? renderExportDialog({
          t,
          includePasswords,
          includePrivateKeys,
          password: exportPassword,
          state: exportState,
          onIncludePasswords: setIncludePasswords,
          onIncludePrivateKeys: setIncludePrivateKeys,
          onPassword: setExportPassword,
          onSubmit: runExport,
          onClose: () => setDialog('none')
        })
      : null,
    dialog === 'import'
      ? renderImportDialog({
          t,
          fileName: importFileName,
          password: importPassword,
          strategy: importStrategy,
          state: importState,
          onFile: (file, read) => {
            setImportFileName(file?.name ?? null);
            importReadRef.current = file === null ? null : read;
          },
          onPassword: setImportPassword,
          onStrategy: setImportStrategy,
          onSubmit: runImport,
          onClose: () => setDialog('none')
        })
      : null,
    confirm !== null
      ? renderConfirmDialog({
          t,
          ...confirm.request,
          onConfirm: () => answerConfirm(true),
          onClose: () => answerConfirm(false)
        })
      : null,
    menu !== null && !hostMenu
      ? h(
          'div',
          {
            key: 'menu',
            ref: menuFocus.ref,
            className: 'att-menu',
            role: 'menu',
            'aria-label': t('menu.more'),
            style: { left: `${menu.x}px`, top: `${menu.y}px` },
            'data-at-terminal-menu': text(menu.server.id),
            onClick: (event: { stopPropagation(): void }) => event.stopPropagation(),
            onKeyDown: menuFocus.onKeyDown
          },
          h(
            'button',
            {
              key: 'connect',
              type: 'button',
              className: 'att-menu-item',
              role: 'menuitem',
              tabIndex: -1,
              onClick: () => {
                const id = text(menu.server.id);
                setMenu(null);
                props.onOpenSession(id);
              },
              'data-at-terminal-action': 'menu-connect'
            },
            t('menu.connect')
          ),
          ...(props.onOpenMonitor !== undefined
            ? [
                h(
                  'button',
                  {
                    key: 'monitor',
                    type: 'button',
                    className: 'att-menu-item',
                    role: 'menuitem',
                    tabIndex: -1,
                    onClick: () => {
                      const id = text(menu.server.id);
                      setMenu(null);
                      props.onOpenMonitor?.(id);
                    },
                    'data-at-terminal-action': 'menu-monitor'
                  },
                  t('monitor.title')
                )
              ]
            : []),
          h(
            'button',
            {
              key: 'edit',
              type: 'button',
              className: 'att-menu-item',
              role: 'menuitem',
              tabIndex: -1,
              onClick: () => {
                const target = menu.server;
                setMenu(null);
                props.onEditServer(target);
              },
              'data-at-terminal-action': 'menu-edit'
            },
            t('menu.edit')
          ),
          h(
            'button',
            {
              key: 'copy',
              type: 'button',
              className: 'att-menu-item',
              role: 'menuitem',
              tabIndex: -1,
              onClick: () => copyAddress(menu.server),
              'data-at-terminal-action': 'menu-copy'
            },
            t('menu.copy')
          ),
          h(
            'button',
            {
              key: 'remove',
              type: 'button',
              className: 'att-menu-item danger',
              role: 'menuitem',
              tabIndex: -1,
              onClick: () => runRemove(menu.server),
              'data-at-terminal-action': 'menu-remove'
            },
            t('menu.remove')
          )
        )
      : null
  );
}
