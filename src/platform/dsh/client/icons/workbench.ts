/**
 * Workbench chrome glyphs: sidebar toggles, add, and edit.
 *
 * Uses the same 16x16 `lineIcon` frame as the rest of the icon set so stroke
 * weight and `currentColor` inheritance match the host UI.
 */

import { lineIcon, MEDIUM_STROKE, REGULAR_STROKE, type IconOptions } from './frame';
import type { El } from '../views/shared';

const VIEW_BOX = '0 0 16 16';

export function panelLeftRegular(options: IconOptions = {}): El {
  return lineIcon({
    name: 'panel-left',
    viewBox: VIEW_BOX,
    strokeWidth: REGULAR_STROKE,
    size: options.size ?? 16,
    className: options.className,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    children: [
      ['rect', { x: '2', y: '2.5', width: '12', height: '11', rx: '2' }],
      ['path', { d: 'M6 2.5V13.5' }]
    ]
  });
}

export function panelRightRegular(options: IconOptions = {}): El {
  return lineIcon({
    name: 'panel-right',
    viewBox: VIEW_BOX,
    strokeWidth: REGULAR_STROKE,
    size: options.size ?? 16,
    className: options.className,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    children: [
      ['rect', { x: '2', y: '2.5', width: '12', height: '11', rx: '2' }],
      ['path', { d: 'M10 2.5V13.5' }]
    ]
  });
}

export function plusRegular(options: IconOptions = {}): El {
  return lineIcon({
    name: 'plus',
    viewBox: VIEW_BOX,
    strokeWidth: REGULAR_STROKE,
    size: options.size ?? 16,
    className: options.className,
    strokeLinecap: 'round',
    children: [['path', { d: 'M8 3.5V12.5M3.5 8H12.5' }]]
  });
}

export function editRegular(options: IconOptions = {}): El {
  return lineIcon({
    name: 'edit',
    viewBox: VIEW_BOX,
    strokeWidth: REGULAR_STROKE,
    size: options.size ?? 16,
    className: options.className,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    children: [['path', { d: 'M11.2 2.8L13.2 4.8L5.4 12.6L2.8 13.2L3.4 10.6L11.2 2.8Z' }]]
  });
}

export function editMedium(options: IconOptions = {}): El {
  return lineIcon({
    name: 'edit',
    viewBox: VIEW_BOX,
    strokeWidth: MEDIUM_STROKE,
    size: options.size ?? 16,
    className: options.className,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    children: [['path', { d: 'M11.2 2.8L13.2 4.8L5.4 12.6L2.8 13.2L3.4 10.6L11.2 2.8Z' }]]
  });
}

export function searchRegular(options: IconOptions = {}): El {
  return lineIcon({
    name: 'search',
    viewBox: VIEW_BOX,
    strokeWidth: REGULAR_STROKE,
    size: options.size ?? 16,
    className: options.className,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    children: [
      ['circle', { cx: '7', cy: '7', r: '4.25' }],
      ['path', { d: 'M10.2 10.2L13.5 13.5' }]
    ]
  });
}

/**
 * The AT Terminal brand mark, traced from `media/at-terminal-icon.svg`.
 *
 * The artwork's four literal fills become theme tokens through the classes below: the tile is a
 * raised surface, the chevron the business blue the rest of the chrome uses for focus, the `T`
 * the primary label colour and the underline the success green. Keeping them as classes rather
 * than `fill="#…"` attributes is what lets the mark follow light/dark mode; the geometry is the
 * only thing copied from the SVG.
 */
export function brandMarkRegular(options: IconOptions = {}): El {
  return lineIcon({
    name: 'brand',
    viewBox: '0 0 128 128',
    strokeWidth: 12,
    size: options.size ?? 20,
    className: options.className,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    children: [
      ['rect', { x: '10', y: '10', width: '108', height: '108', rx: '26', style: { fill: 'var(--dsw-alias-bg-layer-2)', stroke: 'none' } }],
      ['path', { d: 'M38 42L62 64L38 86', className: 'att-brand-chevron' }],
      ['path', { d: 'M73 43H99M86 43V86', className: 'att-brand-t', strokeWidth: '11' }],
      ['path', { d: 'M72 89H99', className: 'att-brand-underline', strokeWidth: '11' }]
    ]
  });
}
