/**
 * Centre canvas shown when the asset rail has a selected server but no terminal tab is active.
 *
 * This replaces the old "asset page as a full-width list": the list now lives in the rail, so the
 * centre can answer the useful question — what is this server and what can I do with it next.
 */

import React, { type ReactElement } from 'react';

import { useHostRead } from '../body';
import { authLabel, count, serverViews, text, type ServerView, type Translate } from '../models';
import { h, type El } from './shared';

export interface AtTerminalAssetDetailProps extends Record<string, unknown> {
  t: Translate;
  selectedServerId: string;
  onConnect: (serverId: string) => void;
  onManage: () => void;
  onOpenMonitor?: (serverId: string) => void;
}

interface ServerListResult {
  servers?: unknown;
}

function DetailCard(props: { t: Translate; server: ServerView; onConnect: () => void; onManage: () => void; onOpenMonitor?: () => void }): El {
  const { t, server } = props;
  return h(
    'div',
    { className: 'att-asset-detail-card', 'data-at-terminal-server-detail': text(server.id) },
    h('div', { className: 'att-asset-detail-eyebrow' }, t('detail.eyebrow')),
    h('div', { className: 'att-asset-detail-title' }, text(server.label), h('span', { className: 'att-rail-auth' }, authLabel(t, server.authType))),
    h('div', { className: 'att-asset-detail-address' }, `${text(server.username)}@${text(server.host)}:${count(server.port)}`),
    h('div', { className: 'att-asset-detail-meta' },
      h('span', null, t('detail.group', { group: text(server.group) || t('servers.ungrouped') })),
      h('span', null, server.connected === true ? t('detail.connected') : t('detail.disconnected'))
    ),
    h('p', { className: 'att-asset-detail-copy' }, t('detail.copy')),
    h('div', { className: 'att-asset-detail-actions' },
      h('button', { type: 'button', className: 'att-btn primary', 'data-at-terminal-action': 'detail-connect', onClick: props.onConnect }, t('detail.connect')),
      h('button', { type: 'button', className: 'att-btn', 'data-at-terminal-action': 'detail-manage', onClick: props.onManage }, t('detail.manage')),
      props.onOpenMonitor !== undefined
        ? h('button', { type: 'button', className: 'att-btn', 'data-at-terminal-action': 'detail-monitor', onClick: props.onOpenMonitor }, t('monitor.title'))
        : null
    )
  );
}

/** Centre details for the selected server. */
export function AtTerminalAssetDetail(props: AtTerminalAssetDetailProps): ReactElement {
  const { t } = props;
  const state = useHostRead<ServerListResult>('servers.list', 0);
  const servers = state.kind === 'ok' ? serverViews(state.result) : [];
  const selected = servers.find((server) => text(server.id) === props.selectedServerId);

  return h(
    'section',
    { className: 'att-asset-detail', 'data-at-terminal-asset-detail': '' },
    state.kind === 'failed'
      ? h('div', { className: 'att-banner', role: 'alert' }, t('error.title'), ' · ', state.code)
      : servers.length === 0 && state.kind === 'ok'
        ? h('div', { className: 'att-asset-detail-empty' },
            h('div', { className: 'att-asset-detail-eyebrow' }, t('detail.eyebrow')),
            h('h2', null, t('detail.noServers')),
            h('p', null, t('detail.noServersCopy')),
            h('button', { type: 'button', className: 'att-btn primary', onClick: props.onManage }, t('rail.add'))
          )
        : selected === undefined
          ? h('div', { className: 'att-asset-detail-empty' },
              h('div', { className: 'att-asset-detail-eyebrow' }, t('detail.eyebrow')),
              h('h2', null, t('detail.pick')),
              h('p', null, t('detail.pickCopy'))
            )
          : h(DetailCard, {
              t,
              server: selected,
              onConnect: () => props.onConnect(text(selected.id)),
              onManage: props.onManage,
              onOpenMonitor: props.onOpenMonitor === undefined ? undefined : () => props.onOpenMonitor?.(text(selected.id))
            })
  );
}
