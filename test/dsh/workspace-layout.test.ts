import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  clampLeftWidth,
  clampRightWidth,
  DEFAULT_LEFT_WIDTH,
  DEFAULT_RIGHT_WIDTH,
  LAYOUT_STORAGE_KEY,
  MAX_LEFT_WIDTH,
  MAX_RIGHT_WIDTH,
  MIN_CENTER_WIDTH,
  MIN_LEFT_WIDTH,
  MIN_RIGHT_WIDTH,
  readWorkbenchLayout,
  resolveGridColumns,
  saveWorkbenchLayout
} from '../../src/platform/dsh/client/workspaceLayout';
import type { WorkspaceStorage } from '../../src/platform/dsh/client/workspace';

function memoryStorage(initial: Record<string, string> = {}): WorkspaceStorage & { values: Map<string, string> } {
  const values = new Map(Object.entries(initial));
  return {
    values,
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => {
      values.set(key, value);
    }
  };
}

describe('workbench layout state', () => {
  it('clamps left and right widths within bounds', () => {
    expect(clampLeftWidth(50)).toBe(MIN_LEFT_WIDTH);
    expect(clampLeftWidth(999)).toBe(MAX_LEFT_WIDTH);
    expect(clampRightWidth(100)).toBe(MIN_RIGHT_WIDTH);
    expect(clampRightWidth(999)).toBe(MAX_RIGHT_WIDTH);
  });

  it('persists and restores widths and collapse flags', () => {
    const storage = memoryStorage();
    expect(readWorkbenchLayout(storage)).toEqual({
      leftWidth: DEFAULT_LEFT_WIDTH,
      rightWidth: DEFAULT_RIGHT_WIDTH,
      leftCollapsed: false,
      rightCollapsed: false
    });

    saveWorkbenchLayout(
      { leftWidth: 340, rightWidth: 420, leftCollapsed: true, rightCollapsed: false },
      storage
    );
    expect(storage.values.get(LAYOUT_STORAGE_KEY)).toBeDefined();
    expect(readWorkbenchLayout(storage)).toEqual({
      leftWidth: 340,
      rightWidth: 420,
      leftCollapsed: true,
      rightCollapsed: false
    });
  });

  it('lets a railed column use the full width when the opposite rail is collapsed', () => {
    // UI3-12: the old clamp always reserved 220px for the opposite rail, even when that rail was
    // folded away. Passing the real opposite width (0 while collapsed) is what lets the remaining
    // rail reach MAX_LEFT_WIDTH instead of stopping ~220px short.
    expect(clampLeftWidth(MAX_LEFT_WIDTH, 900, 0)).toBe(MAX_LEFT_WIDTH);
    expect(clampLeftWidth(MAX_LEFT_WIDTH, 900, 360)).toBe(900 - MIN_CENTER_WIDTH - 360);
    expect(clampRightWidth(MAX_RIGHT_WIDTH, 1400, 0)).toBe(MAX_RIGHT_WIDTH);
    expect(clampRightWidth(MAX_RIGHT_WIDTH, 1400, 300)).toBe(1400 - MIN_CENTER_WIDTH - 300);
    // The two-argument call keeps its old default for compatibility.
    expect(clampLeftWidth(MAX_LEFT_WIDTH, 900)).toBe(900 - MIN_CENTER_WIDTH - 220);
  });

  it('resolves grid columns while preserving minimum centre width', () => {
    const resolved = resolveGridColumns(
      { leftWidth: 400, rightWidth: 500, leftCollapsed: false, rightCollapsed: false },
      900
    );
    expect(900 - resolved.left - resolved.right - 10).toBeGreaterThanOrEqual(MIN_CENTER_WIDTH);

    expect(
      resolveGridColumns(
        { leftWidth: 300, rightWidth: 360, leftCollapsed: true, rightCollapsed: true },
        900
      )
    ).toEqual({ left: 0, right: 0 });
  });

  it('lets the workspace reach the frame edge when the host sidebar is collapsed', () => {
    const styles = readFileSync(join(process.cwd(), 'src/platform/dsh/client/styles.ts'), 'utf8');
    // A leading-clearance pad here is the 160px strip the user sees on the left once the DSH
    // sidebar folds; the frame has already given this panel the full width.
    expect(styles).not.toContain('padding-left: var(--dsh-frame-leading-clearance');
  });

  it('wraps long credential copy inside narrow auth cards', () => {
    const styles = readFileSync(join(process.cwd(), 'src/platform/dsh/client/styles.ts'), 'utf8');
    expect(styles).toMatch(/\.auth-card-copy\s*\{[^}]*overflow-wrap:\s*anywhere/);
    expect(styles).toMatch(/\.auth-card-copy\s*\{[^}]*word-break:\s*break-word/);
  });

  it('keeps the centre tab body a flex column so the terminal grid receives a real height', () => {
    const styles = readFileSync(join(process.cwd(), 'src/platform/dsh/client/styles.ts'), 'utf8');
    expect(styles).toMatch(/\.att-workspace-surface\s*\{[^}]*display:\s*flex;[^}]*flex-direction:\s*column;/);
    expect(styles).toMatch(/\.att-workspace-surface > \.att-page\s*\{[^}]*flex:\s*1 1 auto/);
    expect(styles).toMatch(/\.att-terminal-page \.terminal-shell\s*\{\s*flex:\s*1 1 auto/);
    // Hiding the status row removes it from the grid; without explicit placement the terminal
    // surface lands in the zero-height first row and renders one opaque sliver.
    expect(styles).toMatch(/\.terminal-shell > \.terminal-surface\s*\{\s*grid-row:\s*2/);
  });

  it('keeps chat sessionbar fixed-height and separate from flex-growing chat body in CSS', () => {
    const styles = readFileSync(join(process.cwd(), 'src/platform/dsh/client/styles.ts'), 'utf8');
    expect(styles).not.toMatch(/\.att-chat-rail\s*>\s*div\s*\{/);
    expect(styles).toMatch(/\.att-chat-sessionbar\s*\{[^}]*flex:\s*0\s+0\s+auto/);
    expect(styles).toMatch(/\.att-chat-rail\s*>\s*\.att-chat-body/);
    expect(styles).toContain('.att-resizer');
  });
});
