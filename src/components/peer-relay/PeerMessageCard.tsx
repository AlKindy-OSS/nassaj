import {
  ArrowUpRight, Check, CircleAlert, CirclePause, Clock, CornerDownRight, Loader2, MessagesSquare, Send, XCircle,
  type LucideIcon,
} from 'lucide-react';
import { useCallback, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';

import { resolveTextDirection } from '../../utils/textDirection';

import { peerDisplayCause, peerDisplayState, timeOf, type PeerDisplayState } from './peerDisplay';
import type { PeerMessageView } from './peerMessageStore';

const STATE_ICON: Record<PeerDisplayState, LucideIcon> = {
  queued: Clock,
  deferred: Clock,
  parked: CirclePause,
  delivering: Loader2,
  joined: CornerDownRight,
  delivered: Check,
  refused: XCircle,
  failed: CircleAlert,
};

const PROBLEM_STATES = new Set<PeerDisplayState>(['refused', 'failed']);
/** B-2002: rows still waiting for a delivery turn; the target model has not received them. */
const PENDING_STATES = new Set<PeerDisplayState>(['queued', 'deferred', 'parked']);

/** The neutral line shown in place of a body blanked with its session (B-1880). */
function PurgedBody({ className = '' }: { className?: string }) {
  const { t } = useTranslation('chat');
  return (
    <p className={`text-xs italic text-[color:var(--session-peer-muted)] ${className}`} data-peer-body-purged>
      {t('peerRelay.bodyPurged')}
    </p>
  );
}

export interface PeerMessageCardProps {
  message: PeerMessageView;
  /** The session this chat shows; decides inbound (bubble) vs outbound (status card). */
  currentSessionId: string;
  /** Display name of the target session, when the viewer's session list knows it. */
  targetName?: string | null;
  /** Present only when the viewer can open the other session. */
  onOpenSession?: (sessionId: string) => void;
}

function useStateLabel(message: PeerMessageView) {
  const { t } = useTranslation('chat');
  const state = peerDisplayState(message);
  const label = t(`peerRelay.state.${state}`);
  const code = peerDisplayCause(message, state);
  const cause = code
    ? t(`peerRelay.cause.${code}`, { defaultValue: t('peerRelay.cause.unknown', { code }) })
    : null;
  return { state, label, cause };
}

/** One state chip on the fixed --session-peer-* tokens. */
function PeerChip({ icon: Icon, label, state, problem, spin }: {
  icon: LucideIcon; label: string; state: string; problem: boolean; spin: boolean;
}) {
  const tone = problem ? 'text-[color:var(--session-peer-problem)]' : 'text-[color:var(--session-peer-accent)]';
  return (
    <span className={`ms-auto inline-flex flex-shrink-0 items-center gap-1 ${tone}`} data-peer-state={state}>
      <Icon className={`h-3 w-3 ${spin ? 'animate-spin motion-reduce:animate-none' : ''}`} aria-hidden="true" />
      {label}
    </span>
  );
}

function StatusChip({ state, label }: { state: PeerDisplayState; label: string }) {
  return (
    <PeerChip icon={STATE_ICON[state]} label={label} state={state} problem={PROBLEM_STATES.has(state)} spin={state === 'delivering'} />
  );
}

const DELIVERY_DELAY_MS = 60_000;

/** One deadline per pending sender card. History and later frames retain the original send time. */
function useDeliveryDelay(sentAt: number | null): boolean {
  const deadline = sentAt === null ? null : sentAt + DELIVERY_DELAY_MS;
  const subscribe = useCallback((notify: () => void) => {
    const remaining = deadline === null ? 0 : deadline - Date.now();
    if (remaining <= 0) return () => {};
    const timer = window.setTimeout(notify, remaining);
    return () => window.clearTimeout(timer);
  }, [deadline]);
  const delayed = () => deadline !== null && Date.now() >= deadline;
  return useSyncExternalStore(subscribe, delayed, delayed);
}

/** A delayed card announces this same text in its existing live status. */
function UndeliveredNote({ delayNotice }: { delayNotice?: string }) {
  const { t } = useTranslation('chat');
  return (
    <p
      className="mt-1 flex items-center gap-1 text-xs font-semibold text-[color:var(--session-peer-muted)]"
      data-peer-undelivered-note
      aria-hidden={delayNotice ? true : undefined}
    >
      <Clock className="h-3 w-3 flex-shrink-0" aria-hidden="true" />
      {delayNotice ?? t('peerRelay.undelivered')}
    </p>
  );
}

/** ADR-280: nassaj returned the session's final answer because the session did not reply itself. */
function AutomaticMark() {
  const { t } = useTranslation('chat');
  return (
    <span className="flex-shrink-0 rounded-sm border border-[color:var(--session-peer-rule)] px-1" data-peer-automatic>
      {t('peerRelay.automatic')}
    </span>
  );
}

/** Session name as a link when the viewer can open it, plain text otherwise. */
function SessionName({ name, sessionId, onOpenSession, linkLabel }: {
  name: string; sessionId: string; onOpenSession?: (sessionId: string) => void; linkLabel: string;
}) {
  if (!onOpenSession) return <bdi className="font-semibold">{name}</bdi>;
  return (
    <button
      type="button"
      onClick={() => onOpenSession(sessionId)}
      aria-label={linkLabel}
      className="inline-flex min-w-0 items-center gap-0.5 rounded-sm font-semibold underline decoration-dotted underline-offset-2 hover:decoration-solid focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--session-peer-accent)]"
    >
      <bdi className="truncate">{name}</bdi>
      <ArrowUpRight className="h-3 w-3 flex-shrink-0 rtl:-scale-x-100" aria-hidden="true" />
    </button>
  );
}

/**
 * ADR-219 S1 (T-2072) — one cross-session message in the chat timeline.
 *
 * In the TARGET session: an inbound bubble «رسالة من جلسة أخرى · <name>»,
 * never styled as the user (no user-bubble token, start-aligned margin rule on
 * the fixed --session-peer-* tokens). In the SENDER session: an outbound status
 * card with the target and a live state. Name, direction and state come from
 * the frame fields only; the body is plain text (React text node, no markup,
 * no auto-links).
 */
export default function PeerMessageCard({ message, currentSessionId, targetName, onOpenSession }: PeerMessageCardProps) {
  const { t, i18n } = useTranslation('chat');
  const { state, label, cause } = useStateLabel(message);
  const inbound = message.toSessionId === currentSessionId;
  const time = timeOf(message.createdAt, i18n.language);
  const dir = resolveTextDirection(message.body) ?? undefined;
  const pending = PENDING_STATES.has(state);
  const delayed = useDeliveryDelay(!inbound && pending ? message.createdAt : null);
  const bodyTone = pending ? 'text-[color:var(--session-peer-muted)]' : 'text-foreground';
  const ruleStyle = pending ? 'border-dashed' : '';

  if (inbound) {
    const name = message.fromName || t('peerRelay.unknownSession');
    return (
      <div className="px-3 sm:px-0">
        <article
          className={`w-full rounded-e-md border-s-[3px] border-[color:var(--session-peer-rule)] bg-[color:var(--session-peer-surface)] pb-2 pe-3 ps-3 pt-1.5 ${ruleStyle}`}
          data-peer-message="inbound"
          data-peer-undelivered={pending || undefined}
          aria-label={t('peerRelay.inbound.ariaLabel', { name })}
        >
          <header className="mb-1 flex flex-wrap items-center gap-1.5 text-[11px] text-[color:var(--session-peer-muted)]">
            <MessagesSquare className="h-3.5 w-3.5 flex-shrink-0 text-[color:var(--session-peer-accent)]" aria-hidden="true" />
            <span className="inline-flex min-w-0 items-center gap-1 text-[color:var(--session-peer-accent)]">
              <span className="font-semibold">{t('peerRelay.inbound.heading')}</span>
              <span aria-hidden="true">·</span>
              <SessionName
                name={name}
                sessionId={message.fromSessionId}
                onOpenSession={onOpenSession}
                linkLabel={t('peerRelay.openSession', { name })}
              />
            </span>
            {message.automatic && <AutomaticMark />}
            {time && <span aria-hidden="true">·</span>}
            {time && <time dateTime={new Date(message.createdAt).toISOString()}>{time}</time>}
            <StatusChip state={state} label={label} />
          </header>
          {message.bodyPurged ? <PurgedBody /> : (
            <div className={`whitespace-pre-wrap break-words text-sm ${bodyTone}`} dir={dir} data-peer-body>
              {message.body}
            </div>
          )}
          {pending && <UndeliveredNote />}
          {cause && <p className="mt-1 text-xs text-[color:var(--session-peer-muted)]">{cause}</p>}
        </article>
      </div>
    );
  }

  const delayNotice = delayed ? t('peerRelay.delayed') : undefined;
  const reason = cause ?? (delayed ? t('peerRelay.waitingInQueue') : null);
  const target = targetName || t('peerRelay.unknownSession');
  const preview = message.summary || message.body;
  const previewDir = resolveTextDirection(preview) ?? undefined;
  return (
    <div className="px-3 sm:px-0">
      <article
        className={`ms-auto w-full max-w-md rounded-md border border-[color:var(--session-peer-rule)] bg-[color:var(--session-peer-surface)] px-3 py-2 ${ruleStyle}`}
        data-peer-message="outbound"
        data-peer-undelivered={pending || undefined}
        aria-label={t('peerRelay.outbound.ariaLabel', { name: target, state: label })}
      >
        <header className="flex flex-wrap items-center gap-1.5 text-[11px] text-[color:var(--session-peer-muted)]">
          <Send className="h-3.5 w-3.5 flex-shrink-0 text-[color:var(--session-peer-accent)] rtl:-scale-x-100" aria-hidden="true" />
          <span className="inline-flex min-w-0 items-center gap-1 text-[color:var(--session-peer-accent)]">
            <span className="font-semibold">{t('peerRelay.outbound.heading')}</span>
            <SessionName
              name={target}
              sessionId={message.toSessionId}
              onOpenSession={onOpenSession}
              linkLabel={t('peerRelay.openSession', { name: target })}
            />
          </span>
          {message.automatic && <AutomaticMark />}
          {time && <span aria-hidden="true">·</span>}
          {time && <time dateTime={new Date(message.createdAt).toISOString()}>{time}</time>}
          <span role="status" aria-live="polite" className="ms-auto inline-flex">
            <span className="sr-only">{target}: </span>
            <StatusChip state={state} label={label} />
            {delayNotice && <span className="sr-only">. {delayNotice}</span>}
          </span>
        </header>
        {message.bodyPurged ? <PurgedBody className="mt-1" /> : (
          <p className={`mt-1 line-clamp-2 whitespace-pre-wrap break-words text-xs ${bodyTone}`} dir={previewDir} data-peer-body>
            {preview}
          </p>
        )}
        {pending && <UndeliveredNote delayNotice={delayNotice} />}
        {reason && (
          <p className={`mt-1 text-xs ${PROBLEM_STATES.has(state) ? 'text-[color:var(--session-peer-problem)]' : 'text-[color:var(--session-peer-muted)]'}`} data-peer-cause>
            {reason}
          </p>
        )}
      </article>
    </div>
  );
}
