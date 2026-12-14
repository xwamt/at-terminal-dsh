/**
 * The **终端** workspace tab's body: one live terminal and the file tree that follows it.
 *
 * Two pages, no more — 终端 and 文件. There is deliberately no 资产 page here: managing servers
 * belongs to the other tab kind, and a connection tab that could also edit the server list would
 * make "where am I" a question about a mode rather than about a tab.
 *
 * ## What this body does *not* own
 *
 * The socket, the PTY's identity, the connection state and the output the host has already sent
 * all live in `sessions.ts`, keyed by this tab. That is what lets the tab keep its SSH connection
 * while another tab is in front — the frame unmounts this component on every tab switch, and
 * anything held in `useState` here dies with it.
 *
 * What is left here is genuinely per-mount and cheap to rebuild: which directories the user has
 * expanded, what each of those reads returned, and the pending flags for the actions in flight.
 * The pieces that would be *wrong* to lose — the target server, the chosen page, the connection
 * itself — are read back from the session on the first render.
 */

import React, { type ReactElement } from 'react';

import { callRpc, listenSftpProgress, postDiagnostic } from './channel';
import {
  BodyLocale,
  fileActionsFrom,
  useHostRead,
  useUiSettings,
  type FileActionsService
} from './body';
import {
  asFailure,
  dirname,
  flattenSftpTree,
  formatFileSize,
  joinRemotePath,
  readFileAsBase64,
  saveBytes,
  sftpFileText,
  sftpListing,
  sftpWriteResult,
  serverViews,
  text,
  uploadTargetPath,
  type SftpChildState,
  type SftpEntryView,
  type SftpFileMode,
  type SftpFilePaneState,
  type SftpRow,
  type SftpTransferProgress
} from './models';
import {
  adoptSessionTarget,
  attachEngine,
  connectSession,
  detachEngine,
  disconnectSession,
  forgetSessionHost,
  markSessionActive,
  maybeAutoConnect,
  publishTabBadge,
  refusedHostKey,
  sendSessionInput,
  sendSessionResize,
  setSessionFailure,
  setSessionPage,
  setSessionTarget,
  takeSessionSeed,
  trustSessionHost,
  unmarkSessionActive,
  useSession,
  type SessionPage,
  type TerminalSession
} from './sessions';
import {
  SFTP_CONTAINER_MENU_TARGET,
  SFTP_ENTRY_MENU_TARGET,
  setSftpMenuBuilder,
  useMenuFocus,
  type ContextMenuService,
  type GetTriggerProps,
  type MenuAction,
  type MenuTarget
} from './menuFocus';
import { readSftpState, saveSftpState } from './tabState';
import { renderSftpView } from './views/sftp';
import { renderSftpFileView } from './views/sftpFile';
import { renderConfirmDialog, type ConfirmDialogProps } from './views/dialogs';
import { h, renderFailure, type El } from './views/shared';
// The pane lives in the xterm chunk: this import is the entry-side shell, and `TerminalView`
// keeps its name and props (see views/terminalRemote.ts). Static import of views/terminal
// here would re-bundle xterm into client.js and undo the split.
import { TerminalView } from './views/terminalRemote';
import type { TerminalEngine, TerminalEngineHooks } from './xtermEngine';

/** The `servers.list` reply, as this body needs it: which servers exist, and their encodings. */
interface ServerListResult {
  servers?: unknown;
}

/**
 * The fallback key for a body whose owner did not supply a tab id.
 *
 * A constant rather than a random value, because two renders that cannot name their tab are the
 * *same* tab as far as anything here can tell, and minting a key per render would leak a session
 * (and an SSH connection) per render.
 */
interface SftpMenuState {
  x: number;
  y: number;
  row?: SftpRow;
  targetDir: string;
}

interface NewFileDialogState {
  targetDir: string;
  name: string;
  error: string | null;
  busy: boolean;
}

const ANONYMOUS_KEY = 'anonymous';

/**
 * The file each tab had open, remembered across the frame's unmount.
 *
 * The pane itself is deliberately not persisted (a stale buffer would be worse than an empty
 * one), but the *identity* is cheap and is what makes a tab switch look like leaving the room
 * rather than losing it: come back to 文件 and the same file is read again from the server.
 * Keyed by the tab's bucket key, and dropped when the user closes the pane or the tab.
 */
const rememberedSftpFiles = new Map<string, { path: string; mode: SftpFileMode }>();

/** Drop a closed tab's remembered file; nothing can reopen that tab. */
export function forgetRememberedSftpFile(tabKey: string): void {
  rememberedSftpFiles.delete(tabKey);
}

/** A question waiting for an answer — the same shape the 资产 body uses, see its comment. */
interface PendingConfirm {
  request: Omit<ConfirmDialogProps, 't' | 'onConfirm' | 'onClose'>;
  resolve(answer: boolean): void;
}

export function AtTerminalSessionBody(props: Record<string, unknown> = {}): ReactElement {
  const t = React.useContext(BodyLocale);
  const key = typeof props.tabKey === 'string' && props.tabKey !== '' ? props.tabKey : ANONYMOUS_KEY;
  const requested = typeof props.serverId === 'string' ? props.serverId : '';
  const openMonitorTab =
    typeof props.openMonitorTab === 'function'
      ? (props.openMonitorTab as (options?: { serverId?: string; target?: 'hardware' | 'agent_execution' }) => boolean)
      : undefined;
  const openFileTab =
    typeof props.openFileTab === 'function'
      ? (props.openFileTab as (input: {
          sessionId: string;
          hostTerminalId: string;
          serverId: string;
          serverLabel: string;
          path: string;
          mode: SftpFileMode;
        }) => void)
      : undefined;

  /**
   * The host's shared menu, when present. Same two-probe rule as the assets body: the service
   * comes from `apply`/`ctx.get`, and the trigger factory is a root prop injected into every
   * Slot scope. Missing either keeps the local `att-menu` path below, which is what a 0.2.1
   * host runs.
   */
  const contextMenuValue = props.contextMenus;
  const contextMenus =
    typeof contextMenuValue === 'function'
      ? (contextMenuValue as () => ContextMenuService | undefined)()
      : contextMenuValue !== null && typeof contextMenuValue === 'object'
        ? (contextMenuValue as ContextMenuService)
        : undefined;
  const useContextMenu = props.useContextMenu as
    | (() => { getTriggerProps?: GetTriggerProps })
    | undefined;
  const getTriggerProps =
    contextMenus !== undefined && typeof useContextMenu === 'function'
      ? useContextMenu().getTriggerProps
      : undefined;
  const hostMenu = contextMenus !== undefined && typeof getTriggerProps === 'function';

  const session = useSession(key);

  /* --------------------------------- lifetime -------------------------------- */

  // The workspace store owns the tab's lifetime now: it calls `disposeSession` when the
  // tab closes, and plugin unload disposes the rest. This body must NOT end the session
  // on unmount — switching the main panel to the Conversation unmounts it while the
  // connection is still wanted.

  // Mark this session as active foreground tab while this body is mounted
  React.useEffect(() => {
    markSessionActive(key);
    return () => {
      unmarkSessionActive(key);
    };
  }, [key]);

  /**
   * Adopt what this tab was opened for.
   *
   * `serverId` is the workspace tab's own identity, written when the tab was opened (or
   * restored). The **seed** remains as a fallback for a body rendered outside the
   * workspace store (harness/tests, a future embedder), where the id can be absent on the
   * first render. `adoptSessionTarget` ignores both once the tab is in use, so a late
   * value cannot retarget a live connection.
   */
  React.useEffect(() => {
    if (requested !== '') {
      adoptSessionTarget(session, requested);
      return;
    }
    adoptSessionTarget(session, takeSessionSeed(session.createdAt), 'seed');
  }, [session, requested]);

  /**
   * Connect the moment this tab has a target — once per tab, not once per mount.
   *
   * Keyed on the target rather than run once on mount, because the target itself can arrive a render
   * later (see above): a mount-time `useRef` would latch the empty first read and never revisit it.
   * The one-shot half lives on the session (`autoConnected`), so returning to a live tab shows the
   * connection that is already there instead of replacing it — and is also what keeps React 18's
   * double-invoked effects from opening two PTYs for one tab.
   */
  React.useEffect(() => {
    maybeAutoConnect(session, session.serverId);
  }, [session, session.serverId]);

  // One line per mount, so the log says what the frame actually handed this body: the params it
  // could read, and whether the fallback had to stand in for them. `buffered` is what this tab has
  // to restore its screen with — it is read after the terminal view's own effect has replayed it
  // (child effects run first), so a non-zero value here means the switch back had history to draw.
  React.useEffect(() => {
    postDiagnostic(
      'info',
      `at-terminal session body mount key=${key} server=${requested || '(none)'} target=${session.serverId} buffered=${session.retainedBytes}/${session.retained.length}`,
      'session',
      null,
      null
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /* ---------------------------------- data ----------------------------------- */

  const serversState = useHostRead<ServerListResult>('servers.list', 0);
  const servers = serversState.kind === 'ok' ? serverViews(serversState.result) : [];
  const { settings, version: settingsVersion } = useUiSettings();
  const chosen = servers.find((server) => text(server.id) === session.serverId);

  /* ---------------------------------- badge ---------------------------------- */

  /**
   * Publish this tab's chip.
   *
   * Driven off state rather than off events so it cannot drift: any path that changes the
   * connection state or the selection updates the chip. A `problem` badge wins over `connecting`
   * because a refusal the user still has to act on is the more useful thing to see on a tab chip.
   *
   * The label comes from the server list, so nothing is published until that read lands — until
   * then the chip correctly falls back to the bare product name rather than showing a state dot
   * next to nothing. Note that a missing row must **not** clear the badge: the list is empty on
   * the first render of every mount, and clearing there is what used to make every background
   * chip forget its host the moment the user looked at another tab.
   */
  React.useEffect(() => {
    const server = servers.find((entry) => text(entry.id) === session.serverId);
    if (server === undefined) return;
    const badgeKind =
      session.failure !== null ? 'problem' : session.state.kind === 'connected' ? 'connected' : 'connecting';
    publishTabBadge(key, { label: server.label === '' ? server.host : server.label, kind: badgeKind });
  }, [key, servers, session, session.serverId, session.state.kind, session.failure]);

  /* ---------------------------------- files ---------------------------------- */

  /**
   * The file tree is a **read** of this session's PTY, so it has no session state of its own: the
   * root comes from `sftp.list`, and each expanded directory from one more `sftp.list` with a path.
   *
   * The one exception is `sftpVisited`, seeded from the session's remembered page: a tab the user
   * left on 文件 must come back to 文件, and the read has to be latched on for that first paint
   * instead of waiting for a page switch that will not come.
   */
  const [sftpRevision, setSftpRevision] = React.useState(0);
  const [sftpVisited, setSftpVisited] = React.useState(session.page === 'sftp');
  /** Set when the user picks an ancestor in the breadcrumb; null follows the terminal's cwd. */
  const [sftpBrowsePath, setSftpBrowsePath] = React.useState<string | null>(null);
  const [sftpBusy, setSftpBusy] = React.useState(false);
  const [sftpFailure, setSftpFailure] = React.useState<{ code: string; message: string } | null>(null);
  const [sftpExpanded, setSftpExpanded] = React.useState<string[]>(() => [
    ...(readSftpState(key)?.expanded ?? [])
  ]);
  const [sftpChildren, setSftpChildren] = React.useState<Record<string, SftpChildState | undefined>>({});

  /**
   * The file pane, the file it acts on, and the upload's progress.
   *
   * All three are per-mount, like the expansion state above, and for the same reason: the
   * frame unmounts a background tab's body, and an open editor in a tab nobody is looking at
   * is not state worth keeping alive — a stale buffer coming back would be worse than one
   * that came back empty, because it would silently be a copy of a file that moved on. The
   * **connection** is the part that has to survive, and it lives in `sessions.ts`.
   */
  const [sftpFile, setSftpFile] = React.useState<SftpFilePaneState | null>(null);
  const [sftpSelected, setSftpSelected] = React.useState<string | null>(null);
  const [sftpUploading, setSftpUploading] = React.useState(false);
  const [sftpDownloading, setSftpDownloading] = React.useState(false);
  const [sftpTransferProgress, setSftpTransferProgress] = React.useState<SftpTransferProgress | null>(null);
  const [sftpNotice, setSftpNotice] = React.useState<string | null>(null);
  const [sftpMenu, setSftpMenu] = React.useState<SftpMenuState | null>(null);
  const [newFileDialog, setNewFileDialog] = React.useState<NewFileDialogState | null>(null);
  const sftpUploadTargetRef = React.useRef<string>('');
  const sftpFileInputRef = React.useRef<HTMLInputElement | null>(null);

  /**
   * The panel's own width, measured rather than guessed from `window.innerWidth`.
   *
   * U3's split is a property of the sidebar column, not of the browser window: a 1400px
   * window can still hold a 380px sidebar, and the same window can hold a 700px one after
   * a drag. `ResizeObserver` reports the former and follows the latter without a resize
   * listener. Initial 0 means "not measured yet" and deliberately selects the single-column
   * branch — the pre-U3 layout — so the first paint can never be a broken split.
   */
  const sftpRootRef = React.useRef<HTMLElement | null>(null);
  const [sftpPanelWidth, setSftpPanelWidth] = React.useState(0);
  /**
   * The last layout tier reported to the diagnostics log, so a continuous drag writes one
   * line per crossing instead of one per animation frame. `tier` mirrors the `>= 560` rule
   * below; keep the two in step if the threshold ever moves.
   */
  const sftpTierRef = React.useRef<string | null>(null);
  React.useEffect(() => {
    const node = sftpRootRef.current;
    if (node === null || typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect?.width;
      if (typeof width === 'number' && width > 0) {
        setSftpPanelWidth(width);
        const tier = width >= 560 ? 'split' : 'single';
        if (sftpTierRef.current !== tier) {
          sftpTierRef.current = tier;
          postDiagnostic('info', `sftp panel width ${Math.round(width)}px -> ${tier} layout (>=560 = tree+preview)`, 'sftp-layout', null, null);
        }
      }
    });
    observer.observe(node);
    return () => {
      observer.disconnect();
    };
  }, []);

  /* ------------------------------ the confirm box ---------------------------- */

  /**
   * One question at a time, answered through a promise.
   *
   * The promise is what makes the upload path work: `sftp.upload` refuses an existing path, and
   * asking about file 3 of 7 has to suspend that loop rather than freeze the page. The three
   * destructive actions here (删除远端文件, 覆盖上传, 丢弃未保存的编辑) all go through this one
   * dialog, so the panel has exactly one Escape/Tab/focus behaviour to get right.
   */
  const [confirm, setConfirm] = React.useState<PendingConfirm | null>(null);

  function requestConfirm(
    request: Omit<ConfirmDialogProps, 't' | 'onConfirm' | 'onClose'>
  ): Promise<boolean> {
    return new Promise<boolean>((resolve) => setConfirm({ request, resolve }));
  }

  function answerConfirm(answer: boolean): void {
    const pending = confirm;
    if (pending === null) return;
    setConfirm(null);
    pending.resolve(answer);
  }

  /*
   * The SFTP tree's context menu uses the same behaviour as the asset list's — focus in, Escape
   * back out, close on scroll. It was a second hand-written effect with the same three omissions.
   */
  const sftpMenuFocus = useMenuFocus(sftpMenu !== null, () => setSftpMenu(null));

  // Scoped to *this* session's terminal. Without the id the host falls back to "the newest live
  // session", which is a coin toss once two tabs are connected and would show tab A's files under
  // tab B. `sftpRevision` rides along so a reconnect (which mints a new host terminalId) re-reads
  // the tree instead of keeping the dead session's listing.
  const sftpScope = React.useMemo(
    () => ({
      terminalId: session.hostTerminalId,
      revision: sftpRevision,
      ...(sftpBrowsePath === null ? {} : { path: sftpBrowsePath })
    }),
    [session.hostTerminalId, sftpRevision, sftpBrowsePath]
  );
  const sftpState = useHostRead<unknown>('sftp.list', sftpRevision, sftpVisited, sftpScope);
  const sftpList = sftpState.kind === 'ok' ? sftpListing(sftpState.result) : null;

  /** Read one directory below the root. Failures stay on that directory, not on the tree. */
  async function fetchSftpChildren(path: string): Promise<void> {
    const terminalId = session.hostTerminalId;
    setSftpChildren((current) => ({ ...current, [path]: { kind: 'pending' } }));
    try {
      const child = sftpListing(await callRpc('sftp.list', { path, terminalId }));
      setSftpChildren((current) => ({ ...current, [path]: { kind: 'ok', entries: child.entries } }));
    } catch (error) {
      const failure = asFailure(error);
      setSftpChildren((current) => ({
        ...current,
        [path]: { kind: 'failed', code: failure.code, message: failure.message }
      }));
    }
  }

  function toggleSftpDirectory(path: string): void {
    const isOpen = sftpExpanded.includes(path);
    setSftpExpanded(isOpen ? sftpExpanded.filter((value) => value !== path) : [...sftpExpanded, path]);
    // Fetched once per directory: collapsing and reopening must not hit the server again, which is
    // why the cache is only dropped by an explicit refresh.
    if (!isOpen && sftpChildren[path] === undefined) void fetchSftpChildren(path);
  }

  /* ------------------- what survives a tab switch (UI2-11) ------------------- */

  /**
   * The expansion list and the reading position, kept outside React.
   *
   * The frame unmounts a background tab's body, so `useState` alone lost both the moment the
   * user glanced at the terminal: they came back to a collapsed tree scrolled to the top, and
   * re-opening `/root/docker` meant re-reading every level above it.
   *
   * The **children cache is deliberately not restored** — only the paths. A cached listing from
   * before the unmount can be minutes old, and a tree that looks expanded but shows a stale file
   * list is worse than one that re-reads: the re-read is visible (pending rows), the staleness is
   * not. `body.ts` stores the same shape for the asset list.
   */
  const sftpScrollTopRef = React.useRef<number>(readSftpState(key)?.scrollTop ?? 0);
  const sftpScrollRef = React.useRef<HTMLElement | null>(null);

  React.useEffect(() => {
    saveSftpState(key, { expanded: sftpExpanded, scrollTop: sftpScrollTopRef.current });
  }, [key, sftpExpanded]);

  /**
   * Re-read the layers the restored list says are open.
   *
   * Keyed on the root read landing rather than running once on mount, for the same reason the
   * asset list is: on the first paint the tree has no rows, so "expand /root/docker" has nothing
   * to attach to. It also does the work `reloadSftp` relies on — that function drops the children
   * cache and expects the open directories to be fetched again, which nothing used to do.
   */
  React.useEffect(() => {
    if (sftpState.kind !== 'ok') return;
    for (const path of sftpExpanded) {
      if (sftpChildren[path] === undefined) void fetchSftpChildren(path);
    }
    // `sftpChildren` is read but not depended on: the body sets it to `pending` on the way in, and
    // depending on it would re-run this effect on every child read that lands.
  }, [sftpState.kind, sftpRevision, sftpExpanded]);

  /** Put the tree back where the user left it, once it has rows to scroll. */
  React.useEffect(() => {
    if (sftpState.kind !== 'ok') return;
    const node = sftpScrollRef.current;
    if (node === null) return;
    node.scrollTop = sftpScrollTopRef.current;
  }, [sftpState.kind]);

  /**
   * Reopen the tab's last file after the frame remounted this body.
   *
   * One shot per mount, and only when the session itself remembered 文件 as its page. The
   * effect must not depend on `sftpFile`: its own read updates that state, and depending on it
   * would make the effect retry forever. `openSftpFile` is a function declaration, so it is
   * hoisted and safe to name here.
   */
  const sftpFileRestoredRef = React.useRef(false);
  React.useEffect(() => {
    if (sftpFileRestoredRef.current) return;
    sftpFileRestoredRef.current = true;
    if (session.page !== 'sftp' || sftpFile !== null) return;
    const remembered = rememberedSftpFiles.get(key);
    if (remembered !== undefined) openSftpFile(remembered.path, remembered.mode);
    // Mount-once by design: `key` is the tab identity, `session.page` is its restored page.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /**
   * Re-read the tree. `dropCache` is the difference between 刷新 and re-entering the page: the host
   * caches listings for 20 seconds, so a refresh that did not invalidate would show the user the
   * state they were trying to get away from.
   */
  function reloadSftp(dropCache: boolean): void {
    if (dropCache) {
      void callRpc('sftp.refresh', { terminalId: session.hostTerminalId }).catch((error: unknown) =>
        setSftpFailure(asFailure(error))
      );
    }
    setSftpFailure(null);
    // The notice described the previous listing ("uploaded 2 files"); leaving it up over a
    // fresh read would attribute it to the wrong state.
    setSftpNotice(null);
    // Children were read against the previous root; re-reading them is the only way the expanded
    // tree stays truthful, so they are dropped and refetched for the open ones.
    setSftpChildren({});
    setSftpRevision((value) => value + 1);
  }

  /* ---------------------------------- files ---------------------------------- */

  /**
   * Read one remote file into the pane.
   *
   * `mode` is what the user asked for, and it is carried through to the pane rather than
   * being decided here: whether a file can actually be **edited** depends on facts only the
   * read knows (its size on the server, whether it is text), and the pane is where those
   * facts are rendered. Deciding here would mean a second copy of the same rule.
   */
  function openSftpFile(path: string, mode: SftpFileMode): void {
    setSftpSelected(path);
    setSftpFailure(null);
    if (openFileTab !== undefined) {
      const serverLabel = chosen === undefined ? session.serverId : (chosen.label === '' ? chosen.host : chosen.label);
      openFileTab({
        sessionId: key,
        hostTerminalId: session.hostTerminalId,
        serverId: session.serverId,
        serverLabel,
        path,
        mode
      });
      return;
    }
    // The identity is remembered here, not on read success: a read that fails is still the
    // file the user tried to open, and coming back should retry that file rather than a blank
    // tree.
    rememberedSftpFiles.set(key, { path, mode });
    setSftpFile({ kind: 'pending', path, mode });
    callRpc('sftp.readFile', { path, terminalId: session.hostTerminalId }).then(
      (result) => {
        const file = sftpFileText(result);
        setSftpFile((current) => {
          if (current === null || current.kind !== 'pending' || current.path !== path) return current;
          postDiagnostic('info', `sftp preview opened: ${path} (${mode}, ${file.text.length} chars) at panel ${Math.round(sftpPanelWidth)}px -> ${sftpPanelWidth >= 560 ? 'split tree+preview' : 'single column'}`, 'sftp-preview', null, null);
          return { kind: 'ready', path, mode, file, draft: file.text, dirty: false, save: { kind: 'idle' } };
        });
      },
      (error: unknown) => {
        const failure = asFailure(error);
        setSftpFile((current) =>
          current === null || current.kind !== 'pending' || current.path !== path
            ? current
            : { kind: 'failed', path, mode, code: failure.code, message: failure.message }
        );
        postDiagnostic('warn', `sftp preview failed: ${path} (${failure.code ?? 'error'})`, 'sftp-preview', null, null);
      }
    );
  }

  /** Switch the same file into the editor. No re-read: the buffer is the file we already have. */
  function editSftpFile(): void {
    setSftpFile((pane) =>
      pane === null || pane.kind !== 'ready' ? pane : { ...pane, mode: 'edit', save: { kind: 'idle' } }
    );
  }

  /** Throw the buffer away and go back to reading. */
  function revertSftpFile(): void {
    setSftpFile((pane) =>
      pane === null || pane.kind !== 'ready'
        ? pane
        : { ...pane, mode: 'view', draft: pane.file.text, dirty: false, save: { kind: 'idle' } }
    );
  }

  /**
   * Close the file pane, asking first when the buffer is dirty.
   *
   * One function for the 返回 button, Escape and (future) any other close gesture, so the
   * dirty guard cannot be present on one route and missing on another. Cancelling leaves the
   * buffer exactly as it was — that is the difference between a question and a notification.
   */
  function closeSftpFile(): void {
    const pane = sftpFile;
    void (async () => {
      if (pane !== null && pane.kind === 'ready' && pane.dirty) {
        const discard = await requestConfirm({
          title: t('dialog.confirmDiscardTitle'),
          message: t('sftp.discardConfirm', { name: pane.path }),
          confirmLabel: t('sftp.discard'),
          danger: true
        });
        if (!discard) return;
      }
      rememberedSftpFiles.delete(key);
      setSftpFile(null);
    })();
  }

  /**
   * Escape returns to the tree. In the wide split the tree is already beside the pane, so
   * this closes the preview and the tree simply fills the row; in the narrow single column
   * it closes the file page back to the tree, which is the pre-U3 behaviour.
   *
   * Overlays win: a dialog, confirm box or local menu that is open consumes Escape itself,
   * and `defaultPrevented` is checked for the same reason.
   */
  React.useEffect(() => {
    if (sftpFile === null || session.page !== 'sftp') return undefined;
    if (typeof document === 'undefined') return undefined;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if (confirm !== null || newFileDialog !== null || sftpMenu !== null) return;
      event.preventDefault();
      closeSftpFile();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
    };
    // `closeSftpFile` deliberately not a dep: it closes over the current pane, and the effect
    // re-registers whenever that pane changes below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sftpFile, session.page, confirm, newFileDialog, sftpMenu]);

  function draftSftpFile(value: string): void {
    setSftpFile((pane) =>
      pane === null || pane.kind !== 'ready' ? pane : { ...pane, draft: value, dirty: value !== pane.file.text }
    );
  }

  /**
   * Write the buffer back.
   *
   * The conflict check is the Host's (`sftp.writeFile` compares the stat this read reported),
   * and this side's only job is to make the refusal **askable**: a `sftp-conflict` becomes a
   * question with an explicit 覆盖 action rather than a dead end. Everything else is a plain
   * failure, because there is nothing for the user to decide.
   */
  function saveSftpFile(overwrite: boolean): void {
    const pane = sftpFile;
    if (pane === null || pane.kind !== 'ready') return;
    const savedDraft = pane.draft;
    setSftpFile({ ...pane, save: { kind: 'pending' } });
    callRpc('sftp.writeFile', {
      path: pane.path,
      text: savedDraft,
      eol: pane.file.eol,
      expectedSize: pane.file.size,
      expectedModifiedAt: pane.file.modifiedAt,
      overwrite,
      terminalId: session.hostTerminalId
    }).then(
      (result) => {
        const written = sftpWriteResult(result);
        setSftpFile((current) =>
          current === null || current.kind !== 'ready' || current.path !== pane.path
            ? current
            : {
                ...current,
                // The stat the *server* reported, not the size of the buffer: a CRLF file
                // written back is larger than the LF-only text that produced it, and the
                // next save must be checked against what is really there.
                file: { ...current.file, text: savedDraft, size: written.size, modifiedAt: written.modifiedAt },
                dirty: current.draft !== savedDraft,
                save: { kind: 'saved', size: written.size }
              }
        );
        // The row's size and mtime changed; the tree's cached listing still holds the old
        // ones, and a stale size next to a file the user just edited is a visible lie.
        setSftpRevision((value) => value + 1);
      },
      (error: unknown) => {
        const failure = asFailure(error);
        setSftpFile((current) =>
          current === null || current.kind !== 'ready' || current.path !== pane.path
            ? current
            : {
                ...current,
                save:
                  failure.code === 'sftp-conflict'
                    ? { kind: 'conflict', message: failure.message }
                    : { kind: 'failed', ...failure }
              }
        );
      }
    );
  }

  /**
   * Turn the Host's base64 into the Blob `fileActions.save` expects.
   *
   * `Uint8Array.fromBase64` is the fast path on Node 24/modern Chromium; the `atob` loop is
   * the browser fallback. Nothing here decodes to a string: the bytes must survive intact,
   * which is the whole reason the Host sends base64 rather than text.
   */
  function base64Blob(base64: string): Blob {
    let bytes: Uint8Array;
    if (typeof (Uint8Array as unknown as { fromBase64?: (value: string) => Uint8Array }).fromBase64 === 'function') {
      bytes = (Uint8Array as unknown as { fromBase64: (value: string) => Uint8Array }).fromBase64(base64);
    } else {
      const binary = atob(base64);
      bytes = new Uint8Array(binary.length);
      for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
    }
    return new Blob([bytes as unknown as BlobPart], { type: 'application/x-at-terminal-file' });
  }

  /**
   * Save one downloaded remote file, preferring the host's file service.
   *
   * Returns `saved` only when a native save reports a destination — the sole case that may
   * show a local path. `requested` is a browser download (destination unknown), `cancelled`
   * is the user closing the dialog, and `fallback` is the old anchor path used when the
   * service is absent or throws. The fallback is not an error: the bytes are in hand and
   * refusing to write them because a newer host service misbehaved would be a regression.
   */
  async function saveRemoteBytes(
    name: string,
    base64: string
  ): Promise<{ status: 'saved' | 'requested' | 'cancelled' | 'fallback'; path?: string }> {
    const fileActions: FileActionsService | undefined = fileActionsFrom(props);
    if (fileActions === undefined) {
      // No `fileActions` service (an older host, or the context-menu/file-actions client
      // plugin was not loaded): the anchor fallback is the old behaviour, not a failure.
      postDiagnostic('info', `download ${name}: fileActions absent, using saveBytes fallback`, 'sftp-download', null, null);
      saveBytes(name, base64);
      return { status: 'fallback' };
    }
    try {
      const result = await fileActions.save(
        {
          read: async () => base64Blob(base64),
          name,
          mediaType: 'application/x-at-terminal-file'
        },
        'download'
      );
      if (result.status === 'cancelled') {
        postDiagnostic('info', `download ${name}: fileActions cancelled by the user`, 'sftp-download', null, null);
        return { status: 'cancelled' };
      }
      if (result.status === 'saved') {
        postDiagnostic('info', `download ${name}: saved to ${String(result.path ?? '(no path)')}`, 'sftp-download', null, null);
        return { status: 'saved', path: result.path };
      }
      // A browser download: the destination is the browser's, not a path we can name. Recorded
      // so a "the download did nothing" report can be told apart from "the click never reached us".
      postDiagnostic('info', `download ${name}: requested (browser download, fileActions present)`, 'sftp-download', null, null);
      return { status: 'requested' };
    } catch (error) {
      postDiagnostic(
        'warn',
        `fileActions.save failed; falling back to saveBytes: ${String((error as Error)?.message ?? error)}`,
        'sftp-download',
        null,
        null
      );
      saveBytes(name, base64);
      return { status: 'fallback' };
    }
  }

  /** Ask the Host for a file's bytes and hand them to the browser. */
  function downloadSftpFile(path: string): void {
    const fileName = path.split('/').filter(Boolean).pop() || 'remote-file';
    const transferId = `sftp-dl-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    setSftpDownloading(true);
    setSftpFailure(null);
    setSftpTransferProgress({
      kind: 'download',
      name: fileName,
      loaded: 0,
      total: 0,
      percent: 0,
      detail: t('sftp.downloading')
    });

    const stopProgress = listenSftpProgress(transferId, ({ loaded, total, percent }) => {
      const detail = total > 0
        ? `${formatFileSize(loaded)} / ${formatFileSize(total)}`
        : formatFileSize(loaded);
      setSftpTransferProgress({
        kind: 'download',
        name: fileName,
        loaded,
        total,
        percent,
        detail
      });
    });

    callRpc(
      'sftp.download',
      { path, terminalId: session.hostTerminalId, transferId }
    ).then(
      async (result) => {
        stopProgress();
        const payload = (result ?? {}) as { name?: unknown; base64?: unknown; size?: unknown };
        const name = typeof payload.name === 'string' && payload.name !== '' ? payload.name : fileName;
        const size = typeof payload.size === 'number' ? payload.size : 0;
        try {
          const outcome = await saveRemoteBytes(
            name,
            typeof payload.base64 === 'string' ? payload.base64 : ''
          );
          // A native cancel is the user saying no: no success line, no failure line, and no
          // fallback download behind their back.
          if (outcome.status === 'cancelled') {
            setSftpTransferProgress(null);
            setSftpDownloading(false);
            return;
          }
          setSftpTransferProgress({
            kind: 'download',
            name,
            loaded: size,
            total: size,
            percent: 100,
            detail: `${formatFileSize(size)} / ${formatFileSize(size)}`
          });
          setTimeout(() => {
            setSftpTransferProgress(null);
            setSftpDownloading(false);
          }, 800);
          const done = t('sftp.downloadDone', { name, size: formatFileSize(size) });
          // Only a native save knows where the file went; a browser `requested` download
          // must not claim a path it cannot know.
          setSftpNotice(
            outcome.status === 'saved' && typeof outcome.path === 'string' && outcome.path !== ''
              ? `${done} ${outcome.path}`
              : done
          );
        } catch (error) {
          setSftpTransferProgress(null);
          setSftpDownloading(false);
          setSftpFailure(asFailure(error));
        }
      },
      (error: unknown) => {
        stopProgress();
        setSftpTransferProgress(null);
        setSftpDownloading(false);
        setSftpFailure(asFailure(error));
      }
    );
  }

  /**
   * Move picked local files to the directory the tree is showing.
   *
   * One RPC per file rather than one batch call, and that is a deliberate limit rather than
   * an oversight: the channel's request body is capped, while a `multiple` pick can
   * legitimately be a directory's worth of files. Batching would either raise that cap for
   * every caller or fail the whole selection on its largest member; per-file keeps each
   * request inside the budget and lets the good ones land.
   *
   * A collision is asked about, not assumed: `sftp.upload` refuses an existing destination,
   * and the answer here is a plain confirm — the same shape 删除 uses on the 资产 page, so
   * the panel has one way of asking a yes/no question rather than two.
   */
  function uploadSftpFiles(files: File[], directory: string): void {
    if (directory === '') return;
    setSftpUploading(true);
    setSftpFailure(null);
    setSftpNotice(null);

    const uploadOne = async (file: File, fileIndex: number, totalFiles: number): Promise<string | null> => {
      const target = uploadTargetPath(directory, file.name);
      setSftpTransferProgress({
        kind: 'upload',
        name: file.name,
        loaded: 0,
        total: file.size,
        percent: 0,
        detail: totalFiles > 1 ? `(${fileIndex + 1}/${totalFiles}) 0%` : '0%'
      });
      let base64: string;
      try {
        base64 = await readFileAsBase64(file);
      } catch (error) {
        return `${file.name}: ${asFailure(error).message}`;
      }
      const send = async (overwrite: boolean): Promise<unknown> => {
        const transferId = `sftp-ul-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
        const stopProgress = listenSftpProgress(transferId, ({ loaded, total, percent }) => {
          const effectiveTotal = total > 0 ? total : file.size;
          const fileLoaded = effectiveTotal > 0 ? Math.min(file.size, Math.round((loaded / effectiveTotal) * file.size)) : file.size;
          const prefix = totalFiles > 1 ? `(${fileIndex + 1}/${totalFiles}) ` : '';
          const detail = `${prefix}${formatFileSize(fileLoaded)} / ${formatFileSize(file.size)}`;
          setSftpTransferProgress({
            kind: 'upload',
            name: file.name,
            loaded: fileLoaded,
            total: file.size,
            percent,
            detail
          });
        });
        try {
          return await callRpc(
            'sftp.upload',
            { path: target, base64, terminalId: session.hostTerminalId, overwrite, transferId }
          );
        } finally {
          stopProgress();
        }
      };
      try {
        await send(false);
        return null;
      } catch (error) {
        const failure = asFailure(error);
        if (failure.code !== 'sftp-conflict') return `${file.name}: ${failure.message}`;
        // The question names the file and the destination, because the answer is "replace the
        // thing at this path" and the row the user picked is no longer on screen behind the
        // dialog. A refusal is recorded as `uploadSkipped`, so the notice at the end accounts
        // for every file in the selection rather than silently dropping one.
        const confirmed = await requestConfirm({
          title: t('dialog.confirmUploadTitle'),
          message: t('sftp.uploadConflict', { path: target }),
          confirmLabel: t('sftp.overwrite'),
          danger: true
        });
        if (!confirmed) return t('sftp.uploadSkipped', { name: file.name });
        try {
          await send(true);
          return null;
        } catch (retry: unknown) {
          return `${file.name}: ${asFailure(retry).message}`;
        }
      }
    };

    void (async () => {
      let uploaded = 0;
      const problems: string[] = [];
      const totalFiles = files.length;
      for (let i = 0; i < totalFiles; i += 1) {
        const file = files[i];
        const problem = await uploadOne(file, i, totalFiles);
        if (problem === null) uploaded += 1;
        else problems.push(problem);
      }
      setSftpTransferProgress(null);
      setSftpUploading(false);
      // Re-read even on a total failure: a partial success still changed the directory, and
      // the 20-second listing cache would otherwise show the user the state they just left.
      reloadSftp(true);
      setSftpNotice(
        problems.length === 0
          ? t('sftp.uploadDone', { count: uploaded })
          : [t('sftp.uploadDone', { count: uploaded }), ...problems].join(' · ')
      );
    })();
  }

  /** Re-root the tree at one ancestor, without moving the server-side cwd. */
  function navigateSftp(path: string): void {
    setSftpFailure(null);
    setSftpExpanded([]);
    setSftpChildren({});
    setSftpBrowsePath(path);
    setSftpRevision((value) => value + 1);
  }

  async function goUpSftp(): Promise<void> {
    setSftpBusy(true);
    setSftpFailure(null);
    try {
      // While a breadcrumb has detached the view from the terminal's cwd, `sftp.goUp` would
      // move the *server* directory — the wrong layer. Walk one level up in the browsing path.
      if (sftpBrowsePath !== null) {
        const current = sftpList?.path || sftpBrowsePath;
        const parent = dirname(current);
        setSftpExpanded([]);
        setSftpChildren({});
        setSftpBrowsePath(parent === current || parent === '' ? '/' : parent);
        setSftpRevision((value) => value + 1);
        return;
      }
      await callRpc('sftp.goUp', { terminalId: session.hostTerminalId });
      setSftpExpanded([]);
      setSftpChildren({});
      setSftpRevision((value) => value + 1);
    } catch (error) {
      setSftpFailure(asFailure(error));
    } finally {
      setSftpBusy(false);
    }
  }

  function copyRemotePath(path: string): void {
    setSftpMenu(null);
    const write = typeof navigator !== 'undefined' ? navigator.clipboard?.writeText(path) : undefined;
    if (write !== undefined) void write.catch(() => undefined);
    setSftpNotice(t('sftp.copiedPath', { path }));
  }

  /**
   * The captured target for one tree row. Plain JSON only: the row object, its handlers and
   * the session are not serializable and would outlive the listing they belong to.
   */
  function sftpTargetFor(row: SftpRow): MenuTarget {
    const root = sftpList === null ? '' : sftpList.path || sftpList.rootPath;
    if (row.kind === 'parent') {
      return {
        kind: SFTP_ENTRY_MENU_TARGET,
        value: { tabKey: key, terminalId: session.hostTerminalId, rowKind: 'parent', targetDir: root }
      };
    }
    if (row.kind === 'entry' && row.entry !== undefined) {
      const entry = row.entry;
      return {
        kind: SFTP_ENTRY_MENU_TARGET,
        value: {
          tabKey: key,
          terminalId: session.hostTerminalId,
          rowKind: 'entry',
          entryType: entry.type,
          path: entry.path,
          name: entry.name,
          targetDir: entry.type === 'directory' ? entry.path : dirname(entry.path)
        }
      };
    }
    return sftpContainerTarget();
  }

  function sftpContainerTarget(): MenuTarget {
    return {
      kind: SFTP_CONTAINER_MENU_TARGET,
      value: {
        tabKey: key,
        terminalId: session.hostTerminalId,
        rowKind: 'container',
        targetDir: sftpList?.rootPath ?? ''
      }
    };
  }

  /**
   * Host-menu actions for one captured SFTP target.
   *
   * The value names a row but never carries the row's mutable data; `sftpList` is read again
   * at open time, so an action that fires after a refresh names the path that is actually in
   * the tree (or nothing, if the listing is no longer live). This mirrors the local menu's
   * branch structure exactly — the same five/six items in the same order.
   */
  function sftpMenuActions(value: Record<string, unknown>): MenuAction[] {
    const listing = sftpList;
    if (listing === null || listing.kind !== 'active') return [];
    const rowKind = text(value.rowKind);
    const targetDir = text(value.targetDir);
    const path = text(value.path);
    const name = text(value.name);
    if (rowKind === 'parent') {
      return [
        { id: 'up', label: t('sftp.goUp'), run: () => void goUpSftp() },
        { id: 'refresh', label: t('toolbar.refresh'), run: () => reloadSftp(true) }
      ];
    }
    if (rowKind === 'entry') {
      if (text(value.entryType) === 'directory') {
        return [
          { id: 'new-file', label: t('sftp.newFile'), run: () => openNewFileDialog(path) },
          { id: 'upload', label: t('sftp.uploadHere'), run: () => triggerUpload(path) },
          { id: 'refresh', label: t('toolbar.refresh'), run: () => reloadSftp(true) },
          { id: 'copy-path', label: t('sftp.copyPath'), run: () => copyRemotePath(path) },
          { id: 'delete', label: t('sftp.delete'), run: () => deleteRemoteItem(path, name), danger: true }
        ];
      }
      return [
        { id: 'view', label: t('sftp.view'), run: () => openSftpFile(path, 'view') },
        { id: 'edit', label: t('sftp.edit'), run: () => openSftpFile(path, 'edit') },
        { id: 'download', label: t('sftp.download'), run: () => downloadSftpFile(path) },
        { id: 'new-file', label: t('sftp.newFile'), run: () => openNewFileDialog(dirname(path)) },
        { id: 'copy-path', label: t('sftp.copyPath'), run: () => copyRemotePath(path) },
        { id: 'delete', label: t('sftp.delete'), run: () => deleteRemoteItem(path, name), danger: true }
      ];
    }
    const actions: MenuAction[] = [
      { id: 'new-file', label: t('sftp.newFile'), run: () => openNewFileDialog(targetDir) },
      { id: 'upload', label: t('sftp.upload'), run: () => triggerUpload(targetDir) }
    ];
    if (listing.rootPath !== '' && listing.rootPath !== '/') {
      actions.push({ id: 'up', label: t('sftp.goUp'), run: () => void goUpSftp() });
    }
    actions.push({ id: 'refresh', label: t('toolbar.refresh'), run: () => reloadSftp(true) });
    return actions;
  }

  React.useEffect(() => {
    if (!hostMenu) return undefined;
    return setSftpMenuBuilder(key, sftpMenuActions);
  });

  function triggerUpload(targetDir: string): void {
    setSftpMenu(null);
    sftpUploadTargetRef.current = targetDir;
    if (sftpFileInputRef.current !== null) {
      sftpFileInputRef.current.click();
    } else if (typeof document !== 'undefined') {
      const input = document.querySelector<HTMLInputElement>('[data-at-terminal-action="sftp-menu-upload-input"]');
      input?.click();
    }
  }

  function deleteRemoteItem(path: string, name: string): void {
    setSftpMenu(null);
    void (async () => {
      const confirmed = await requestConfirm({
        title: t('dialog.confirmDeleteTitle'),
        message: t('sftp.deleteConfirm', { name }),
        confirmLabel: t('sftp.delete'),
        danger: true
      });
      if (!confirmed) return;
      setSftpBusy(true);
      setSftpFailure(null);
      callRpc('sftp.delete', { path, terminalId: session.hostTerminalId })
        .then(
          () => {
            if (sftpSelected === path) setSftpSelected(null);
            if (sftpFile?.path === path) setSftpFile(null);
            setSftpNotice(t('sftp.deleteDone', { name }));
            reloadSftp(true);
          },
          (error: unknown) => setSftpFailure(asFailure(error))
        )
        .finally(() => setSftpBusy(false));
    })();
  }

  function openNewFileDialog(targetDir: string): void {
    setSftpMenu(null);
    setNewFileDialog({ targetDir, name: '', error: null, busy: false });
  }

  async function submitNewFile(): Promise<void> {
    if (newFileDialog === null || newFileDialog.busy) return;
    const trimmed = newFileDialog.name.trim();
    if (trimmed === '') return;
    const fullPath = joinRemotePath(newFileDialog.targetDir, trimmed);
    setNewFileDialog((prev) => (prev ? { ...prev, busy: true, error: null } : null));
    try {
      await callRpc('sftp.createFile', { path: fullPath, terminalId: session.hostTerminalId });
      setNewFileDialog(null);
      setSftpNotice(t('sftp.createDone', { name: trimmed }));
      reloadSftp(true);
      openSftpFile(fullPath, 'edit');
    } catch (error) {
      const failure = asFailure(error);
      setNewFileDialog((prev) => (prev ? { ...prev, busy: false, error: failure.message } : null));
    }
  }

  /**
   * Switching to 文件 re-reads. A terminal may have connected or dropped while the user was on
   * another page, and the host half only knows the terminals it was told about — so the page's
   * first paint after a switch is the moment its answer can be stale.
   *
   * Leaving 文件 while the editor holds unsaved text asks first, and that is a correctness point
   * rather than a courtesy: the pane is torn down with the page, so switching to 终端 used to
   * discard a half-written file with no way back and no question asked. The guard is on the
   * **page switch** and not only on the pane's 关闭 button, because the nav is the shorter path
   * and therefore the one a user actually takes.
   */
  function changePage(next: SessionPage): void {
    if (next !== 'sftp' && sftpFile !== null && sftpFile.kind === 'ready' && sftpFile.dirty) {
      void (async () => {
        const discard = await requestConfirm({
          title: t('dialog.confirmDiscardTitle'),
          message: t('sftp.discardConfirm', { name: sftpFile.path }),
          confirmLabel: t('sftp.discard'),
          danger: true
        });
        if (!discard) return;
        applyPage(next);
      })();
      return;
    }
    applyPage(next);
  }

  /** The page switch itself, once anything that had to be asked has been answered. */
  function applyPage(next: SessionPage): void {
    setSessionPage(session, next);
    if (next !== 'sftp') {
      // Leaving 文件 closes the file pane. The pane belongs to the 文件 page rather than to
      // the tab, so a half-written buffer waiting behind 终端 is a thing the user cannot see
      // and did not ask to keep.
      setSftpFile(null);
      setSftpMenu(null);
      setNewFileDialog(null);
      return;
    }
    setSftpVisited(true);
    reloadSftp(false);
    // Coming back to 文件 restores the file the tab had open. The buffer was dropped on the
    // way out (deliberately), so this is a fresh read — the identity is what survives.
    const remembered = rememberedSftpFiles.get(key);
    if (remembered !== undefined && sftpFile === null) {
      openSftpFile(remembered.path, remembered.mode);
    }
  }

  /* --------------------------------- engine ---------------------------------- */

  // Stable engine hooks: the engine captures them at creation, so they route through refs rather
  // than closing over one render's functions.
  const inputHandlerRef = React.useRef<(data: string) => void>(() => undefined);
  const resizeHandlerRef = React.useRef<(rows: number, cols: number) => void>(() => undefined);
  const hooksRef = React.useRef<TerminalEngineHooks | null>(null);
  let hooks = hooksRef.current;
  if (hooks === null) {
    hooks = {
      onInput: (data) => inputHandlerRef.current(data),
      onResize: (rows, cols) => resizeHandlerRef.current(rows, cols)
    };
    hooksRef.current = hooks;
  }
  inputHandlerRef.current = (data: string) => sendSessionInput(session, data);
  resizeHandlerRef.current = (rows: number, cols: number) => sendSessionResize(session, rows, cols);

  const engineRef = React.useRef<TerminalEngine | null>(null);

  /**
   * The engine attached or left. Either way the **session** is what holds the connection, so this
   * is a hand-off rather than a lifecycle: on attach the session replays everything it buffered
   * while this tab was in the background, and on detach it goes on keeping them.
   */
  function onEngine(engine: TerminalEngine | null): void {
    const previous = engineRef.current;
    engineRef.current = engine;
    if (engine === null) {
      if (previous !== null) detachEngine(session, previous);
      return;
    }
    // Encoding before the replay: the retained chunks are raw bytes and go through this decoder,
    // so setting it afterwards would render the tab's history in the wrong charset.
    engine.setEncoding(chosen?.encoding);
    attachEngine(session, engine);
  }

  /* ---------------------------------- trust ---------------------------------- */

  const [trustPending, setTrustPending] = React.useState(false);
  const refusal = refusedHostKey(session);

  /** Accept or forget a host key, then let the session reconnect — one decision, not three steps. */
  function runTrust(action: (target: TerminalSession) => Promise<void>): void {
    if (trustPending) return;
    setTrustPending(true);
    action(session).then(
      () => setTrustPending(false),
      (error: unknown) => {
        setTrustPending(false);
        setSessionFailure(session, { ...asFailure(error), fingerprint: '' });
      }
    );
  }

  /* --------------------------------- render ---------------------------------- */

  const banners: unknown[] = [];
  if (session.connectError !== null) {
    banners.push(
      h(
        'div',
        { key: 'connect-error', className: 'att-banner', 'data-at-terminal-validation': 'terminal' },
        // `connectError` is an i18n **key**, not a sentence: the registry has no translator, and
        // resolving it here is the same rule the rest of the panel follows.
        t(session.connectError)
      )
    );
  }
  if (session.failure !== null) {
    banners.push(h('div', { key: 'term-error' }, renderFailure(t, session.failure)));
    if (refusal !== null) {
      banners.push(
        h(
          'div',
          { key: 'trust', className: 'att-banner info' },
          h(
            'div',
            { 'data-at-terminal-fingerprint': refusal.fingerprint },
            t('terminal.fingerprint', { fingerprint: refusal.fingerprint })
          ),
          h(
            'div',
            { className: 'att-banner-actions' },
            h(
              'button',
              {
                type: 'button',
                className: 'att-btn',
                disabled: trustPending,
                onClick: () => runTrust(trustSessionHost),
                'data-at-terminal-action': 'term-trust'
              },
              t('terminal.trust')
            ),
            trustPending ? h('span', { className: 'att-chip' }, t('terminal.trustPending')) : null,
            // Only when the recorded key *disagrees* with the host: an entry recorded under the
            // wrong address reports `host-key-changed` forever, and the only other way out of that
            // would be to accept whatever fingerprint appeared next.
            refusal.code === 'host-key-changed'
              ? h(
                  'button',
                  {
                    type: 'button',
                    className: 'att-btn',
                    disabled: trustPending,
                    onClick: () => runTrust(forgetSessionHost),
                    'data-at-terminal-action': 'term-forget'
                  },
                  t('terminal.forget')
                )
              : null
          )
        )
      );
    }
  }
  if (session.trusted !== null) {
    banners.push(
      h(
        'div',
        { key: 'trusted', className: 'att-line', 'data-at-terminal-trusted': 'ok' },
        t('terminal.trusted', { host: session.trusted.host, port: session.trusted.port })
      )
    );
  }
  if (session.reason !== '') {
    banners.push(
      h(
        'div',
        { key: 'closed', className: 'att-line', 'data-at-terminal-term-closed': session.reason },
        t('terminal.closed', { reason: session.reason })
      )
    );
  }

  const children: unknown[] = [];

  const uploadTarget = sftpList === null ? '' : sftpList.path || sftpList.rootPath;
  /**
   * U3: from 560px on, the tree stays beside the file instead of being replaced by it.
   * The threshold is on the **panel**, not the window; `sftpPanelWidth` is measured by
   * `ResizeObserver` above and 0 until the first report, which selects the old single column.
   */
  const sftpSplit = sftpFile !== null && session.page === 'sftp' && sftpPanelWidth >= 560;

  const sftpTreeElement = renderSftpView({
    t,
    // With no file open this is the normal page; with one open in the wide layout it is the
    // compact left column. The narrow layout keeps the old "hidden page + full file pane".
    visible: session.page === 'sftp' && (sftpFile === null || sftpSplit),
    compact: sftpSplit,
    mode: session.page,
    onMode: changePage,
    state: sftpState,
    failure: sftpFailure,
    // The rows are computed here rather than in the view because the recursion lives in
    // `flattenSftpTree`, which is unit-tested without a DOM; the view only maps rows.
    rows: flattenSftpTree({
      rootPath: sftpList === null ? '' : sftpList.path || sftpList.rootPath,
      entries: sftpList === null ? [] : sftpList.entries,
      expanded: sftpExpanded,
      children: sftpChildren,
      disconnected: sftpList !== null && sftpList.kind === 'disconnected'
    }),
    expanded: sftpExpanded,
    busy: sftpBusy,
    scrollRef: sftpScrollRef,
    onScrollTop: (top) => {
      sftpScrollTopRef.current = top;
      const stored = readSftpState(key);
      if (stored !== undefined) saveSftpState(key, { ...stored, scrollTop: top });
    },
    onToggle: toggleSftpDirectory,
    onGoUp: () => void goUpSftp(),
    onNavigate: navigateSftp,
    onRefresh: () => reloadSftp(true),
    selectedPath: sftpSelected,
    onSelect: setSftpSelected,
    onOpen: openSftpFile,
    onDownload: downloadSftpFile,
    downloading: sftpDownloading,
    uploadTarget,
    onUpload: (files: File[]) => uploadSftpFiles(files, uploadTarget),
    uploading: sftpUploading,
    progress: sftpTransferProgress,
    notice: sftpNotice,
    menuTarget: hostMenu ? sftpTargetFor : undefined,
    getTriggerProps: hostMenu ? getTriggerProps : undefined,
    containerMenuTarget: hostMenu ? sftpContainerTarget : undefined,
    onOpenMenu: hostMenu
      ? (target, point) => {
          contextMenus?.open?.(target, point);
        }
      : undefined,
    onRowContextMenu: (event, row) => {
      const listing = sftpList;
      if (listing === null || listing.kind !== 'active') return;
      let targetDir = listing.path || listing.rootPath;
      if (row.kind === 'entry') {
        const entry = row.entry as SftpEntryView;
        if (entry.type === 'directory') {
          targetDir = entry.path;
        } else {
          targetDir = dirname(entry.path);
          setSftpSelected(entry.path);
        }
      }
      setSftpMenu({
        x: event.clientX,
        y: event.clientY,
        row,
        targetDir
      });
    },
    onContainerContextMenu: (event) => {
      const listing = sftpList;
      if (listing === null || listing.kind !== 'active') return;
      setSftpMenu({
        x: event.clientX,
        y: event.clientY,
        targetDir: listing.path || listing.rootPath
      });
    }
  });

  if (sftpFile === null) {
    children.push(sftpTreeElement);
  }

  if (session.page === 'sftp') {
    children.push(
      h('input', {
        key: 'sftp-menu-file-input',
        type: 'file',
        multiple: true,
        ref: sftpFileInputRef,
        style: { display: 'none' },
        'data-at-terminal-action': 'sftp-menu-upload-input',
        onChange: (event: { target?: { files?: ArrayLike<File> | null; value?: string } }) => {
          const files = event?.target?.files;
          const picked: File[] = [];
          for (let index = 0; index < (files?.length ?? 0); index += 1) {
            const file = files?.[index];
            if (file !== undefined) picked.push(file);
          }
          if (event?.target !== undefined) event.target.value = '';
          if (picked.length > 0) {
            uploadSftpFiles(picked, sftpUploadTargetRef.current || uploadTarget);
          }
        }
      })
    );

    if (sftpMenu !== null && !hostMenu) {
      const menuRow = sftpMenu.row;
      const menuItems: El[] = [];
      const menuItem = (itemKey: string, label: string, onClick: () => void, danger = false): El =>
        h(
          'button',
          {
            key: itemKey,
            type: 'button',
            className: danger ? 'att-menu-item danger' : 'att-menu-item',
            role: 'menuitem',
            // One focus stop for the whole menu; arrows move inside it (`sftpMenuFocus`).
            tabIndex: -1,
            onClick,
            'data-at-terminal-action': `sftp-menu-${itemKey}`
          },
          label
        );

      if (menuRow?.kind === 'parent') {
        menuItems.push(
          menuItem('up', t('sftp.goUp'), () => {
            setSftpMenu(null);
            void goUpSftp();
          }),
          menuItem('refresh', t('toolbar.refresh'), () => {
            setSftpMenu(null);
            reloadSftp(true);
          })
        );
      } else if (menuRow?.kind === 'entry') {
        const entry = menuRow.entry as SftpEntryView;
        if (entry.type === 'directory') {
          menuItems.push(
            menuItem('new-file', t('sftp.newFile'), () => openNewFileDialog(entry.path)),
            menuItem('upload', t('sftp.uploadHere'), () => triggerUpload(entry.path)),
            menuItem('refresh', t('toolbar.refresh'), () => {
              setSftpMenu(null);
              reloadSftp(true);
            }),
            menuItem('copy-path', t('sftp.copyPath'), () => copyRemotePath(entry.path)),
            menuItem('delete', t('sftp.delete'), () => deleteRemoteItem(entry.path, entry.name), true)
          );
        } else {
          menuItems.push(
            menuItem('view', t('sftp.view'), () => {
              setSftpMenu(null);
              openSftpFile(entry.path, 'view');
            }),
            menuItem('edit', t('sftp.edit'), () => {
              setSftpMenu(null);
              openSftpFile(entry.path, 'edit');
            }),
            menuItem('download', t('sftp.download'), () => {
              setSftpMenu(null);
              downloadSftpFile(entry.path);
            }),
            menuItem('new-file', t('sftp.newFile'), () => openNewFileDialog(dirname(entry.path))),
            menuItem('copy-path', t('sftp.copyPath'), () => copyRemotePath(entry.path)),
            menuItem('delete', t('sftp.delete'), () => deleteRemoteItem(entry.path, entry.name), true)
          );
        }
      } else {
        const currentDir = sftpList === null ? '' : sftpList.path || sftpList.rootPath;
        const canGoUp = currentDir !== '' && currentDir !== '/';
        menuItems.push(
          menuItem('new-file', t('sftp.newFile'), () => openNewFileDialog(sftpMenu.targetDir)),
          menuItem('upload', t('sftp.upload'), () => triggerUpload(sftpMenu.targetDir))
        );
        if (canGoUp) {
          menuItems.push(
            menuItem('up', t('sftp.goUp'), () => {
              setSftpMenu(null);
              void goUpSftp();
            })
          );
        }
        menuItems.push(
          menuItem('refresh', t('toolbar.refresh'), () => {
            setSftpMenu(null);
            reloadSftp(true);
          })
        );
      }

      children.push(
        h(
          'div',
          {
            key: 'sftp-menu',
            ref: sftpMenuFocus.ref,
            className: 'att-menu',
            role: 'menu',
            'aria-label': t('menu.more'),
            style: { left: `${sftpMenu.x}px`, top: `${sftpMenu.y}px` },
            'data-at-terminal-sftp-menu': 'true',
            onClick: (event: { stopPropagation(): void }) => event.stopPropagation(),
            onKeyDown: sftpMenuFocus.onKeyDown
          },
          ...menuItems
        )
      );
    }

    if (newFileDialog !== null) {
      children.push(
        h(
          'div',
          {
            key: 'new-file-dialog',
            className: 'att-overlay',
            'data-at-terminal-dialog': 'sftp-new-file',
            onClick: (event: { target?: unknown; currentTarget?: unknown }) => {
              if (event.target === event.currentTarget && !newFileDialog.busy) setNewFileDialog(null);
            }
          },
          h(
            'div',
            {
              className: 'att-dialog',
              role: 'dialog',
              'aria-modal': true,
              'aria-label': t('sftp.newFileTitle'),
              tabIndex: -1,
              onKeyDown: (event: { key: string; stopPropagation(): void }) => {
                if (event.key === 'Escape' && !newFileDialog.busy) {
                  event.stopPropagation();
                  setNewFileDialog(null);
                }
              }
            },
            h('h2', { className: 'att-dialog-title' }, t('sftp.newFileTitle')),
            h(
              'div',
              { className: 'att-field' },
              h('span', null, t('sftp.newFileTargetDir', { dir: newFileDialog.targetDir })),
              h('label', { htmlFor: 'sftp-new-file-input' }, t('sftp.newFilePrompt')),
              h('input', {
                id: 'sftp-new-file-input',
                type: 'text',
                value: newFileDialog.name,
                placeholder: t('sftp.newFileNamePlaceholder'),
                disabled: newFileDialog.busy,
                autoFocus: true,
                'data-at-terminal-action': 'sftp-new-file-input',
                onChange: (event: { target?: { value?: string } }) => {
                  const val = event?.target?.value ?? '';
                  setNewFileDialog((prev) => (prev ? { ...prev, name: val, error: null } : null));
                },
                onKeyDown: (event: { key: string; preventDefault(): void }) => {
                  if (event.key === 'Enter') {
                    event.preventDefault();
                    void submitNewFile();
                  }
                }
              }),
              newFileDialog.error !== null
                ? h('div', { className: 'att-banner', role: 'alert' }, newFileDialog.error)
                : null
            ),
            h(
              'div',
              { className: 'att-dialog-actions' },
              h(
                'button',
                {
                  type: 'button',
                  className: 'att-btn',
                  disabled: newFileDialog.busy,
                  onClick: () => setNewFileDialog(null),
                  'data-at-terminal-action': 'sftp-new-file-cancel'
                },
                t('sftp.cancel')
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'att-btn primary',
                  disabled: newFileDialog.busy || newFileDialog.name.trim() === '',
                  onClick: () => void submitNewFile(),
                  'data-at-terminal-action': 'sftp-new-file-submit'
                },
                t('sftp.create')
              )
            )
          )
        )
      );
    }
  }

  if (sftpFile !== null) {
    children.push(
      renderSftpFileView({
        t,
        visible: session.page === 'sftp',
        mode: session.page,
        onMode: changePage,
        pane: sftpFile,
        onDraft: draftSftpFile,
        onEdit: editSftpFile,
        onRevert: revertSftpFile,
        onSave: saveSftpFile,
        onReload: () => openSftpFile(sftpFile.path, sftpFile.mode),
        // Closing a dirty buffer asks first (UI2-11): the 返回 button sat next to the save
        // button and discarded a whole file's worth of typing with one click. Escape shares
        // this exact function (see the document listener above).
        onClose: closeSftpFile,
        onDownload: () => downloadSftpFile(sftpFile.path),
        downloading: sftpDownloading,
        downloadPercent: sftpTransferProgress?.kind === 'download' ? sftpTransferProgress.percent : undefined,
        // Wide layout: the tree node built above is rendered as the left column. Narrow:
        // `null`, so the file pane keeps the page to itself exactly as before U3.
        tree: sftpSplit ? sftpTreeElement : null,
        split: sftpSplit
      })
    );
  }

  children.push(
    h(TerminalView, {
      key: 'terminal',
      t,
      visible: session.page === 'terminal',
      mode: session.page,
      onMode: changePage,
      serversState,
      servers,
      selectedServerId: session.serverId,
      onSelect: (id: string) => setSessionTarget(session, id),
      onConnect: () => void connectSession(session),
      onDisconnect: () => disconnectSession(session),
      termState: session.state,
      settings,
      settingsVersion,
      encoding: chosen?.encoding,
      hooks,
      onEngine,
      onOpenMonitor: openMonitorTab
        ? () => openMonitorTab({ serverId: session.serverId, target: 'hardware' })
        : undefined
    })
  );

  // The failure/trust banners live here rather than inside the view: they are session state, and
  // keeping them in this body's own tree is what makes them reachable to the bundle test's element
  // walk — the xterm view is a DOM-bound component the test harness does not instantiate.
  if (banners.length > 0) {
    children.push(
      h(
        'div',
        { key: 'terminal-banners', className: 'att-banners', hidden: session.page !== 'terminal' },
        banners
      )
    );
  }

  // Last, so it paints over the page and the file pane it is asking about.
  if (confirm !== null) {
    children.push(
      renderConfirmDialog({
        t,
        ...confirm.request,
        onConfirm: () => answerConfirm(true),
        onClose: () => answerConfirm(false)
      })
    );
  }

  // One breadcrumb per committed render of a tab body. A blank panel with **no** breadcrumb means
  // the body never got this far (mount threw above); a breadcrumb followed by an `error` entry
  // names the throw directly. Fire-and-forget and outside the render path's return value.
  React.useEffect(() => {
    postBodyRendered(key, session.page);
  }, [key, session.page]);

  return h(
    'div',
    { className: 'att-root att-workspace-surface', 'data-at-terminal-body': session.page, ref: sftpRootRef },
    children
  );
}

/** The breadcrumb, through `channel`'s poster. Split out so the effect body stays one statement. */
function postBodyRendered(key: string, page: string): void {
  postDiagnostic('info', `at-terminal body rendered tab=${key} page=${page}`, 'body', null, null);
}
