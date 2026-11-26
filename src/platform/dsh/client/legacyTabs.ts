/**
 * One-time cleanup for right-sidebar tabs created by AT Terminal 0.3.x.
 *
 * The old client registered three tab types (`at-terminal`, `at-terminal-session`,
 * `at-terminal-monitor`) through `ctx.sidebarRightTabs`. This release removes
 * those registrations; the right sidebar persists tab records under
 * `dsh.sidebar-right.v1.<sessionId>`, so an upgrade can leave records with no
 * type in force. This module closes the ones the public `ctx.sidebarRight` face
 * can reach (the on-screen Session), and logs the rest for the release note.
 *
 * It is deliberately defensive: this runs during `apply`, and a host without
 * the optional service, or a service whose close throws, must not turn the
 * whole plugin into a failed activation.
 */

import { LEGACY_KINDS } from './panel';

/** The slice of `ctx.sidebarRight` this cleanup uses. */
export interface LegacySidebarRight {
  openTabs: {
    getSnapshot(): ReadonlyArray<{ tabId?: unknown; kind?: unknown }>;
  };
  close(tabId: string): void;
}

/**
 * Close every listed tab whose kind belongs to an old AT Terminal release.
 *
 * @returns the number of close calls accepted by the service.
 */
export function closeLegacyTabs(
  service: LegacySidebarRight,
  log: (message: string) => void = () => undefined
): number {
  let closed = 0;
  let tabs: ReadonlyArray<{ tabId?: unknown; kind?: unknown }> = [];
  try {
    tabs = service.openTabs.getSnapshot();
  } catch (error) {
    log(`legacy tab inventory unavailable: ${String(error)}`);
    return 0;
  }
  for (const tab of tabs) {
    const kind = typeof tab.kind === 'string' ? tab.kind : '';
    const tabId = typeof tab.tabId === 'string' ? tab.tabId : '';
    if (tabId === '' || !(LEGACY_KINDS as readonly string[]).includes(kind)) continue;
    try {
      service.close(tabId);
      closed += 1;
    } catch (error) {
      log(`legacy tab close failed ${tabId}: ${String(error)}`);
    }
  }
  return closed;
}
