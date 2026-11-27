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
import { h, type El } from './shared';

export interface AtTerminalChatSlotProps extends Record<string, unknown> {
  sessionId: string;
  useSession: (selector: (session: any) => unknown) => any;
  useConversation: (selector: (conversation: any) => unknown) => any;
  useSessions: (selector: (state: any) => unknown) => any;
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
    { variant: 'embedded', phase, hero },
    { slots: { views: FixedChatConversationView } }
  ) as ReactElement;
}

export interface AtTerminalChatRailProps extends Record<string, unknown> {
  t: { (key: string): string };
  status: 'loading' | 'ready' | 'empty' | 'unavailable';
  session?: unknown;
  agentPreset?: string | null;
  sessions?: readonly { id: string; title: string; blank: boolean }[];
  activeSessionId?: string | null;
  onSelectSession?: (sessionId: string) => void;
  onNewSession?: () => void;
  SessionProvider?: (props: Record<string, unknown>) => unknown;
  renderChatSlot?: () => unknown;
}

/** Shell around the embedded Conversation; the actual chat body is a DSH slot occurrence. */
export function AtTerminalChatRail(props: AtTerminalChatRailProps): ReactElement {
  const { t } = props;
  return h(
    'aside',
    { className: 'att-chat-rail', 'data-at-terminal-chat': '' },
    h(
      'header',
      { className: 'att-chat-head' },
      h('span', { className: 'att-chat-title' }, t('chat.title')),
      props.agentPreset === undefined || props.agentPreset === null
        ? null
        : h('span', { className: 'att-chat-mode', 'data-at-terminal-agent-preset': props.agentPreset },
            props.agentPreset === 'at-ops' ? t('chat.opsMode') : props.agentPreset),
      h('span', { className: 'att-chat-context' }, t('chat.currentSession'))
    ),
    h(
      'div',
      { className: 'att-chat-sessionbar' },
      h('select', {
        className: 'att-chat-session-select',
        value: props.activeSessionId ?? '',
        'aria-label': t('chat.switchSession'),
        disabled: (props.sessions?.length ?? 0) === 0,
        onChange: (event: { target?: { value?: unknown } }) => {
          const id = String(event.target?.value ?? '');
          if (id !== '') props.onSelectSession?.(id);
        }
      },
        (props.sessions?.length ?? 0) === 0
          ? h('option', { value: '' }, t('chat.noSessions'))
          : props.sessions?.map((session, index) => h('option', { key: session.id, value: session.id }, (props.sessions?.length ?? 0) > 1 ? `${session.title} · ${index + 1}` : session.title))
      ),
      h('button', {
        type: 'button',
        className: 'att-chat-new',
        title: t('chat.newSession'),
        'aria-label': t('chat.newSession'),
        disabled: props.onNewSession === undefined,
        onClick: () => props.onNewSession?.()
      }, '＋')
    ),
    props.status === 'ready' && props.SessionProvider !== undefined && props.renderChatSlot !== undefined
      ? h(props.SessionProvider as never, { session: props.session }, props.renderChatSlot())
      : h(
          'div',
          { className: 'att-chat-empty', role: 'status' },
          h('div', { className: 'att-chat-empty-title' }, t('chat.emptyTitle')),
          h('div', null, t(props.status === 'unavailable' ? 'chat.unavailable' : props.status === 'loading' ? 'chat.loading' : 'chat.empty'))
        )
  );
}
