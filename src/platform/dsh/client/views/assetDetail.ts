/**
 * Centre canvas shown when the asset rail has a selected server but no terminal tab is active.
 *
 * This replaces the old "asset page as a full-width list": the list now lives in the rail, so the
 * centre can answer the useful questions — what is this server, how is it reached, and what can I
 * do with it next.
 */

import React, { type ReactElement } from 'react';

import { useHostRead } from '../body';
import { authLabel, count, serverViews, text, type ServerView, type Translate } from '../models';
import type { WorkspaceTab } from '../workspace';
import { h, type El } from './shared';

export interface AtTerminalAssetDetailProps extends Record<string, unknown> {
  t: Translate;
  selectedServerId: string;
  catalogRevision?: number;
  /** Live centre tabs, so the card can offer 切换到终端 when one is already open. */
  sessionTabs?: readonly WorkspaceTab[];
  onConnect: (serverId: string) => void;
  onSelectTab?: (tabId: string) => void;
  onEditServer: (server: ServerView) => void;
  onNewServer: () => void;
  onOpenMonitor?: (serverId: string) => void;
}

interface ServerListResult {
  servers?: unknown;
}

function trustLabel(t: Translate, value: string | undefined): string {
  if (value === 'full') return t('detail.trust.full');
  if (value === 'policy') return t('detail.trust.policy');
  return t('detail.trust.none');
}

function authDetail(t: Translate, server: ServerView): string {
  if (server.authType === 'agent') return t('detail.auth.agent');
  if (server.authType === 'privateKey') {
    const name = text(server.privateKeyFileName) || text(server.privateKeyPath).split('/').filter(Boolean).pop() || '';
    return name === '' ? t('detail.auth.privateKeyShort') : t('detail.auth.privateKey', { name });
  }
  return server.hasPassword === false ? t('detail.auth.passwordMissing') : t('detail.auth.passwordSaved');
}

function DetailCell(props: { label: string; value: string; code?: boolean }): El {
  return h(
    'div',
    { className: 'att-asset-detail-cell' },
    h('span', { className: 'att-asset-detail-label' }, props.label),
    h(
      'span',
      { className: props.code === true ? 'att-asset-detail-value is-code' : 'att-asset-detail-value', title: props.value },
      props.value
    )
  );
}

function DetailCard(props: {
  t: Translate;
  server: ServerView;
  servers: readonly ServerView[];
  activeTab?: WorkspaceTab;
  activeCount: number;
  onConnect: () => void;
  onSelectTab?: () => void;
  onManage: () => void;
  onOpenMonitor?: () => void;
}): El {
  const { t, server } = props;
  const [copied, setCopied] = React.useState(false);
  const copyTimerRef = React.useRef<number | null>(null);
  const sshCommand = `ssh ${text(server.username)}@${text(server.host)} -p ${count(server.port)}`;
  const jumpName =
    server.jumpHostId === undefined || server.jumpHostId === ''
      ? ''
      : text(props.servers.find((entry) => text(entry.id) === text(server.jumpHostId))?.label) || text(server.jumpHostId);

  React.useEffect(() => {
    if (typeof window !== 'undefined' && copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    setCopied(false);
    return () => {
      if (typeof window !== 'undefined' && copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, [server.id]);

  const copyCommand = (): void => {
    const write = typeof navigator !== 'undefined' ? navigator.clipboard?.writeText(sshCommand) : undefined;
    if (write !== undefined) void write.catch(() => undefined);
    setCopied(true);
    if (typeof window !== 'undefined') {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null;
        setCopied(false);
      }, 2000);
    }
  };

  return h(
    'div',
    { className: 'att-asset-detail-card', 'data-at-terminal-server-detail': text(server.id) },
    h('div', { className: 'att-asset-detail-eyebrow' }, t('detail.eyebrow')),
    h(
      'div',
      { className: 'att-asset-detail-title' },
      text(server.label),
      h('span', { className: 'att-rail-auth' }, authLabel(t, server.authType))
    ),
    h('div', { className: 'att-asset-detail-address' }, `${text(server.username)}@${text(server.host)}:${count(server.port)}`),
    h(
      'div',
      { className: 'att-asset-detail-grid' },
      h(DetailCell, { label: t('detail.meta.host'), value: `${text(server.username)}@${text(server.host)}:${count(server.port)}`, code: true }),
      h(DetailCell, { label: t('detail.meta.auth'), value: authDetail(t, server) }),
      h(DetailCell, {
        label: t('detail.meta.route'),
        value: jumpName === '' ? t('detail.meta.direct') : t('detail.meta.jumpVia', { name: jumpName })
      }),
      h(DetailCell, { label: t('detail.meta.encoding'), value: text(server.encoding) || 'utf-8' }),
      h(DetailCell, { label: t('detail.meta.trust'), value: trustLabel(t, server.agentCommandTrust) }),
      h(DetailCell, { label: t('detail.meta.activeTerminals'), value: String(props.activeCount) })
    ),
    h(
      'div',
      { className: 'att-asset-detail-actions' },
      props.activeTab !== undefined
        ? h(
            'button',
            {
              type: 'button',
              className: 'att-btn primary',
              'data-at-terminal-action': 'detail-switch-terminal',
              onClick: props.onSelectTab
            },
            t('detail.switchTerminal')
          )
        : h(
            'button',
            {
              type: 'button',
              className: 'att-btn primary',
              'data-at-terminal-action': 'detail-connect',
              onClick: props.onConnect
            },
            t('detail.connect')
          ),
      props.activeTab !== undefined
        ? h(
            'button',
            {
              type: 'button',
              className: 'att-btn',
              'data-at-terminal-action': 'detail-new-terminal',
              onClick: props.onConnect
            },
            t('detail.newTerminal')
          )
        : null,
      h(
        'span',
        { className: 'att-asset-detail-secondary' },
        h(
          'button',
          { type: 'button', className: 'att-btn', 'data-at-terminal-action': 'detail-manage', onClick: props.onManage },
          t('detail.manage')
        ),
        props.onOpenMonitor !== undefined
          ? h(
              'button',
              { type: 'button', className: 'att-btn', 'data-at-terminal-action': 'detail-monitor', onClick: props.onOpenMonitor },
              t('monitor.title')
            )
          : null,
        h(
          'button',
          { type: 'button', className: 'att-btn', 'data-at-terminal-action': 'detail-copy-ssh', onClick: copyCommand },
          copied ? t('detail.copied') : t('detail.copySsh')
        )
      )
    )
  );
}

/** Centre details for the selected server. */
export function AtTerminalAssetDetail(props: AtTerminalAssetDetailProps): ReactElement {
  const { t } = props;
  const state = useHostRead<ServerListResult>('servers.list', props.catalogRevision ?? 0);
  const servers = state.kind === 'ok' ? serverViews(state.result) : [];
  const selected = servers.find((server) => text(server.id) === props.selectedServerId);
  const activeTabs = (props.sessionTabs ?? []).filter(
    (tab) => tab.kind === 'session' && tab.serverId === props.selectedServerId
  );
  const activeTab = activeTabs[0];

  return h(
    'section',
    { className: 'att-asset-detail', 'data-at-terminal-asset-detail': '' },
    state.kind === 'failed'
      ? h('div', { className: 'att-banner', role: 'alert' }, t('error.title'), ' · ', state.code)
      : servers.length === 0 && state.kind === 'ok'
        ? h(
            'div',
            { className: 'att-asset-detail-empty' },
            h('div', { className: 'att-asset-detail-eyebrow' }, t('detail.eyebrow')),
            h('h2', null, t('detail.noServers')),
            h('p', null, t('detail.noServersCopy')),
            h('button', { type: 'button', className: 'att-btn primary', onClick: props.onNewServer }, t('rail.add'))
          )
        : selected === undefined
          ? h(
              'div',
              { className: 'att-asset-detail-empty' },
              h('div', { className: 'att-asset-detail-eyebrow' }, t('detail.eyebrow')),
              h('h2', null, t('detail.pick')),
              h('p', null, t('detail.pickCopy'))
            )
          : h(DetailCard, {
              t,
              server: selected,
              servers,
              activeTab,
              activeCount: activeTabs.length,
              onConnect: () => props.onConnect(text(selected.id)),
              onSelectTab: activeTab === undefined ? undefined : () => props.onSelectTab?.(activeTab.id),
              onManage: () => props.onEditServer(selected),
              onOpenMonitor:
                props.onOpenMonitor === undefined ? undefined : () => props.onOpenMonitor?.(text(selected.id))
            })
  );
}
