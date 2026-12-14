/**
 * The right-hand AT Terminal Agent rail.
 *
 * DSH exposes `conversation.content` as a reusable Factory with an `embedded` variant
 * (the official subagent chat pane uses the same path). This module follows that public
 * shape: a `session-maybe` child slot is bound to a `SessionReference` by the workspace,
 * and the slot renders a fixed Chat view for that Session. No client-ui implementation is
 * imported; the factory owner is the installed `ui-conversation` package.
 */

import React, { type ReactElement } from 'react';
import { chevronDownRegular, panelRightRegular, plusRegular } from '../icons';
import { h, type El } from './shared';

export interface AtTerminalChatSlotProps extends Record<string, unknown> {
  sessionId: string;
  useSession: (selector: (session: any) => unknown) => any;
  useConversation: (selector: (conversation: any) => unknown) => any;
  useSessions: (selector: (state: any) => unknown) => any;
  /** What the blank-session Hero does when the user picks a workspace. */
  onWorkspaceSelected?: () => void;
  renderFactorySlot: (
    key: string,
    input: Record<string, unknown>,
    options: Record<string, unknown>
  ) => unknown;
}

/** Fixed Chat target for the embedded occurrence. */
export function FixedChatConversationView(props: Record<string, unknown>): El {
  const renderSlot = props.renderSlot as (key: string, owner: Record<string, unknown>) => El;
  return renderSlot('conversation.session', { view: 'chat' }) as El;
}

/**
 * Render one embedded Conversation for the Session supplied by the surrounding SessionProvider.
 * The phase calculation matches the official subagent chat pane: a blank Session gets the hero,
 * a running/has-history Session gets the active transcript.
 */
export function AtTerminalChatSlot(props: AtTerminalChatSlotProps): ReactElement {
  const session = props.useSession((value: any) => value);
  const conversation = props.useConversation((value: any) => value);
  const active = (conversation?.activeTargets?.size ?? 0) > 0
    || (session?.blank === false && session?.awaitingFirstTurn !== true)
    || session?.running === true;
  const shellPhase = active ? 'active' : session?.promptAttempted === true ? 'engaging' : 'blank';
  const summaryBlank = props.useSessions((state: any) => state?.byId?.[props.sessionId]?.blank);
  const settling = shellPhase === 'blank' && session?.openState === 'loading' && summaryBlank !== true;
  const hero = shellPhase === 'blank' && (session?.openState === 'open' || summaryBlank === true);
  const phase = settling ? 'settling' : hero ? 'hero' : 'active';

  if (typeof props.renderFactorySlot !== 'function') {
    return h('div', { className: 'att-chat-empty' }, 'Conversation renderer is unavailable.');
  }

  return props.renderFactorySlot(
    'conversation.content',
    {
      variant: 'embedded',
      phase,
      hero,
      onWorkspaceSelected: props.onWorkspaceSelected ?? (() => {})
    },
    { slots: { views: FixedChatConversationView } }
  ) as ReactElement;
}

export interface AtTerminalChatRailProps extends Record<string, unknown> {
  t: { (key: string, args?: Record<string, unknown>): string };
  status: 'loading' | 'ready' | 'empty' | 'unavailable';
  session?: unknown;
  agentPreset?: string | null;
  sessions?: readonly { id: string; title: string; blank: boolean }[];
  activeSessionId?: string | null;
  /** The server the workbench is currently pointed at, shown as a context chip. */
  targetLabel?: string;
  onSelectSession?: (sessionId: string) => void;
  onNewSession?: () => void;
  onCollapse?: () => void;
  SessionProvider?: (props: Record<string, unknown>) => unknown;
  renderChatSlot?: () => unknown;
}

/**
 * Disambiguate repeated session titles only.
 *
 * The old rule appended `· 1`, `· 2` to every session as soon as the list had two rows, even when
 * every title was unique — pure noise next to a title that already says which conversation it is.
 * Now a suffix appears only on the tabs whose own title is shared by another tab.
 */
export function sessionDisplayLabels(
  sessions: readonly { id: string; title: string; blank: boolean }[]
): string[] {
  const totals = new Map<string, number>();
  for (const session of sessions) totals.set(session.title, (totals.get(session.title) ?? 0) + 1);
  const seen = new Map<string, number>();
  return sessions.map((session) => {
    const ordinal = (seen.get(session.title) ?? 0) + 1;
    seen.set(session.title, ordinal);
    return (totals.get(session.title) ?? 0) > 1 ? `${session.title} · ${ordinal}` : session.title;
  });
}

interface SessionMenuProps {
  t: AtTerminalChatRailProps['t'];
  sessions: readonly { id: string; title: string; blank: boolean }[];
  labels: readonly string[];
  activeSessionId?: string | null;
  onSelectSession?: (sessionId: string) => void;
}

/** A small listbox-backed picker; the native `<select>` could not follow the dark theme. */
function SessionPicker(props: SessionMenuProps): El {
  const { t, sessions, labels } = props;
  const [open, setOpen] = React.useState(false);
  const selectedIndex = sessions.findIndex((session) => session.id === props.activeSessionId);
  const [activeIndex, setActiveIndex] = React.useState(() => Math.max(0, selectedIndex));
  const rootRef = React.useRef<HTMLElement | null>(null);

  React.useEffect(() => {
    if (sessions.length === 0) {
      setActiveIndex(0);
      setOpen(false);
      return;
    }
    setActiveIndex((prev) => {
      if (selectedIndex >= 0) return selectedIndex;
      return Math.max(0, Math.min(sessions.length - 1, prev));
    });
  }, [sessions.length, selectedIndex]);

  React.useEffect(() => {
    if (!open || typeof document === 'undefined') return undefined;
    const onDown = (event: { target?: unknown }): void => {
      const node = rootRef.current;
      const target = event.target as Node | null;
      if (node !== null && target !== null && !node.contains(target)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const current = selectedIndex >= 0 ? labels[selectedIndex] : t('chat.noSessions');
  const currentBlank = selectedIndex >= 0 ? sessions[selectedIndex]?.blank === true : true;

  const choose = (index: number): void => {
    const session = sessions[index];
    if (session === undefined) return;
    props.onSelectSession?.(session.id);
    setOpen(false);
  };

  const onTriggerKeyDown = (event: {
    key: string;
    preventDefault(): void;
    stopPropagation?(): void;
  }): void => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (!open) setOpen(true);
      const delta = event.key === 'ArrowDown' ? 1 : -1;
      setActiveIndex((prev) => Math.max(0, Math.min(sessions.length - 1, prev + delta)));
      return;
    }
    if (event.key === 'Escape') {
      if (!open) return;
      event.preventDefault();
      setOpen(false);
      return;
    }
    if (event.key === 'Enter' || event.key === ' ' || event.key === 'Spacebar') {
      event.preventDefault();
      if (open) choose(activeIndex);
      else setOpen(true);
    }
  };

  const onMenuKeyDown = (event: {
    key: string;
    preventDefault(): void;
    stopPropagation?(): void;
  }): void => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const delta = event.key === 'ArrowDown' ? 1 : -1;
      setActiveIndex((prev) => Math.max(0, Math.min(sessions.length - 1, prev + delta)));
      return;
    }
    if (event.key === 'Home' || event.key === 'End') {
      event.preventDefault();
      setActiveIndex(event.key === 'Home' ? 0 : Math.max(0, sessions.length - 1));
      return;
    }
    if (event.key === 'Enter' || event.key === ' ' || event.key === 'Spacebar') {
      event.preventDefault();
      choose(activeIndex);
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation?.();
      setOpen(false);
    }
  };

  return h(
    'div',
    { className: 'att-chat-session-picker', ref: rootRef },
    h(
      'button',
      {
        type: 'button',
        className: 'att-chat-session-trigger',
        'aria-haspopup': 'listbox',
        'aria-expanded': open,
        'aria-label': t('chat.switchSession'),
        title: current,
        disabled: sessions.length === 0,
        onClick: () =>
          setOpen((value) => {
            const next = !value;
            if (next && selectedIndex >= 0) setActiveIndex(selectedIndex);
            return next;
          }),
        onKeyDown: onTriggerKeyDown,
        'data-at-terminal-action': 'chat-session-trigger'
      },
      h('span', {
        className: 'att-chat-session-dot',
        'data-state': currentBlank ? 'blank' : 'active',
        'aria-hidden': 'true'
      }),
      h('span', { className: 'att-chat-session-trigger-label' }, current),
      h('span', { className: 'att-chat-session-trigger-chevron', 'aria-hidden': 'true' }, chevronDownRegular({ size: 12 }))
    ),
    open
      ? h(
          'div',
          { className: 'att-chat-session-menu', role: 'listbox', 'aria-label': t('chat.switchSession'), onKeyDown: onMenuKeyDown },
          ...sessions.map((session, index) =>
            h(
              'button',
              {
                key: session.id,
                type: 'button',
                className: 'att-chat-session-option',
                role: 'option',
                'aria-selected': session.id === (props.activeSessionId ?? ''),
                'data-active': index === activeIndex ? 'true' : 'false',
                tabIndex: index === activeIndex ? 0 : -1,
                onClick: () => choose(index),
                onMouseEnter: () => setActiveIndex(index)
              },
              h('span', {
                className: 'att-chat-session-dot',
                'data-state': session.blank ? 'blank' : 'active',
                'aria-hidden': 'true'
              }),
              h('span', { className: 'att-chat-session-option-title' }, labels[index] ?? session.title)
            )
          )
        )
      : null
  );
}

/** Shell around the embedded Conversation; the actual chat body is a DSH slot occurrence. */
export function AtTerminalChatRail(props: AtTerminalChatRailProps): ReactElement {
  const { t } = props;
  const sessions = props.sessions ?? [];
  const labels = sessionDisplayLabels(sessions);
  return h(
    'aside',
    { className: 'att-chat-rail', 'data-at-terminal-chat': '' },
    h(
      'header',
      { className: 'att-chat-head' },
      h('span', { className: 'att-chat-title' }, t('chat.title')),
      props.agentPreset === undefined || props.agentPreset === null
        ? null
        : h(
            'span',
            { className: 'att-chat-mode', 'data-at-terminal-agent-preset': props.agentPreset },
            props.agentPreset === 'at-ops' ? t('chat.opsMode') : props.agentPreset
          ),
      props.targetLabel === undefined || props.targetLabel === ''
        ? null
        : h(
            'span',
            { className: 'att-chat-target', title: props.targetLabel, 'data-at-terminal-chat-target': props.targetLabel },
            t('chat.target'),
            h('span', { className: 'att-chat-target-name' }, props.targetLabel)
          ),
      h('span', { className: 'att-rail-spacer' }),
      props.onCollapse === undefined
        ? null
        : h(
            'button',
            {
              type: 'button',
              className: 'att-rail-icon att-chat-collapse',
              title: t('workspace.toggleRightHide'),
              'aria-label': t('workspace.toggleRightHide'),
              onClick: props.onCollapse,
              'data-at-terminal-action': 'rail-collapse-right'
            },
            panelRightRegular({ size: 14 })
          )
    ),
    h(
      'div',
      { className: 'att-chat-sessionbar' },
      h(SessionPicker, {
        t,
        sessions,
        labels,
        activeSessionId: props.activeSessionId,
        onSelectSession: props.onSelectSession
      }),
      h(
        'button',
        {
          type: 'button',
          className: 'att-chat-new',
          title: t('chat.newSession'),
          'aria-label': t('chat.newSession'),
          disabled: props.onNewSession === undefined,
          onClick: () => props.onNewSession?.()
        },
        plusRegular({ size: 14 })
      )
    ),
    props.status === 'ready' && props.SessionProvider !== undefined && props.renderChatSlot !== undefined
      ? h('div', { className: 'att-chat-body' }, h(props.SessionProvider as never, { session: props.session }, props.renderChatSlot()))
      : h(
          'div',
          { className: 'att-chat-empty', role: 'status' },
          h('div', { className: 'att-chat-empty-title' }, t('chat.emptyTitle')),
          h('div', null, t(props.status === 'unavailable' ? 'chat.unavailable' : props.status === 'loading' ? 'chat.loading' : 'chat.empty'))
        )
  );
}
