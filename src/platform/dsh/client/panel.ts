/**
 * Identity shared by the sidebar entry and the main panel it opens.
 *
 * `sidebar.panellist` list ids and `main` keyed-slot keys are one namespace for a
 * global panel: the sidebar resolves the row's id and asks the layout to select
 * the same id. Keeping the string here keeps the two registrations (and the tests
 * that assert them) from spelling it twice in different ways.
 */

/** The global main-panel id: `sidebar.panellist` row and `main` key. */
export const PANEL_ID = 'at-terminal';

/**
 * Right-sidebar tab kinds owned by 0.3.x and earlier.
 *
 * They are intentionally not registered any more. The values remain only so
 * `legacyTabs.ts` can identify saved rightbar layouts during the one-time
 * upgrade cleanup; no code opens or renders them.
 */
export const LEGACY_KINDS = ['at-terminal', 'at-terminal-session', 'at-terminal-monitor'] as const;
