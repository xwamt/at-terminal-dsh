/**
 * AT Terminal — dsh Client half entry.
 *
 * Compiled by `node dsh/esbuild.dsh.mjs` into `dsh/client.js`, a single lazy
 * ModuleLoader factory: the build wraps this module's exports in
 * `window.__ModuleLoader__.load({ id, factory })` with `react` external (the
 * browser baseline provides it) and everything else — xterm, its addons, the
 * reused `webview/terminal` building blocks and the three stylesheets — bundled
 * in, because the runtime module table guarantees nothing beyond the baseline.
 *
 * The 0.4.0 shape is the global-panel pair DSH specifies:
 *
 * - a `sidebar.panellist` row (`id='at-terminal'`, `order=5`) supplies the left
 *   sidebar entry and its icon component;
 * - a `main` keyed panel under the same id is the workspace: its own tab strip
 *   over the asset manager, live terminal/SFTP sessions and the monitor page;
 * - `workspace.ts` holds tab identities and selection outside React, because
 *   `main` unmounts its selected key whenever another panel is selected;
 * - the page switches and the new-terminal command stay on the official
 *   `shortcuts` registry;
 * - the stylesheet remains a lazy chunk, injected by the first surface that
 *   renders, guarded by element id so enable/disable cycles cannot stack copies.
 */

import React, { useEffect, useRef, useState } from 'react';
import {
  announceToHost,
  installDiagnostics,
  postDiagnostic,
  listenMonitorEvents,
  getHardwareMetricsRpc,
  getAgentExecutionStatusRpc
} from './channel';
import { NS, en, zh } from './i18n';
import { AtTerminalBody, wrapWithLocale, type FileActionsService } from './body';
import { AtTerminalSessionBody } from './body-session';
import {
  resolveServerMenuActions,
  resolveSftpMenuActions,
  SERVER_MENU_TARGET,
  SFTP_CONTAINER_MENU_TARGET,
  SFTP_ENTRY_MENU_TARGET,
  type ContextMenuService
} from './menuFocus';
import { forgetRememberedSftpFile } from './body-session';
import { AtTerminalCommandRow, TOOL_RUN_REMOTE_COMMAND } from './views/toolCall';
import { MonitorHudWidget } from './views/monitorHud';
import { startVisibilityAwarePolling } from './views/monitorPane';
import {
  disposeAllSessions,
  disposeSession,
  retainSessionKeys,
  stashSessionSeed,
  subscribeActiveTerminal,
  getActiveTerminalState,
  type ActiveTerminalState
} from './sessions';
import { clearAllTabState, clearTabState } from './tabState';
import { disposeStyles, withStyles } from './stylesGate';
import { setFormatLocale } from './localeFormat';
import { gaugeRegular } from './icons';
import type { AgentAuditSummary, AgentExecutionSnapshot, HardwareMetrics, Translate } from './models';
import type { PanelMode } from './views/shared';
import { h } from './views/shared';
import { AtTerminalSettingsTab } from './views/settingsTab';
import { createWorkspaceStore } from './workspace';
import { createChatSessionController, type ChatSessionsService, type ChatWorkspacesService, type ChatUiWorkspaceService } from './chatSession';
import { AtTerminalWorkspace } from './views/workspace';
import { AtTerminalPanelIcon } from './views/panelIcon';
import { AtTerminalChatSlot } from './views/chatPanel';
import { closeLegacyTabs, type LegacySidebarRight } from './legacyTabs';
import { PANEL_ID } from './panel';

/** The narrow slice of the client context this plugin touches. */
export interface ClientContext {
  effect(setup: () => unknown, label?: string): unknown;
  locale: {
    bind(ns: string): Translate;
    register(ns: string, dicts: { zh: Record<string, string>; en: Record<string, string> }): () => void;
    /** Optional in the host's service directory — probed, never assumed. See `apply`. */
    getLocale?: () => string | { active?: string };
  };
  shortcuts: {
    register(command: ShortcutCommand): () => void;
  };
  /** Layout service: selection of the centre `main` panel and its observable state. */
  layout: {
    selectPanel(panelId: string | null): void;
    panelInfo: {
      getSnapshot(): { activePanelId: string | null };
      subscribe(listener: () => void): () => void;
    };
  };
  slots: {
    inject(key: string, callback: () => unknown): () => unknown;
    register(options: Record<string, unknown>, component: unknown): () => unknown;
  };
  /**
   * Optional services. They are read through `ctx.get` (Cordis's non-requiring service
   * lookup) rather than added to the module-level `inject` list: that list is a requirement,
   * and a 0.2.1 host has neither service. Missing means the old local behaviour, never a
   * failed activation.
   */
  get?(name: string): unknown;
  /** Optional-dependency form: the callback runs only if/when every named service exists. */
  inject?(deps: string[], callback: (scoped: ClientContext) => unknown): unknown;
  /** Cordis service lifecycle event; used to attach late-published workspace services. */
  on?(event: string, listener: (name: string, value: unknown) => void): () => void;
  contextMenus?: ContextMenuService;
  fileActions?: FileActionsService;
}

/**
 * Read an optional service without making it a requirement.
 *
 * `ctx.get` is the documented non-requiring lookup; the direct property is kept as a fallback
 * for a Context implementation that only exposes services as properties. `undefined` is the
 * answer in both failure cases, which is what every caller treats as "use the old path".
 */
function optionalService<T>(ctx: ClientContext, name: string): T | undefined {
  if (typeof ctx.get === 'function') {
    // `ctx.get` is authoritative when present: reading `ctx.contextMenus` directly on a
    // Cordis context throws for an undeclared/unprovided service ("cannot get property
    // without inject"), which is exactly the 0.2.1 case this probe exists to survive.
    return ctx.get(name) as T | undefined;
  }
  // Context doubles without a `get` (older fakes, non-Cordis harnesses) expose the service
  // as a plain object property.
  return (ctx as unknown as Record<string, unknown>)[name] as T | undefined;
}

/**
 * One shortcut command, as `dsh-client-shortcuts` reads it.
 *
 * The service is reached only through `ctx`, never imported: the module table that
 * would resolve a `@deepseek-ai/*` specifier is frozen, and a plugin half that names
 * one is rejected outright. Every field below was read off the shipped registry
 * (`ShortcutRegistry.register`) and two real call sites
 * (`dsh-client-ui-sidebar-files`, `dsh-client-ui-sidebar-terminal`).
 *
 * - `defaults` is keyed `<runtime>:<platform>` and each value is a **physical** key:
 *   a `KeyboardEvent.code` plus logical `modifiers`, where `primary` expands to Meta on
 *   macOS and Control elsewhere. There is no `"Mod+P"` string form.
 * - **Omitting a key is how "no default" is expressed** — an absent entry resolves to
 *   `undefined` and the command shows as unbound. `web:linux` is omitted on purpose:
 *   browsers there reserve every combination we would pick (the service rejects the
 *   rest as `unsupported-browser`), which is why no official command binds one either.
 * - `resolve` returns `{status:'handled',run}`, `{status:'blocked',reason}`, or
 *   `{status:'pass'}`. Returning `handled` with a no-op `run` is how a command that is
 *   already satisfied stays silent instead of throwing.
 */
export interface ShortcutBinding {
  code: string;
  modifiers: string[];
}

export interface ShortcutCommand {
  id: string;
  label: () => string;
  aliases?: string[];
  defaults?: Record<string, ShortcutBinding>;
  regions: string[];
  modals: string[];
  resolve: (context: { region: string; modal: string | null; target: Element | null }) => unknown;
}

/* ------------------------------- the commands -------------------------------- */

/**
 * 「在新标签页中连接」 as a command, the way the official `terminal` type registers its own
 * `terminal.new`.
 *
 * There is no toolbar button mirroring it: a bare 「新建终端」 could only ever open an *empty* tab,
 * which landed the user back on the asset list with nothing selected — the thing that reads as "the
 * button did nothing". So this command is the **keyboard route to the row double-click**, and it
 * therefore has to name a server the same way the double-click does. `focusedServerId` reads that
 * name out of the panel the user is looking at.
 *
 * `resolve` hands back `{status:'handled', run}` rather than running inline: the dispatcher skips
 * `run` on key repeat, so holding the combination down cannot open a dozen tabs. Nothing to act on
 * is `blocked` with a reason, which is the registry's own vocabulary for "the gesture was
 * understood and refused" — silently opening an empty tab is what this is replacing.
 *
 * ## Why there is no `web:*` binding — this cost a boot
 *
 * `ctx.shortcuts.register` **validates every declared default and throws**:
 * ```js
 * if (runtime === "web" && !isWebBindingAllowed(binding, platform))
 *   throw new Error(`Unsupported Web shortcut: ${command.id}`)
 * ```
 * A single modifier is not admitted in a browser, so `web:macos`/`web:windows` bound to `primary`
 * made `register` throw **inside `ctx.effect` during `apply`**. The fiber went to `failed`, and web
 * boot refused to start the whole client:
 * `web boot: 1 entry did not activate / @at-series/dsh-at-terminal: failed`.
 *
 * That admission rule is not arbitrary: `⌘T`/`Ctrl+T` is the browser's own "new tab" and never
 * reaches the page. The page switches pass because they bind **two** modifiers (`primary` + `alt`),
 * which is the shape `isWebBindingAllowed` admits. Ours uses one, because one is what ⌘T means on
 * the desktop — so `web` is left unbound, which the registry documents as the way to say "no
 * default" (`resolveShortcutDefault` is a plain exact lookup with no fallback, and an absent entry
 * skips validation entirely). On the web, the row double-click is the route.
 */
function newTabCommand(t: Translate, openSessionTab: (serverId: string) => boolean): ShortcutCommand {
  return {
    id: 'atTerminal.newTab',
    label: () => t('shortcut.newTab'),
    aliases: ['at terminal new tab', 'new terminal', 'open server in new tab'],
    defaults: {
      // Desktop only. `primary` expands to Meta on macOS and Control elsewhere, and
      // `bindingIssue` returns null immediately for desktop macOS/Windows.
      'desktop:macos': { code: 'KeyT', modifiers: ['primary'] },
      'desktop:windows': { code: 'KeyT', modifiers: ['primary'] },
      'desktop:linux': { code: 'KeyT', modifiers: ['primary'] }
    },
    // Same three regions as the page switches: the gesture has to work from the terminal
    // this panel embeds, which is where the user actually is when they want another tab.
    regions: ['page', 'editable', 'terminal'],
    modals: [],
    resolve: ({ target }) => {
      const body = activeBody(target);
      // Nothing mounted, or an ambiguous pair of panes: `pass` leaves the gesture to the
      // browser instead of consuming it on behalf of a tab that is not showing.
      if (body === null) return { status: 'pass' };
      const serverId = focusedServerId(body);
      if (serverId === '') return { status: 'blocked', reason: t('shortcut.pickAsset') };
      return { status: 'handled', run: () => openSessionTab(serverId) };
    }
  };
}

/**
 * The **终端** tab's two page switches, plus the one that goes back to 资产.
 *
 * The two are peers rather than modes of a body: 终端 and 文件 are the pages of one connection,
 * and both live in the `at-terminal-session` tab. 资产 is a **different tab kind**, so its command
 * reveals that tab instead of switching a page — which is exactly what the split bought. Keeping all
 * three in one list is deliberate: the reference panel lists them together, so "the third screen" is
 * still one keystroke away from wherever the user is.
 *
 * The panel's page lives in `body-session.ts` as session state behind `changePage`, which this file
 * cannot reach: it is not published by any service. So each command drives the switch the way the
 * toolbar does — by clicking the nav button — and finds it through the `data-at-terminal-action`
 * hook the views already render. That keeps one owner for the transition: `changePage` also latches
 * the first SFTP visit and kicks the reload, all of which a bare `setState` would skip.
 *
 * The digits are `primary+alt`, which read as "the Nth page" and are disjoint from every official
 * default (`KeyB/O/T/P/N/K/R`, `Comma`, `Slash`, `Backquote`) — the registry throws on an
 * overlapping default, so a mnemonic that collided would fail the whole plugin at load rather than
 * degrade.
 */
const MODE_COMMANDS: ReadonlyArray<{ mode: PanelMode; digit: string }> = [
  { mode: 'terminal', digit: 'Digit1' },
  { mode: 'sftp', digit: 'Digit2' }
];

/** English search aliases; the reference panel matches these alongside the label. */
function modeAliases(mode: PanelMode): string[] {
  if (mode === 'sftp') return ['at terminal files', 'files', 'sftp'];
  return ['at terminal terminal', 'terminal', 'shell'];
}

/**
 * Defaults for one command, as the registry's `<runtime>:<platform>` table.
 *
 * `web:linux` is absent by design (see `ShortcutCommand`). Desktop and Web agree on `primary+alt`
 * here: unlike the official tabs, these keys are already two modifiers deep, so the extra `alt` the
 * Web defaults add to disambiguate single-modifier combinations buys nothing.
 */
function modeDefaults(code: string): Record<string, ShortcutBinding> {
  const binding: ShortcutBinding = { code, modifiers: ['primary', 'alt'] };
  return {
    'desktop:macos': binding,
    'desktop:windows': binding,
    'desktop:linux': binding,
    'web:macos': binding,
    'web:windows': binding
  };
}

/** Every mounted panel body; there is one per open AT Terminal tab of either kind. */
function panelBodies(): HTMLElement[] {
  if (typeof document === 'undefined') return [];
  return [...document.querySelectorAll<HTMLElement>('[data-at-terminal-body]')];
}

/**
 * The body a gesture belongs to.
 *
 * Two tabs can be open at once, and switching the one that is not on screen would look like the
 * shortcut did nothing. So the focused element decides: whichever body contains it is the one the
 * user is looking at. Failing that a single open body is unambiguous, but several are not —
 * returning `null` then leaves the gesture alone rather than guessing which pane to move.
 */
function activeBody(target: Element | null): HTMLElement | null {
  const fromTarget = target?.closest<HTMLElement>('[data-at-terminal-body], [data-at-terminal-workspace]') ?? null;
  if (fromTarget !== null) return fromTarget;
  const bodies = panelBodies();
  if (bodies.length === 1) return bodies[0] as HTMLElement;
  if (typeof document !== 'undefined' && typeof document.querySelector === 'function') {
    return document.querySelector<HTMLElement>('[data-at-terminal-workspace]');
  }
  return null;
}

/**
 * The server a 「在新标签页中连接」 gesture means, read out of the panel the user is looking at.
 *
 * The command lives in `apply` and cannot see the body's React state, so it reads the panel's own
 * DOM — the same route `requestMode` takes to the nav button, and for the same reason: the state has
 * one owner, and a second copy of it here is how the two start disagreeing.
 *
 * Which control answers depends on the tab, and the answer is the one a user would give:
 *
 * - **资产** — the highlighted row, i.e. *"open a terminal for this one"*. Same act as double-clicking
 *   it. Read only on that page: the highlight outlives a tab switch, and acting on it from a
 *   terminal tab would open a server the user is no longer looking at.
 * - **终端 / 文件** — this tab's own selector, i.e. *"another shell on the machine I am on"*. It is
 *   the common case (a second shell on the host you are already working in) and the only answer on
 *   those pages, where a highlighted row from the past is meaningless.
 *
 * Reading the row first and only on 资产 is what keeps the two answers apart: the terminal
 * `<select>` is rendered (hidden) on **every** page of a session tab, so asking it on 资产 would
 * answer with a stale binding were it rendered at all — and on the manager it is not rendered,
 * which is the point of the split.
 *
 * Nothing selected is a real state, not an error: it returns `''` and the caller answers `blocked`.
 * Guessing "the first server in the list" would spend a connection nobody asked for.
 */
function focusedServerId(body: HTMLElement): string {
  const page = body.dataset.atTerminalBody;
  if (page === 'assets') {
    const row = body.querySelector<HTMLElement>('[data-at-terminal-row][aria-selected="true"]');
    return row?.getAttribute('data-at-terminal-row') ?? '';
  }
  if (page === 'terminal' || page === 'sftp') {
    const select = body.querySelector<HTMLSelectElement>('[data-at-terminal-action="term-select"]');
    return typeof select?.value === 'string' ? select.value : '';
  }
  const railRow = body.querySelector<HTMLElement>('[data-at-terminal-rail-row][aria-selected="true"]');
  if (railRow !== null) return railRow.getAttribute('data-at-terminal-rail-row') ?? '';
  const termSelect = body.querySelector<HTMLSelectElement>('[data-at-terminal-action="term-select"]');
  return typeof termSelect?.value === 'string' ? termSelect.value : '';
}

/**
 * Switch pages by clicking the panel's own nav button.
 *
 * Every early return is a silent no-op rather than a throw, because the command is also reachable
 * from the menu and the reference panel with no tab of ours open.
 */
function requestMode(body: HTMLElement, mode: PanelMode): void {
  // The server form is a full-panel editor holding unsaved input; it belongs to the 资产 tab, which
  // has no page switch — so its presence means this is not a session tab at all.
  if (body.dataset.atTerminalBody === 'form') return;
  // Already there. Re-clicking is harmless but pointless, and skipping it keeps the SFTP
  // first-visit latch from being re-triggered on every press.
  if (body.dataset.atTerminalBody === mode) return;
  body.querySelector<HTMLElement>(`[data-at-terminal-action="mode-${mode}"]`)?.click();
}

/** Build one page-switch command for the 终端 tab. */
function modeCommand(t: Translate, mode: PanelMode, digit: string): ShortcutCommand {
  return {
    id: `atTerminal.mode.${mode}`,
    label: () => t(`mode.${mode}`),
    aliases: modeAliases(mode),
    defaults: modeDefaults(digit),
    // `page` alone would make the switch unreachable from the panel's own inputs and from the
    // terminal it embeds, which is where a user paging between views sits.
    regions: ['page', 'editable', 'terminal'],
    modals: [],
    resolve: ({ target }) => {
      const body = activeBody(target);
      // Nothing mounted, or an ambiguous pair of panes: `pass` leaves the gesture to the browser
      // instead of consuming it on behalf of a tab that is not showing.
      if (body === null) return { status: 'pass' };
      // The click itself belongs in `run`: the dispatcher skips `run` on key repeat, and the menu
      // path calls `resolve` without a gesture to consume.
      return { status: 'handled', run: () => requestMode(body, mode) };
    }
  };
}

/**
 * 「资产」 — select the workspace and reveal its fixed home tab.
 *
 * There is no frame tab to reveal any more: the workspace store owns the page
 * selection, and `ensureAssets` is idempotent (it keeps the assets tab first).
 * Failure to select the main panel is already swallowed by `showWorkspace`, so
 * this command always answers `handled` rather than leaving a dead keystroke.
 */
function assetsCommand(t: Translate, revealAssets: () => void): ShortcutCommand {
  return {
    id: 'atTerminal.mode.assets',
    label: () => t('mode.assets'),
    aliases: ['at terminal assets', 'servers', 'assets'],
    // `Digit0` because the three pages read as a set: 0 is the home screen, 1 and 2 are the pages of
    // a connection. Free on every official default.
    defaults: modeDefaults('Digit0'),
    regions: ['page', 'editable', 'terminal'],
    modals: [],
    resolve: () => ({ status: 'handled', run: revealAssets })
  };
}

function monitorDefaults(code: string): Record<string, ShortcutBinding> {
  const binding: ShortcutBinding = { code, modifiers: ['primary', 'shift'] };
  return {
    'desktop:macos': binding,
    'desktop:windows': binding,
    'desktop:linux': binding,
    'web:macos': binding,
    'web:windows': binding
  };
}

function toggleMonitorCommand(t: Translate, openMonitor: () => void): ShortcutCommand {
  return {
    id: 'atTerminal.toggleMonitor',
    label: () => t('shortcut.monitor'),
    aliases: ['at terminal monitor', 'monitor', 'toggle monitor', 'system metrics'],
    defaults: monitorDefaults('KeyM'),
    regions: ['page', 'editable', 'terminal'],
    modals: [],
    resolve: () => ({ status: 'handled', run: openMonitor })
  };
}

function MonitorHeaderButton(props: { t: Translate; onOpenPane: () => void }) {
  return h(
    'button',
    {
      className: 'att-nav-btn att-icon-btn',
      // Styled inline as well as by class: this button lives in the conversation header, so it
      // mounts in *every* session, and a class-only button would drag the styles chunk onto that
      // path (which is the whole 77 kB the split exists to avoid). The inline copy is the static
      // half of `.att-nav-btn`; hover and the selected state still come from the stylesheet once
      // some other surface has loaded it.
      style: {
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        height: '28px',
        padding: '0 10px',
        border: 'none',
        background: 'transparent',
        color: 'var(--vscode-descriptionForeground)',
        borderRadius: 'var(--dsw-radius-sm)',
        cursor: 'pointer',
        font: 'inherit',
        fontSize: '12px'
      },
      title: props.t('monitor.title'),
      'aria-label': props.t('monitor.title'),
      onClick: () => props.onOpenPane()
    },
    // The glyph replaces a `📊` emoji, which rendered in colour on every platform and at a weight
    // no token could control — the loudest thing in a 28px toolbar.
    gaugeRegular({ size: 16 })
  );
}

interface HudController {
  /**
   * Show the HUD. `serverId` names whose numbers to show; without it the HUD keeps following
   * the active terminal session, which is the right default for a user-opened panel and the
   * wrong one for an explicit request (a tool call or `/ssh-metrics` naming a server).
   *
   * `expanded` decides the **form**, and the default is the capsule — that default is the point.
   * A button in the toolbar, a context-menu row or a shortcut key is a request to *show the
   * monitor*; the same window landing on the page fully open covers the conversation the user was
   * reading, and collapsing it again is a second gesture they never asked for. Only a caller that
   * already names the panel it wants — the agent's `open_monitor`, which the model calls to *read*
   * a number — asks for `expanded: true`.
   *
   * An explicit `open` always wins, including over a dismissal: the user asking for the window is
   * the one case where "closed" must not apply.
   */
  open(target?: 'hardware' | 'agent_execution', serverId?: string, options?: { expanded?: boolean }): void;
  close(): void;
  toggle(): void;
  /** Whether the window is on screen right now — the pane's toggle needs to render its state. */
  isVisible(): boolean;
  /** Fires when that answer changes, so the toggle is not a one-way switch. */
  subscribe(listener: (visible: boolean) => void): () => void;
}

function MonitorHudContainer(props: {
  t: Translate;
  onRegisterController?: (ctrl: HudController | null) => void;
}) {
  const { t, onRegisterController } = props;
  const [metrics, setMetrics] = useState<HardwareMetrics | null>(null);
  const [snapshot, setSnapshot] = useState<AgentExecutionSnapshot | null>(null);
  const [visible, setVisible] = useState<boolean>(false);
  const [activeServerId, setActiveServerId] = useState<string | null>(null);
  const [activeLabel, setActiveLabel] = useState<string | null>(null);
  /** Live copy for the controller callback, whose effect is mount-scoped. */
  const activeServerIdRef = useRef<string | null>(null);
  activeServerIdRef.current = activeServerId;
  const [forceExpanded, setForceExpanded] = useState<boolean | undefined>(undefined);
  /**
   * Bumped on every `open()` that asks for the capsule.
   *
   * `expanded` is the widget's **own** state — collapsing it with the chevron is a local change —
   * so "open as a capsule" cannot be expressed by `forceExpanded = false` twice in a row: the
   * second value equals the first, React bails out of the re-render, and the window stays expanded.
   * The counter is what makes the second request visible to the widget's sync effect.
   */
  const [capsuleRequest, setCapsuleRequest] = useState<number>(0);
  const [initialSubtab, setInitialSubtab] = useState<'overview' | 'hardware' | 'agent'>('overview');
  /**
   * Audits seen since the current connection started, newest first.
   *
   * The RPC answers with the server's most recent slice, so the HUD keeps what it has already
   * seen and merges each poll into it — that is what lets the agent tab offer "this connection's
   * history" instead of only the last few rows. Cleared on disconnect, so reconnecting starts a
   * new list rather than inheriting the previous connection's rows.
   */
  const [auditHistory, setAuditHistory] = useState<AgentAuditSummary[]>([]);
  const connectedRef = useRef(false);
  const connectionStartedAtRef = useRef(0);
  const seenAuditIdsRef = useRef<Set<string>>(new Set());
  /**
   * Has the user switched the floating window off?
   *
   * Read from storage at mount and written whenever ✕ or an explicit open flips it. This is what
   * makes a dismissal survive a reconnect: the auto-show below used to fire on every new
   * connection, which meant "closed" lasted exactly until the next terminal was opened — the one
   * moment the user had already answered.
   */
  const dismissedRef = useRef<boolean>(false);
  const visibleRef = useRef(false);
  /** The pane's toggle listens here; a Set in a ref because re-registering effects is worse. */
  const visibilityListenersRef = useRef<Set<(visible: boolean) => void>>(new Set());

  /** Keep the outside view of the switch in step with the real one. */
  const publishVisibility = (next: boolean): void => {
    visibleRef.current = next;
    setVisible(next);
    for (const listener of visibilityListenersRef.current) listener(next);
  };

  /** Turning it on is itself a decision, so it cancels an earlier ✕. */
  const showHud = (): void => {
    dismissedRef.current = false;
    publishVisibility(true);
  };

  const hideHud = (): void => {
    dismissedRef.current = true;
    publishVisibility(false);
  };

  useEffect(() => {
    if (onRegisterController) {
      onRegisterController({
        open: (target, serverId, options) => {
          // Explicit request: wins over a dismissal, because the caller is the user or their tool.
          const expanded = options?.expanded === true;
          postDiagnostic(
            'info',
            `hud open target=${target ?? 'overview'} expanded=${expanded} wasDismissed=${dismissedRef.current}`,
            'hud',
            null,
            null
          );
          showHud();
          /*
           * The form is decided here, once, and it is the capsule unless the caller asked for the
           * window. `showHud()` deliberately does not touch `forceExpanded`: a toolbar button that
           * only re-shows a HUD the user collapsed earlier must not re-open it expanded.
           */
          if (expanded) {
            setForceExpanded(true);
          } else {
            setForceExpanded(false);
            // A distinct value every time, so a second "open as capsule" request is not a no-op
            // when the widget was expanded by hand in between (see `capsuleRequest`).
            setCapsuleRequest((n) => n + 1);
          }
          if (target === 'hardware') setInitialSubtab('hardware');
          else if (target === 'agent_execution') setInitialSubtab('agent');
          else setInitialSubtab('overview');
          /*
           * The target is part of the request, not a leftover from the previous one.
           *
           * An explicit serverId wins. An omitted one means "whatever terminal is connected
           * now", and the answer has to be read at open time — otherwise closing a terminal
           * tab left the previous server in state, and the next open polled that host again
           * (for the executor's five-minute pooled connection, on top of looking wrong). With
           * nothing connected this resolves to `null`, which the HUD renders as local metrics.
           */
          if (serverId !== undefined) {
            const nextServerId = serverId === '' ? null : serverId;
            // An explicit target from another row must not wear the previous row's label.
            if (nextServerId !== activeServerIdRef.current) setActiveLabel(null);
            setActiveServerId(nextServerId);
          } else {
            const current = getActiveTerminalState();
            setActiveServerId(current.activeServerId);
            setActiveLabel(current.activeLabel);
          }
        },
        close: () => {
          // ✕ is a decision, not a pause: remembered, and it outranks every automatic show.
          hideHud();
          setForceExpanded(false);
        },
        toggle: () => {
          if (visibleRef.current) hideHud();
          // Switching it back on lands on the capsule, like every other user-opened path. The
          // expanded request is only ever the agent's, and it goes through `open()`.
          else showHud();
        },
        isVisible: () => visibleRef.current,
        subscribe: (listener) => {
          visibilityListenersRef.current.add(listener);
          return () => {
            visibilityListenersRef.current.delete(listener);
          };
        }
      });
      return () => {
        onRegisterController(null);
      };
    }
  }, [onRegisterController]);

  // Synchronize with active connected terminal session
  useEffect(() => {
    const handleActiveTerminal = (state: ActiveTerminalState) => {
      setActiveServerId(state.activeServerId);
      setActiveLabel(state.activeLabel);
      if (state.hasAnyConnected) {
        if (!connectedRef.current) {
          /*
           * A brand-new connection opens as the capsule, not the expanded window.
           *
           * `forceExpanded` outlives a disconnect — the container is mounted for the page's whole
           * lifetime — so without resetting it here the HUD came back expanded after any earlier
           * `open()`, which is exactly the "connected and it popped open" report. The tab and the
           * history reset with it: a new connection starts clean.
           */
          connectedRef.current = true;
          connectionStartedAtRef.current = Date.now();
          seenAuditIdsRef.current = new Set();
          setAuditHistory([]);
          setForceExpanded(false);
          setInitialSubtab('overview');
          /**
           * A brand-new connection opens as the capsule — unless the user has switched it off.
           *
           * Two rules meet here, in this order:
           *
           * 1. **The dismissal wins.** Pressing ✕ sets an in-memory flag, so a new connection no
           *    longer resurrects a window the user closed: "I closed it" outranks "a terminal
           *    connected", because the second thing is not a request. It is deliberately not
           *    persisted — a restart brings the capsule back, which is the safety net that keeps a
           *    forgotten dismissal from hiding the window forever.
           * 2. Otherwise the transition is the honest trigger: `connectedRef` is false only while
           *    nothing is connected, so this runs on 0 → 1 and not on every tab switch (which is
           *    what used to make a just-closed HUD reappear).
           */
          postDiagnostic('info', `hud autoshow dismissed=${dismissedRef.current}`, 'hud', null, null);
          if (!dismissedRef.current) showHud();
        }
      } else {
        connectedRef.current = false;
        connectionStartedAtRef.current = 0;
        seenAuditIdsRef.current = new Set();
        setAuditHistory([]);
        setForceExpanded(false);
        /*
         * Drop the old reading too, not only the window.
         *
         * Keeping `metrics` left the last remote host's numbers in state; the next open showed
         * them for one poll interval (and if the local probe was still in flight, longer) under
         * a "本地" label. Clearing here makes "no connection" mean one thing everywhere.
         */
        setMetrics(null);
        // Hidden, not dismissed: losing the connection must not switch the window off for good,
        // or a dropped link would silently cancel a preference the user never expressed.
        publishVisibility(false);
      }
    };
    const unsubscribe = subscribeActiveTerminal(handleActiveTerminal);
    handleActiveTerminal(getActiveTerminalState());
    return () => {
      unsubscribe();
    };
  }, []);

  /*
   * A new target has no reading yet.
   *
   * This runs separately from the poll below so the clear happens even while the HUD is hidden
   * (the poll returns early then), and so switching from one connected tab to another cannot
   * paint the previous host's numbers under the new host's name.
   */
  const lastTargetRef = useRef<string | null>(null);
  useEffect(() => {
    if (lastTargetRef.current !== activeServerId) {
      lastTargetRef.current = activeServerId;
      setMetrics(null);
    }
  }, [activeServerId]);

  // Poll metrics for current activeServerId
  useEffect(() => {
    /**
     * A closed HUD is closed, including its polling.
     *
     * Hardware metrics is not a cheap local read: `at_terminal_get_hardware_metrics` runs commands
     * on the remote host. While this effect ignored `visibility`, closing the ✕ only unmounted the
     * UI — every four seconds the plugin kept a pty busy on the server for a window nobody was
     * looking at. Gating on `visible` also makes the first frame after reopening fetch immediately,
     * because the effect re-runs when it flips back.
     */
    if (!visible) return;
    let unmounted = false;
    const fetchLatest = () => {
      Promise.all([
        getHardwareMetricsRpc(activeServerId || undefined).catch(() => null),
        // Ask for everything the bridge retains: the history view must be able to show more
        // than the four rows the default view renders, and the merge below de-duplicates.
        getAgentExecutionStatusRpc(50).catch(() => null)
      ]).then(([m, s]) => {
        if (unmounted) return;
        if (m) setMetrics(m);
        if (s) {
          setSnapshot(s);
          const startedAt = connectionStartedAtRef.current;
          if (startedAt > 0) {
            const seen = seenAuditIdsRef.current;
            const fresh = (s.recentAudits || []).filter(
              (audit) => !seen.has(audit.id) && audit.timestamp >= startedAt
            );
            if (fresh.length > 0) {
              for (const audit of fresh) seen.add(audit.id);
              setAuditHistory((prev) =>
                [...fresh, ...prev].sort((a, b) => b.timestamp - a.timestamp).slice(0, 200)
              );
            }
          }
        }
      });
    };
    /*
     * `visible` only says the HUD window is on screen; it says nothing about the browser tab.
     * A minimised window or a background tab still had this interval probing the host every
     * four seconds for pixels nobody could see. The visibility-aware scheduler adds that second
     * gate without weakening the first: this effect still only runs while the HUD is visible,
     * and it re-runs (fetching immediately) when the HUD is switched back on.
     */
    const stopPolling = startVisibilityAwarePolling(fetchLatest, 4000);
    return () => {
      unmounted = true;
      stopPolling();
    };
  }, [activeServerId, visible]);

  if (!visible) return null;

  return h(MonitorHudWidget, {
    t,
    metrics,
    snapshot,
    forceExpanded,
    capsuleRequest,
    initialSubtab,
    activeServerId,
    activeLabel,
    auditHistory,
    /**
     * The ✕ closes through `hideHud`, not through `setVisible(false)`.
     *
     * It used to call `setVisible` directly, which skipped the two things that make a close a
     * decision: persisting it (so the next connection no longer resurrects the window) and telling
     * the pane's switch (so the switch kept saying "on" for a window that was gone).
     */
    onCloseHud: () => hideHud()
  });
}

/* ---------------------------------- apply ------------------------------------ */

/**
 * Required browser services. `slots` is the seat registry, `locale` the dictionaries,
 * `shortcuts` the command registry, and `layout` the main-panel selection service.
 *
 * The workspace itself is page-scoped state, not a host service: it is created below
 * and handed to the `main` registration through `inject.hooks.workspace`.
 */
export const inject = ['slots', 'locale', 'shortcuts', 'layout'];

/**
 * Test seam for the full asset manager body.
 *
 * The final layout keeps the asset manager as an overlay opened from the persistent rail;
 * the bundle suite still drives that body directly so the create/edit/import/export
 * workflows stay covered. Production never calls this export.
 */
export function createAssetManagerBody(
  t: Translate,
  extras: Record<string, unknown> = {}
): (props: Record<string, unknown>) => unknown {
  return wrapWithLocale(withStyles(AtTerminalBody), t, extras as never);
}

/** Test seam for the terminal/SFTP body; production renders it through the workspace. */
export function createSessionBodyForTests(
  t: Translate,
  extras: Record<string, unknown> = {}
): (props: Record<string, unknown>) => unknown {
  return wrapWithLocale(withStyles(AtTerminalSessionBody), t, extras as never);
}

/** Client plugin body. Every registration is owned by an effect, so unloading removes it. */
export function apply(ctx: ClientContext): void {
  const t = ctx.locale.bind(NS);

  /*
   * Hand the host's locale to the clock formatter.
   *
   * `getLocale` is optional in the service directory, so this probes instead of assuming: on a
   * host that does not expose it the formatter keeps the runtime default, which is exactly the
   * old behaviour — no throw, no blank column. Read once at activation because the panel has no
   * subscription to locale changes and a re-read on every render would cost more than the drift
   * it fixes.
   */
  if (typeof ctx.locale.getLocale === 'function') {
    try {
      const locale = ctx.locale.getLocale();
      setFormatLocale(typeof locale === 'string' ? locale : locale?.active);
    } catch {
      // A locale service that throws on read is not worth failing activation over.
    }
  }

  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'at-terminal: dictionaries');
  // The stylesheet is a chunk now: injected by the first surface that renders, not here.
  // This effect only owns the teardown, so an unload still removes what the gate added.
  ctx.effect(() => () => disposeStyles(), 'at-terminal: styles teardown');

  /* ------------------------- host context menu (optional) -------------------- */

  /**
   * Register one provider per custom target family.
   *
   * The providers are page-lifetime and intentionally dumb: all they do is ask the registry,
   * which is populated by the mounted body that owns the target. That split is what lets two
   * terminal tabs contribute the same family without one overwriting the other — the captured
   * value names its tab (`tabKey`) and dispatch is by that key.
   *
   * `order` puts server menus before any future file metadata contributions; within a family
   * the host sorts by order then id, so the numbers only need to be distinct.
   */
  const registerContextMenus = (scope: ClientContext, service: ContextMenuService): void => {
    scope.effect(
      () =>
        service.register({
          id: 'at-terminal.server-actions',
          target: SERVER_MENU_TARGET,
          order: 10,
          resolve: (value) => {
            // Proof the host actually opened our server menu: the provider is only resolved
            // when the user right-clicks / presses the menu key on a server row.
            postDiagnostic('info', 'context menu opened: at-terminal.server', 'context-menu', null, null);
            return resolveServerMenuActions(value);
          }
        }),
      'at-terminal: server context menu'
    );
    scope.effect(
      () =>
        service.register({
          id: 'at-terminal.sftp-entry-actions',
          target: SFTP_ENTRY_MENU_TARGET,
          order: 10,
          resolve: (value) => {
            postDiagnostic('info', 'context menu opened: at-terminal.sftp-entry', 'context-menu', null, null);
            return resolveSftpMenuActions(value);
          }
        }),
      'at-terminal: sftp entry context menu'
    );
    scope.effect(
      () =>
        service.register({
          id: 'at-terminal.sftp-container-actions',
          target: SFTP_CONTAINER_MENU_TARGET,
          order: 10,
          resolve: (value) => {
            postDiagnostic('info', 'context menu opened: at-terminal.sftp-container', 'context-menu', null, null);
            return resolveSftpMenuActions(value);
          }
        }),
      'at-terminal: sftp container context menu'
    );
  };

  const contextMenus = optionalService<ContextMenuService>(ctx, 'contextMenus');
  if (contextMenus !== undefined) {
    registerContextMenus(ctx, contextMenus);
  } else if (typeof ctx.inject === 'function') {
    // The service may be provided by a client plugin activated after this one. `ctx.inject`
    // waits instead of failing the plugin, so a host that never mounts the menu package keeps
    // the local menus and a host that mounts it slightly later still gets the shared one.
    ctx.inject(['contextMenus'], (scoped) => {
      const service = optionalService<ContextMenuService>(scoped as ClientContext, 'contextMenus');
      if (service !== undefined) registerContextMenus(scoped as ClientContext, service);
    });
  }

  /**
   * A getter, not a snapshot: bodies resolve it at the moment of a save, so a service that
   * appears after this activation is picked up without re-registering a seat. `fileActionsFrom`
   * treats a missing result as "use `saveBytes`", which is the 0.2.1 behaviour exactly.
   */
  const fileActions = (): FileActionsService | undefined => optionalService(ctx, 'fileActions');

  /*
   * One-time upgrade cleanup: AT Terminal 0.3.x created right-sidebar tabs through
   * `ctx.sidebarRightTabs`. Those tab types are gone in 0.4.0, but the right
   * sidebar persists their layout records. Close the ones the public face can reach
   * (the on-screen Session); the release note covers dormant Sessions, which no
   * public cross-session close API can address.
   */
  if (typeof ctx.inject === 'function') {
    ctx.inject(['sidebarRight'], (scoped) => {
      const service = (scoped as ClientContext & { sidebarRight?: LegacySidebarRight }).sidebarRight;
      if (service === undefined) return;
      const closed = closeLegacyTabs(service, (message) =>
        postDiagnostic('warn', message, 'legacy-tabs', null, null)
      );
      postDiagnostic('info', `legacy rightbar tabs closed=${closed}`, 'legacy-tabs', null, null);
    });
  }
  /**
   * The workspace store: tab identities and selection for the main panel. It lives
   * entirely outside React because `main` unmounts its selected key whenever another
   * panel is selected.
   */
  const workspace = createWorkspaceStore({
    disposeSessionTab: (tab) => {
      if (tab.kind === 'session') {
        disposeSession(tab.id, true, 'workspace-close');
        forgetRememberedSftpFile(tab.id);
      }
      clearTabState(tab.id);
    }
  });

  /**
   * The right Agent rail follows the main view's selected Session. The controller retains
   * one SessionReference and releases it when the selection or the plugin goes away.
   */
  const chatSession = createChatSessionController(null, null, null);
  const attachChatSessionServices = (scope: ClientContext): void => {
    const sessions = optionalService<ChatSessionsService>(scope, 'sessions') ?? null;
    const workspaces = optionalService<ChatWorkspacesService>(scope, 'workspaces') ?? null;
    const uiWorkspace = optionalService<ChatUiWorkspaceService>(scope, 'uiWorkspace') ?? null;
    if (sessions !== null && workspaces !== null && uiWorkspace !== null) {
      chatSession.connect(sessions, workspaces, uiWorkspace);
    }
  };
  /*
   * These services are published by other client plugins and can appear after this dynamic
   * plugin is applied. Probe immediately for hosts that already have them, then wait through
   * `ctx.inject` for the rest; a one-shot `ctx.get` at apply time latches the rail into
   * `unavailable` even though the host is about to mount the workspace/session services.
   */
  attachChatSessionServices(ctx);
  if (typeof ctx.on === 'function') {
    /*
     * Dynamic client packages do not expose `ctx.inject`; the only observable seam is Cordis's
     * `internal/service` event. Listen for the three workspace services and attach as soon as
     * each provider is active — this is what lets the rail leave its initial `unavailable`
     * snapshot without recreating the slot-held source object.
     */
    ctx.effect(
      () =>
        ctx.on?.('internal/service', (name: string) => {
          if (name === 'sessions' || name === 'workspaces' || name === 'uiWorkspace') {
            attachChatSessionServices(ctx);
          }
        }),
      'at-terminal: chat session services'
    );
  } else if (typeof ctx.inject === 'function') {
    ctx.inject(['sessions', 'workspaces', 'uiWorkspace'], (scoped) => {
      attachChatSessionServices(scoped as ClientContext);
    });
  }
  ctx.effect(() => () => chatSession.dispose(), 'at-terminal: chat session reference');

  /**
   * Select the main panel. `selectPanel` throws when the `main` key is not registered
   * (a host without our entry, or an activation order window); that is a refusal the
   * caller turns into a visible no-op rather than a crashed click.
   */
  const showWorkspace = (): boolean => {
    try {
      ctx.layout.selectPanel(PANEL_ID);
      return true;
    } catch (error) {
      console.warn('at-terminal: main panel is not registered', error);
      return false;
    }
  };

  let hudController: HudController | null = null;

  /**
   * Open a terminal for one named server in the workspace.
   *
   * The seed remains a fallback for a first render that happens before the workspace
   * store's tab is visible (tests and harnesses mostly); real opens always carry the
   * `serverId` on the tab itself.
   */
  const openSessionTab = (serverId: string): boolean => {
    if (!showWorkspace()) return false;
    stashSessionSeed(serverId);
    workspace.openSession(serverId);
    return true;
  };

  /**
   * Open the monitor: floating HUD by default, the workspace's monitor tab for `tab`.
   *
   * `expanded` is the HUD's form, decided by the caller: a toolbar button that merely
   * reveals the monitor omits it, and `open_monitor` asks for `expanded: true` because
   * the model is opening the window to read a number out of it.
   */
  const openMonitorTab = (options?: {
    target?: 'hardware' | 'agent_execution';
    serverId?: string;
    mode?: 'hud' | 'tab';
    expanded?: boolean;
  }): boolean => {
    const target = options?.target ?? 'hardware';
    if (options?.mode === 'tab') {
      if (!showWorkspace()) return false;
      workspace.openMonitor({ target, serverId: options.serverId });
      return true;
    }
    try {
      if (hudController) {
        hudController.open(target, options?.serverId, { expanded: options?.expanded === true });
        return true;
      }
      return false;
    } catch (error) {
      console.warn('at-terminal: could not open monitor floating window', error);
      return false;
    }
  };

  /** Reveal the assets page inside the workspace. */
  const revealAssets = (): void => {
    if (!showWorkspace()) return;
    workspace.ensureAssets();
  };

  /* ------------------------------- the workspace seat ------------------------ */

  /**
   * The main panel and the sidebar row are one registration pair: `sidebar.panellist`
   * resolves the row's id and asks the layout to select the `main` key with the same id.
   * Registering both inside `ctx.slots.inject` ties their lifetimes to the layout/sidebar
   * declarations and removes them when the plugin unloads.
   */
  ctx.effect(
    () =>
      ctx.slots.inject('main', () =>
        ctx.slots.register(
          {
            name: 'main',
            key: PANEL_ID,
            locale: NS,
            children: { 'at-terminal.chat': { kind: 'single', scope: 'session-maybe' } },
            inject: () => ({
              hooks: { workspace, chatSession: chatSession.source },
              chatSessionActions: {
                createSession: () => chatSession.createSession(),
                selectSession: (sessionId: string) => chatSession.selectSession(sessionId)
              },
              openSessionTab,
              openFileTab: (input: Parameters<typeof workspace.openFile>[0]) => workspace.openFile(input),
              openAssetFormTab: (input?: Parameters<typeof workspace.openAssetForm>[0]) => workspace.openAssetForm(input),
              updateFileTab: (id: string, patch: Parameters<typeof workspace.updateFileTab>[1]) =>
                workspace.updateFileTab(id, patch),
              closeTabsForAsset: (serverId: string) => workspace.closeTabsForAsset(serverId),
              openMonitorTab,
              selectTab: (id: string) => workspace.selectTab(id),
              closeTab: (id: string) => workspace.closeTab(id),
              selectServer: (id: string) => workspace.selectServer(id),
              contextMenus: () => optionalService<ContextMenuService>(ctx, 'contextMenus'),
              fileActions,
              // Read at render time: the HUD controller is registered by the overlay's
              // own effect, which can run after this seat is declared.
              hud: {
                isVisible: () => hudController?.isVisible() ?? false,
                subscribe: (listener: (visible: boolean) => void) =>
                  hudController?.subscribe(listener) ?? (() => {}),
                toggle: () => hudController?.toggle()
              }
            })
          },
          wrapWithLocale(withStyles(AtTerminalWorkspace), t)
        )
      ),
    'at-terminal: main panel'
  );

  ctx.effect(
    () =>
      ctx.slots.inject('at-terminal.chat', () =>
        ctx.slots.register(
          { name: 'at-terminal.chat', locale: NS },
          wrapWithLocale(AtTerminalChatSlot, t)
        )
      ),
    'at-terminal: embedded agent chat'
  );

  ctx.effect(
    () =>
      ctx.slots.inject('sidebar.panellist', () =>
        ctx.slots.register(
          {
            name: 'sidebar.panellist',
            id: PANEL_ID,
            order: 5,
            locale: NS,
            label: () => t('panel.label')
          },
          AtTerminalPanelIcon
        )
      ),
    'at-terminal: sidebar entry'
  );

  // The page switches are registered before the workspace seat so the shortcut
  // reference lists them from the first activation.
  for (const { mode, digit } of MODE_COMMANDS) {
    ctx.effect(
      () => ctx.shortcuts.register(modeCommand(t, mode, digit)),
      `at-terminal: ${mode} shortcut`
    );
  }

  ctx.effect(() => ctx.shortcuts.register(newTabCommand(t, openSessionTab)), 'at-terminal: new tab shortcut');
  ctx.effect(() => ctx.shortcuts.register(assetsCommand(t, revealAssets)), 'at-terminal: assets shortcut');
  ctx.effect(
    () => ctx.shortcuts.register(toggleMonitorCommand(t, () => void openMonitorTab())),
    'at-terminal: monitor shortcut'
  );

  /* --------------------------- monitor sse listener -------------------------- */

  ctx.effect(
    () =>
      listenMonitorEvents((msg) => {
        if (msg.action === 'open') {
          // Unknown modes fall to the HUD, matching the Host's own default (`input.mode ?? 'hud'`).
          // This used to test for `'hud'` and send everything else down the pane path with a
          // `?? 'float'` default — a mode that no longer exists anywhere.
          if (msg.mode === 'tab') {
            openMonitorTab({ target: msg.target, serverId: msg.serverId, mode: 'tab' });
          } else {
            // `msg.serverId` was dropped here, so a HUD opened by a tool call or a command
            // showed the active terminal's server — or "未选择服务器" when none was open.
            //
            // `expanded: true`: this channel exists for `open_monitor` and the commands, and both
            // are a request to show the **window** — the model reading a number, or the user
            // running `/ssh-metrics`. Those are also the callers that name a sub-tab, which a
            // capsule cannot show. The mode's own default is the capsule.
            hudController?.open(msg.target, msg.serverId, { expanded: true });
          }
        } else if (msg.action === 'close') {
          if (msg.mode === 'hud') {
            hudController?.close();
          }
        }
      }),
    'at-terminal: monitor sse events'
  );

  /* --------------------------- the session lifetime -------------------------- */

  /**
   * The workspace store is the only session inventory now.
   *
   * The old right sidebar's `openTabs` published a frame-owned list of open tabs and its
   * close handlers spoke for a close. A main panel has no such frame: this plugin owns
   * both the tab list and the connection, so `workspace.closeTab` disposes a session
   * directly and `retainSessionKeys` is the reconciliation backstop for a store/session
   * map that ever drifts (restore, a failed body mount, a future embedder).
   */
  ctx.effect(() => {
    const sync = (): void => {
      const snapshot = workspace.getSnapshot();
      retainSessionKeys(
        snapshot.tabs.filter((tab) => tab.kind === 'session').map((tab) => tab.id)
      );
    };
    const unsubscribe = workspace.subscribe(sync);
    sync();
    return () => {
      unsubscribe();
    };
  }, 'at-terminal: session holds');

  // Unloading the plugin closes every PTY it opened. Without this a disable/enable cycle would leave
  // SSH sessions running with no tab, no chip and no way to reach them.
  ctx.effect(
    () => () => {
      disposeAllSessions('unload');
      // The UI buckets belong to the tabs this activation can see; a reload builds a new set.
      clearAllTabState();
    },
    'at-terminal: session teardown'
  );

  // Announced once per activation, before the seats: it answers "did this half run?" independently
  // of whether the user ever opens the tab.
  announceToHost();

  /**
   * The browser-failure trap, installed **first** — before any registration below can throw.
   *
   * A non-fatal render failure leaves no crash report (see `installDiagnostics`), so without this the
   * exact class of bug that blanks the panel is the one bug with no evidence at all.
   */
  installDiagnostics();
  postDiagnostic('info', 'at-terminal client half activating', 'apply', null, null);

  /**
   * Settings → AT Terminal (and the bundle row on the Plugins page).
   *
   * `settings.section` is the current list slot for one settings page per entry. The
   * `settings.section.view` Factory renders the selected entry, and the Plugins page also
   * claims an entry whose registering module matches a listed bundle when that bundle has
   * no `plugins.bundle.config` of its own. Keeping one `settings.section` registration is
   * therefore enough for both surfaces; the old `settings.plugins.tab` slot no longer exists
   * in DSH 0.3.
   */
  ctx.effect(
    () =>
      ctx.slots.inject('settings.section', () =>
        ctx.slots.register(
          {
            name: 'settings.section',
            id: '@at-series/dsh-at-terminal/settings',
            order: 20,
            label: () => 'AT Terminal'
          },
          // Wrapped, not bare: body copy comes from `BodyLocale`, exactly like the two
          // sidebar bodies. A bare registration compiles and mounts, and then prints
          // dictionary keys or hard-coded language to a user whose Harness is in the other one.
          wrapWithLocale(withStyles(AtTerminalSettingsTab), t)
        )
      ),
    'at-terminal: settings section'
  );

  // HUD floating widget in shell.overlay
  ctx.effect(
    () =>
      ctx.slots.inject('shell.overlay', () =>
        ctx.slots.register(
          { name: 'shell.overlay', id: '@at-series/dsh-at-terminal/monitor-hud', locale: NS },
          wrapWithLocale(withStyles(MonitorHudContainer), t, {
            onRegisterController: (ctrl: HudController | null) => {
              hudController = ctrl;
            }
          })
        )
      ),
    'at-terminal: monitor hud overlay'
  );

  // Session header utilities button
  ctx.effect(
    () =>
      ctx.slots.inject('conversation.session.header.utilities', () =>
        ctx.slots.register(
          {
            name: 'conversation.session.header.utilities',
            id: '@at-series/dsh-at-terminal/monitor-button',
            order: 40,
            locale: NS
          },
          wrapWithLocale(MonitorHeaderButton, t, {
            onOpenPane: () => {
              openMonitorTab({ target: 'hardware' });
            }
          })
        )
      ),
    'at-terminal: monitor header button'
  );

  /**
   * The conversation card for one remote command (UI2-12).
   *
   * The slot is keyed by the **wire** tool name, so this registration replaces the Host's generic
   * row for that one tool and nothing else. It is last in `apply` on purpose: it is the one seat
   * here that renders outside our panel, and if it ever has to be withdrawn — the block contract
   * moves, the row reads wrong — deleting this block is the whole rollback, with no other seat
   * depending on it.
   */
  ctx.effect(
    () =>
      ctx.slots.inject('tool.call.toolview', () =>
        ctx.slots.register(
          { name: 'tool.call.toolview', key: TOOL_RUN_REMOTE_COMMAND, locale: NS },
          wrapWithLocale(withStyles(AtTerminalCommandRow), t)
        )
      ),
    'at-terminal: remote command tool card'
  );
}
