/**
 * Persistent asset rail: the server navigator that sits left of the terminal canvas.
 *
 * It is deliberately a separate component from `AtTerminalBody`: the old full-page manager
 * still owns create/edit/import/export, while this rail only reflects the server catalog and
 * keeps the selected server in `workspace.ts`. Double-click still opens a session; a single
 * click selects without connecting, which is what makes the centre detail pane useful.
 */

import React, { type ReactElement } from 'react';

import { useHostRead } from '../body';
import { authLabel, count, groupServers, serverViews, text, type ServerView, type Translate } from '../models';
import type { WorkspaceTab } from '../workspace';
import { chevronDownRegular } from '../icons';
import { h, type El } from './shared';

export interface AtTerminalAssetRailProps extends Record<string, unknown> {
  t: Translate;
  selectedServerId: string;
  onSelect: (serverId: string) => void;
  onOpenSession: (serverId: string) => void;
  onSelectTab: (tabId: string) => void;
  sessionTabs: readonly WorkspaceTab[];
  onManage: () => void;
  onOpenMonitor?: () => void;
}

interface ServerListResult {
  servers?: unknown;
}

function matches(server: ServerView, query: string): boolean {
  if (query === '') return true;
  const needle = query.toLowerCase();
  return [text(server.label), text(server.host), text(server.username), text(server.group)]
    .join(' ')
    .toLowerCase()
    .includes(needle);
}

/** One row in the persistent server list. */
function RailRow(props: {
  t: Translate;
  server: ServerView;
  selected: boolean;
  onSelect: () => void;
  onOpenSession: () => void;
}): El {
  const { t, server } = props;
  const connected = server.connected === true;
  return h(
    'div',
    {
      className: 'att-rail-row',
      role: 'option',
      'aria-selected': props.selected,
      tabIndex: 0,
      'data-at-terminal-rail-row': text(server.id),
      onClick: props.onSelect,
      onDoubleClick: props.onOpenSession,
      onKeyDown: (event: { key?: string }) => {
        if (event.key === 'Enter') props.onOpenSession();
      }
    },
    h('span', { className: `att-rail-status${connected ? ' connected' : ''}`, 'aria-hidden': 'true' }),
    h(
      'span',
      { className: 'att-rail-copy' },
      h('span', { className: 'att-rail-name' }, text(server.label)),
      h('span', { className: 'att-rail-address' }, `${text(server.username)}@${text(server.host)}:${count(server.port)}`)
    ),
    h('span', { className: 'att-rail-auth' }, authLabel(t, server.authType)),
    connected ? h('span', { className: 'att-rail-count' }, '1') : null
  );
}

/** The rail. It fetches its own catalog so the centre detail can stay a pure view. */
export function AtTerminalAssetRail(props: AtTerminalAssetRailProps): ReactElement {
  const { t } = props;
  const [query, setQuery] = React.useState('');
  const [revision, setRevision] = React.useState(0);
  const state = useHostRead<ServerListResult>('servers.list', revision);
  const servers = state.kind === 'ok' ? serverViews(state.result) : [];
  const visible = servers.filter((server) => matches(server, query));
  const groups = groupServers(visible);
  const connected = servers.filter((server) => server.connected === true).length;
  const sessionTabs = props.sessionTabs.filter((tab) => tab.kind === 'session');
  const connectedRows = sessionTabs.map((tab, index) => {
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

  return h(
    'aside',
    { className: 'att-asset-rail', 'data-at-terminal-asset-rail': '' },
    h(
      'header',
      { className: 'att-rail-head' },
      h('div', { className: 'att-rail-title-row' },
        h('span', { className: 'att-rail-title' }, t('servers.title')),
        h('span', { className: 'att-rail-count-pill' }, String(servers.length)),
        connected > 0 ? h('span', { className: 'att-rail-connected-pill' }, t('rail.connectedCount', { count: connected })) : null,
        h('button', { type: 'button', className: 'att-rail-icon', title: t('rail.manage'), onClick: props.onManage }, '⋯')
      ),
      h('input', {
        className: 'att-rail-search',
        value: query,
        placeholder: t('rail.search'),
        'aria-label': t('rail.search'),
        onChange: (event: { target?: { value?: unknown } }) => setQuery(String(event.target?.value ?? ''))
      })
    ),
    h(
      'div',
      { className: 'att-rail-scroll', role: 'listbox', 'aria-label': t('servers.title') },
      state.kind === 'pending'
        ? h('div', { className: 'att-rail-muted' }, t('servers.pending'))
        : state.kind === 'failed'
          ? h('div', { className: 'att-rail-error', role: 'alert' }, t('error.title'), ' · ', state.code)
          : h('div', null,
              connectedRows.length > 0
                ? h('section', { className: 'att-rail-group', key: 'connected' },
                    h('div', { className: 'att-rail-group-head' }, chevronDownRegular({ size: 10, className: 'att-rail-chevron' }), h('span', null, t('rail.connected')), h('span', { className: 'att-rail-group-count' }, String(connectedRows.length))),
                    ...connectedRows.map((row) => h('div', {
                      key: row.tab.id,
                      className: 'att-rail-row connected',
                      role: 'option',
                      'aria-selected': false,
                      'data-at-terminal-rail-session': row.tab.id,
                      onClick: () => props.onSelectTab(row.tab.id)
                    },
                      h('span', { className: 'att-rail-status connected' }),
                      h('span', { className: 'att-rail-copy' },
                        h('span', { className: 'att-rail-name' }, t('rail.sessionName', { name: row.label, index: row.ordinal })),
                        h('span', { className: 'att-rail-address' }, row.address)
                      ),
                      row.auth === '' ? null : h('span', { className: 'att-rail-auth' }, row.auth)
                    ))
                  )
                : null,
              groups.length === 0
                ? h('div', { className: 'att-rail-empty' }, t('rail.empty'))
                : groups.map((group) => h('section', { key: group.name ?? ':ungrouped', className: 'att-rail-group' },
                h('div', { className: 'att-rail-group-head' }, chevronDownRegular({ size: 10, className: 'att-rail-chevron' }), h('span', null, group.name ?? t('servers.ungrouped')), h('span', { className: 'att-rail-group-count' }, String(group.servers.length))),
                ...group.servers.map((server) => h(RailRow, {
                  key: text(server.id),
                  t,
                  server,
                  selected: text(server.id) === props.selectedServerId,
                  onSelect: () => props.onSelect(text(server.id)),
                  onOpenSession: () => props.onOpenSession(text(server.id))
                }))
              )))
    ),
    h('footer', { className: 'att-rail-foot' },
      h('button', { type: 'button', className: 'att-rail-primary', onClick: props.onManage }, '＋ ', t('rail.add')),
      h('span', { className: 'att-rail-spacer' }),
      props.onOpenMonitor !== undefined ? h('button', { type: 'button', className: 'att-rail-icon', title: t('monitor.title'), onClick: props.onOpenMonitor }, '◉') : null,
      h('button', { type: 'button', className: 'att-rail-icon', title: t('rail.refresh'), onClick: () => setRevision((value) => value + 1) }, '↻')
    )
  );
}
