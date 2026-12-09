/**
 * ADR-249: a send refused before anything ran because of a pasted session
 * excerpt (`complete`, `notStarted: true`, an excerpt code). Nothing was sent,
 * so the bubble and the outbox entry go, the typed text returns to the composer
 * and the reason is shown in plain words. Never retried as is.
 */
import type { TFunction } from 'i18next';

import { SESSION_EXCERPT_REFUSAL_CODES } from '../../../shared/session-excerpt.contract';

const CODES: ReadonlySet<string> = new Set(SESSION_EXCERPT_REFUSAL_CODES);

export type ExcerptRefusalDeps = {
  /** Whether the send is this tab's own (an optimistic row in `sessionId`, or an outbox entry). */
  isOwnSend: (sessionId: string | null, clientMsgId: string) => boolean;
  /** The session the outbox entry was bound to; undefined when no entry is held. */
  outboxSessionId: (clientMsgId: string) => string | null | undefined;
  viewSessionId: string | null;
  /** Removes the optimistic user row; returns its text, or null when none was held. */
  withdrawOptimistic: (sessionId: string, clientMsgId: string) => string | null;
  outboxText: (clientMsgId: string) => string | null;
  removeOutbox: (clientMsgId: string) => void;
  restoreToComposer: (text: string) => void;
  showError: (code: string) => void;
  /** Ends the spinner/abort state the send started on this session. */
  clearRunState: (sessionId: string) => void;
};

type Frame = { kind?: unknown; code?: unknown; notStarted?: unknown; sessionId?: unknown; clientMsgId?: unknown };

const text = (value: unknown): string | null => (typeof value === 'string' && value ? value : null);

/** The composer sentence for an excerpt refusal; unknown codes get a generic one. */
export function excerptRefusalMessage(t: TFunction, code: string): string {
  return t(`sessionExcerpt.refusal.${CODES.has(code) ? code : 'generic'}`);
}

/** True when the frame was an excerpt refusal (handled here; nothing else should act on it). */
export function handleExcerptRefusal(frame: Frame, deps: ExcerptRefusalDeps): boolean {
  const code = text(frame.code);
  if (frame.kind !== 'complete' || frame.notStarted !== true || !code || !CODES.has(code)) return false;
  const clientMsgId = text(frame.clientMsgId);
  // Without the send id it cannot be matched: the generic refusal path keeps it as an outbox card.
  if (!clientMsgId) return false;
  const local = deps.outboxSessionId(clientMsgId) ?? text(frame.sessionId) ?? deps.viewSessionId;
  if (!deps.isOwnSend(local, clientMsgId)) return true;
  if (local) deps.clearRunState(local);
  const body = (local ? deps.withdrawOptimistic(local, clientMsgId) : null) ?? deps.outboxText(clientMsgId) ?? '';
  deps.removeOutbox(clientMsgId);
  if (body) deps.restoreToComposer(body);
  deps.showError(code);
  return true;
}
