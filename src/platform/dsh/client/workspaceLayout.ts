/**
 * Workbench column widths and collapse states, persisted outside React.
 *
 * Clamping ensures the centre multifunctional workbench always keeps a usable minimum width
 * regardless of viewport size or stored widths from a wider screen.
 */

import type { WorkspaceStorage } from './workspace';

export const LAYOUT_STORAGE_KEY = 'dsh.at-terminal.layout.v1';

export const DEFAULT_LEFT_WIDTH = 288;
export const DEFAULT_RIGHT_WIDTH = 360;
export const MIN_LEFT_WIDTH = 200;
export const MAX_LEFT_WIDTH = 520;
export const MIN_RIGHT_WIDTH = 260;
export const MAX_RIGHT_WIDTH = 960;
export const MIN_CENTER_WIDTH = 280;
export const RESIZER_WIDTH = 5;

export interface WorkbenchLayoutState {
  readonly leftWidth: number;
  readonly rightWidth: number;
  readonly leftCollapsed: boolean;
  readonly rightCollapsed: boolean;
}

const DEFAULT_LAYOUT: WorkbenchLayoutState = {
  leftWidth: DEFAULT_LEFT_WIDTH,
  rightWidth: DEFAULT_RIGHT_WIDTH,
  leftCollapsed: false,
  rightCollapsed: false
};

export function clampLeftWidth(width: number, totalWidth?: number, otherWidth = 220): number {
  const base = Number.isFinite(width) ? Math.round(width) : DEFAULT_LEFT_WIDTH;
  const opposite = Number.isFinite(otherWidth) ? Math.max(0, Math.round(otherWidth)) : 220;
  const maxByContainer =
    totalWidth !== undefined && totalWidth > 0
      ? Math.max(MIN_LEFT_WIDTH, totalWidth - MIN_CENTER_WIDTH - opposite)
      : MAX_LEFT_WIDTH;
  return Math.max(MIN_LEFT_WIDTH, Math.min(Math.min(MAX_LEFT_WIDTH, maxByContainer), base));
}

export function clampRightWidth(width: number, totalWidth?: number, otherWidth = 220): number {
  const base = Number.isFinite(width) ? Math.round(width) : DEFAULT_RIGHT_WIDTH;
  const opposite = Number.isFinite(otherWidth) ? Math.max(0, Math.round(otherWidth)) : 220;
  const maxByContainer =
    totalWidth !== undefined && totalWidth > 0
      ? Math.max(MIN_RIGHT_WIDTH, totalWidth - MIN_CENTER_WIDTH - opposite)
      : MAX_RIGHT_WIDTH;
  return Math.max(MIN_RIGHT_WIDTH, Math.min(Math.min(MAX_RIGHT_WIDTH, maxByContainer), base));
}

function defaultStorage(): WorkspaceStorage | null {
  try {
    return typeof window !== 'undefined' ? window.localStorage : null;
  } catch {
    return null;
  }
}

export function readWorkbenchLayout(storage: WorkspaceStorage | null = defaultStorage()): WorkbenchLayoutState {
  if (storage === null) return DEFAULT_LAYOUT;
  try {
    const raw = storage.getItem(LAYOUT_STORAGE_KEY);
    if (raw === null || raw === '') return DEFAULT_LAYOUT;
    const parsed = JSON.parse(raw) as Partial<WorkbenchLayoutState> | null;
    if (parsed === null || typeof parsed !== 'object') return DEFAULT_LAYOUT;
    return {
      leftWidth: clampLeftWidth(Number(parsed.leftWidth ?? DEFAULT_LEFT_WIDTH)),
      rightWidth: clampRightWidth(Number(parsed.rightWidth ?? DEFAULT_RIGHT_WIDTH)),
      leftCollapsed: parsed.leftCollapsed === true,
      rightCollapsed: parsed.rightCollapsed === true
    };
  } catch {
    return DEFAULT_LAYOUT;
  }
}

export function saveWorkbenchLayout(
  state: WorkbenchLayoutState,
  storage: WorkspaceStorage | null = defaultStorage()
): void {
  if (storage === null) return;
  try {
    storage.setItem(LAYOUT_STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Ignore storage quota / private mode failures.
  }
}

/**
 * Resolve effective column widths given the container width so the centre column
 * never shrinks below `MIN_CENTER_WIDTH`.
 */
export function resolveGridColumns(
  layout: WorkbenchLayoutState,
  containerWidth: number
): { left: number; right: number } {
  const showLeft = !layout.leftCollapsed;
  const showRight = !layout.rightCollapsed;
  let left = showLeft ? clampLeftWidth(layout.leftWidth) : 0;
  let right = showRight ? clampRightWidth(layout.rightWidth) : 0;

  if (containerWidth > 0) {
    const resizers = (showLeft ? RESIZER_WIDTH : 0) + (showRight ? RESIZER_WIDTH : 0);
    const availableSides = Math.max(0, containerWidth - MIN_CENTER_WIDTH - resizers);
    if (left + right > availableSides) {
      const overflow = left + right - availableSides;
      if (showLeft && showRight) {
        const rightDrop = Math.min(Math.max(0, right - MIN_RIGHT_WIDTH), Math.ceil(overflow / 2));
        right -= rightDrop;
        const remaining = overflow - rightDrop;
        const leftDrop = Math.min(Math.max(0, left - MIN_LEFT_WIDTH), remaining);
        left -= leftDrop;
      } else if (showLeft) {
        left = Math.max(MIN_LEFT_WIDTH, left - overflow);
      } else if (showRight) {
        right = Math.max(MIN_RIGHT_WIDTH, right - overflow);
      }
    }
  }

  return { left, right };
}
