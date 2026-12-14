/**
 * The 16px terminal glyph registered into `sidebar.panellist`.
 *
 * The sidebar does not take an icon as registration metadata: it renders the
 * component registered under the same list id through the `sidebar.panel.icon`
 * Factory, passing the row's `size` (16 expanded, 18 on the collapsed rail) and
 * `active` state. This component is the whole icon contribution; the row's
 * label, tooltip and selected styling belong to the sidebar.
 */

import { terminalRegular } from '../icons';
import type { El } from './shared';

export interface AtTerminalPanelIconProps {
  size?: number;
  active?: boolean;
}

export function AtTerminalPanelIcon(props: AtTerminalPanelIconProps): El {
  return terminalRegular({
    size: props.size ?? 16,
    className: props.active === true ? 'att-panel-icon att-panel-icon-active' : 'att-panel-icon'
  });
}
