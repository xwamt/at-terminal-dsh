import React, { useEffect, useState } from 'react';
import type { AgentExecutionSnapshot, HardwareMetrics, ServerView, Translate } from '../models';
import { callRpc, getAgentExecutionStatusRpc, getHardwareMetricsRpc } from '../channel';
import { boltRegular, gaugeRegular, refreshRegular } from '../icons';
import { HardwareMonitorView } from './monitorHardware';
import { AgentMonitorView } from './monitorAgent';
import { h, type El } from './shared';

/** The slice of `document` visibility polling needs, narrow enough to fake in a unit test. */
export interface VisibilityDocument {
  readonly hidden: boolean;
  addEventListener(type: 'visibilitychange', listener: () => void): void;
  removeEventListener(type: 'visibilitychange', listener: () => void): void;
}

/**
 * Run `tick` every `intervalMs` **only while the page is visible**.
 *
 * A monitor poll is not a local read: each tick runs a probe on the remote host (and the HUD's
 * also fetches an agent snapshot). A background tab kept paying that cost every 3–4 seconds for
 * a screen nobody could see, so the timer is stopped on `document.hidden`, and the moment the
 * tab comes back the caller gets one immediate refresh before the cadence resumes — returning to
 * a stale panel and waiting a full interval would make the pause visible in a worse way than the
 * cost it saves.
 *
 * The first tick happens immediately, matching the old `refresh(); setInterval(...)` shape.
 * `doc` is injectable so this can be exercised without a browser; passing `null` means "no
 * document" (node-side import, SSR) and keeps the plain interval behaviour.
 *
 * Returns a disposer that clears the timer and removes the listener.
 */
export function startVisibilityAwarePolling(
  tick: () => void,
  intervalMs: number,
  doc: VisibilityDocument | null = typeof document === 'undefined' ? null : document
): () => void {
  let timer: ReturnType<typeof setInterval> | null = null;

  const stopTimer = (): void => {
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  };

  const schedule = (): void => {
    stopTimer();
    timer = setInterval(tick, intervalMs);
  };

  const onVisibilityChange = (): void => {
    if (doc?.hidden === true) {
      // Hidden: stop the clock entirely. `tick` itself is not called, so no probe is issued.
      stopTimer();
      return;
    }
    // Back in view: show current numbers now, then keep them current at the normal cadence.
    tick();
    schedule();
  };

  if (doc?.hidden !== true) {
    tick();
    schedule();
  }
  doc?.addEventListener('visibilitychange', onVisibilityChange);

  return () => {
    doc?.removeEventListener('visibilitychange', onVisibilityChange);
    stopTimer();
  };
}

/** The floating window's switch: the minimal face the monitor page needs from the HUD. */
export interface MonitorHudFace {
  isVisible(): boolean;
  subscribe(listener: (visible: boolean) => void): () => void;
  toggle(): void;
}

export interface AtTerminalMonitorBodyProps {
  t: Translate;
  /** Selected monitor page; the workspace tab supplies it. */
  initialTarget?: 'hardware' | 'agent_execution';
  /** Explicit server target; absent/empty means follow the active connection. */
  initialServerId?: string;
  /**
   * The floating window's switch, so the pane can turn it back on.
   *
   * Closing the capsule is remembered (a new connection no longer brings it back), which makes a
   * visible way to reopen it a requirement rather than a nicety: without this the only ways back
   * were a restart or asking the agent. The pane is where a user looking for the monitor already
   * is, so the switch lives in its header next to refresh.
   */
  hud?: MonitorHudFace;
}

export function AtTerminalMonitorBody(props: AtTerminalMonitorBodyProps): El {
  const { t } = props;
  const initialTarget = props.initialTarget ?? 'hardware';
  const initialServerId = props.initialServerId ?? '';

  const [activeTab, setActiveTab] = useState<'hardware' | 'agent_execution'>(initialTarget);
  const [servers, setServers] = useState<ServerView[]>([]);
  const [selectedServerId, setSelectedServerId] = useState<string>(initialServerId);
  const [metrics, setMetrics] = useState<HardwareMetrics | null>(null);
  const [snapshot, setSnapshot] = useState<AgentExecutionSnapshot | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const hasDataRef = React.useRef(false);
  hasDataRef.current = metrics !== null || snapshot !== null;
  const userSelectedRef = React.useRef(false);
  const pollGenerationRef = React.useRef(0);
  const prevServerIdRef = React.useRef(selectedServerId);

  const hud = props.hud;
  const [hudVisible, setHudVisible] = useState<boolean>(() => hud?.isVisible() ?? false);
  useEffect(() => {
    if (!hud) return;
    // Read once on mount, then follow the controller: the ✕ in the capsule and this button are two
    // handles on one state, and each has to render what the other did.
    setHudVisible(hud.isVisible());
    return hud.subscribe(setHudVisible);
  }, [hud]);

  // Load server list
  useEffect(() => {
    let unmounted = false;
    callRpc('servers.list', {})
      .then((res: any) => {
        if (!unmounted && res?.servers) {
          const list = res.servers as ServerView[];
          setServers(list);
          if (!userSelectedRef.current && initialServerId === '') {
            // Prefer a live terminal over an arbitrary configured row. `servers.list` also
            // contains background-allowed servers that are not connected; selecting one of
            // those by default would monitor a host the user never opened — the same stale
            // target the HUD had. With nothing connected the pane stays on `''`, which the
            // Host answers with the local machine reading.
            const connected = list.find((entry) => entry.connected === true);
            setSelectedServerId(connected?.id ?? '');
          }
        }
      })
      .catch(() => undefined);
    return () => {
      unmounted = true;
    };
  }, []);

  // Sync a retargeted monitor tab: the workspace store reuses one tab when the Agent opens
  // `mode:'tab'` again, so the props can change without the component remounting.
  useEffect(() => {
    if (props.initialTarget === 'hardware' || props.initialTarget === 'agent_execution') {
      setActiveTab(props.initialTarget);
    }
  }, [props.initialTarget]);

  useEffect(() => {
    if (props.initialServerId !== undefined) {
      userSelectedRef.current = false;
      setSelectedServerId(props.initialServerId);
    }
  }, [props.initialServerId]);

  // Fetch metrics and snapshot
  const refresh = async (generation = pollGenerationRef.current) => {
    if (!hasDataRef.current) {
      setLoading(true);
    }
    try {
      const [m, s] = await Promise.all([
        getHardwareMetricsRpc(selectedServerId || undefined).catch(() => null),
        getAgentExecutionStatusRpc(10).catch(() => null)
      ]);
      if (pollGenerationRef.current !== generation) return;
      if (m !== null) setMetrics(m);
      if (s !== null) setSnapshot(s);
    } finally {
      if (pollGenerationRef.current === generation) {
        setLoading(false);
      }
    }
  };

  useEffect(() => {
    const generation = pollGenerationRef.current + 1;
    pollGenerationRef.current = generation;
    if (prevServerIdRef.current !== selectedServerId) {
      prevServerIdRef.current = selectedServerId;
      setMetrics(null);
      setLoading(true);
    }
    // Visibility-aware instead of a bare `setInterval`: a hidden tab stops probing the host, and
    // coming back refreshes once immediately before the 3s cadence resumes.
    return startVisibilityAwarePolling(() => {
      void refresh();
    }, 3000);
  }, [selectedServerId]);

  /**
   * Arrow keys on the tab strip.
   *
   * Two tabs only, so this is a wrap-around between the pair rather than an index walk: Right
   * and Left both move to the other tab, Home/End do the same. `tabIndex` follows the selection
   * (roving), so the whole strip costs one Tab stop and the arrows are the way in — which is
   * what a `role="tablist"` promises a screen reader.
   */
  const onTabKeyDown = (e: { key: string; preventDefault: () => void }) => {
    const total = 2;
    const at = activeTab === 'hardware' ? 0 : 1;
    const next =
      e.key === 'ArrowRight'
        ? (at + 1) % total
        : e.key === 'ArrowLeft'
          ? (at + total - 1) % total
          : e.key === 'Home'
            ? 0
            : e.key === 'End'
              ? total - 1
              : null;
    if (next === null) return;
    e.preventDefault();
    setActiveTab(next === 0 ? 'hardware' : 'agent_execution');
    // Focus follows selection, or the roving tabindex and the focus ring point at different tabs.
    const el = document.getElementById(next === 0 ? 'att-monitor-tab-hardware' : 'att-monitor-tab-agent');
    if (el !== null) el.focus();
  };

  return h(
    'div',
    {
      className: 'att-monitor-container',
      role: 'region',
      'aria-label': t('monitor.title')
    },
    // Toolbar Header
    h(
      'div',
      { className: 'att-monitor-header' },
      h(
        'div',
        { className: 'att-monitor-nav', role: 'tablist', 'aria-label': t('monitor.title') },
        h(
          'button',
          {
            id: 'att-monitor-tab-hardware',
            type: 'button',
            className: 'att-monitor-tab-btn',
            role: 'tab',
            'aria-selected': activeTab === 'hardware',
            'aria-controls': 'att-monitor-tabpanel',
            tabIndex: activeTab === 'hardware' ? 0 : -1,
            'data-active': activeTab === 'hardware' ? 'true' : 'false',
            onClick: () => setActiveTab('hardware'),
            onKeyDown: onTabKeyDown
          },
          gaugeRegular({ size: 14 }),
          t('monitor.tab.hardware')
        ),
        h(
          'button',
          {
            id: 'att-monitor-tab-agent',
            type: 'button',
            className: 'att-monitor-tab-btn',
            role: 'tab',
            'aria-selected': activeTab === 'agent_execution',
            'aria-controls': 'att-monitor-tabpanel',
            tabIndex: activeTab === 'agent_execution' ? 0 : -1,
            'data-active': activeTab === 'agent_execution' ? 'true' : 'false',
            onClick: () => setActiveTab('agent_execution'),
            onKeyDown: onTabKeyDown
          },
          boltRegular({ size: 14 }),
          t('monitor.tab.agent')
        )
      ),
      h(
        'div',
        { style: { display: 'flex', alignItems: 'center', gap: '8px' } },
        activeTab === 'hardware' &&
          h(
            'label',
            { style: { fontSize: '12px', display: 'flex', alignItems: 'center', gap: '4px' } },
            t('monitor.server'),
            h(
              'select',
              {
                className: 'att-select',
                style: { padding: '2px 6px', fontSize: '12px' },
                value: selectedServerId,
                onChange: (e: { target: { value: string } }) => {
                  userSelectedRef.current = true;
                  setSelectedServerId(e.target.value);
                }
              },
              // `''` is the local machine. It is first and always present so a user with no live
              // terminal has somewhere to land, and so the local view is reachable deliberately
              // even while remote servers exist.
              h('option', { value: '' }, t('monitor.hud.local')),
              ...servers.map((s) => h('option', { key: s.id, value: s.id }, s.label || s.host))
            )
          ),
        h(
          'button',
          {
            className: 'att-nav-btn att-icon-btn',
            title: t('monitor.refresh'),
            'aria-label': t('monitor.refresh'),
            onClick: () => void refresh()
          },
          refreshRegular({ size: 16 })
        ),
        /**
         * The floating window, on or off.
         *
         * `aria-pressed` rather than a changing label alone: screen readers announce the state, and
         * the title says what the click will do — both, because a tooltip that only appears on
         * hover is not a state.
         */
        hud &&
          h(
            'button',
            {
              className: `att-nav-btn att-icon-btn${hudVisible ? ' is-active' : ''}`,
              title: hudVisible ? t('monitor.hud.paneHide') : t('monitor.hud.paneShow'),
              'aria-label': hudVisible ? t('monitor.hud.paneHide') : t('monitor.hud.paneShow'),
              'aria-pressed': hudVisible ? 'true' : 'false',
              onClick: () => hud.toggle()
            },
            gaugeRegular({ size: 16 })
          )
      )
    ),
    // Tab Body Content
    h(
      'div',
      {
        id: 'att-monitor-tabpanel',
        role: 'tabpanel',
        'aria-labelledby': activeTab === 'hardware' ? 'att-monitor-tab-hardware' : 'att-monitor-tab-agent'
      },
      activeTab === 'hardware'
        ? h(HardwareMonitorView, { t, metrics, loading, onRefresh: refresh })
        : h(AgentMonitorView, { t, snapshot, loading, onRefresh: refresh })
    )
  );
}

export function AtTerminalMonitorTitle(props: { t: Translate }): El {
  const { t } = props;
  return h(
    'span',
    { className: 'att-tab-title' },
    gaugeRegular({ size: 14 }),
    h('span', { className: 'att-tab-title-text' }, t('monitor.title'))
  );
}
