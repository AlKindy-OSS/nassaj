/**
 * ADR-239 §4: server-side resolution of `@name` in a MAIN-chat turn. Runs after
 * the turn's claimed → started write has committed (queued by the started-turn
 * acceptor), reads only the stored turn text, notifies active accounts that can
 * read the session, and stamps the turn resolved exactly once.
 */
import {
  chatMentionIngressDb, configureStartedTurnHooks, getConnection, type ChatMentionTurn,
} from '@/modules/database/index.js';

import { personMentionTokens } from '../../../shared/mention-code.js';

import { canUseSession, isMainChatMentionsReady } from './access.js';
import { MAX_MENTIONS, matchActiveUsers, mentionCandidates } from './mentions.js';
import { recordChatMentionNotifications } from './notification-store.js';
import { notificationRealtime } from './notification.realtime.js';

export type ChatMentionOutcome = 'resolved' | 'already_resolved' | 'deferred' | 'gave_up' | 'not_ready' | 'not_eligible';

type IngressRow = ChatMentionTurn;

const GIVE_UP_MS = 24 * 3600_000;
/** In-memory retry delays while the `sessions` row is missing (Phase 0 tunes them). */
const RETRY_DELAYS_MS = [2_000, 10_000, 30_000, 120_000, 600_000];
const SWEEP_LIMIT = 500;
const retries = new Set<ReturnType<typeof setTimeout>>();

export { isMainChatMentionsReady };

/** Candidate names from the person tokens outside code (first MAX_MENTIONS distinct tokens). */
function candidatesOf(content: string): string[] {
  const tokens = [...new Set(personMentionTokens(content))].slice(0, MAX_MENTIONS);
  return mentionCandidates(tokens.map(token => `@${token}`).join(' '));
}

const sessionExists = (sessionId: string | null): boolean => Boolean(sessionId
  && getConnection().prepare('SELECT 1 FROM sessions WHERE session_id=?').get(sessionId));

/** Exactly-once stamp, caps, inserts and prune in one immediate transaction. */
function commit(row: IngressRow, recipients: number[]) {
  const db = getConnection();
  return db.transaction(() => {
    if (!chatMentionIngressDb.stampResolved(row.id)) return null;
    return recipients.length > 0 ? recordChatMentionNotifications(row.id, row.userId, recipients)
      : { notified: [], suppressed: 0 };
  }).immediate();
}

function logResolved(row: IngressRow, mentioned: number, result: { notified: number[]; suppressed: number }) {
  console.log('chat_mentions_resolved', {
    sessionId: row.sessionId, ingressId: row.id, mentioned, notified: result.notified.length,
    suppressed: result.suppressed, deferred: false,
  });
}

/** True once a turn was accepted more than 24 h ago (an unparsable time counts as stale). */
const isStale = (row: IngressRow): boolean => !(Date.now() - Date.parse(row.acceptedAt ?? '') <= GIVE_UP_MS);

/** Stamps a turn resolved with nobody (stale or abandoned). */
function giveUp(row: IngressRow, reason: string): ChatMentionOutcome {
  commit(row, []);
  console.log('chat_mentions_gave_up', { ingressId: row.id, reason });
  return 'gave_up';
}

/**
 * Resolves one started interactive turn. Never throws to the caller's turn:
 * every failure is logged with counts only.
 */
export function resolveChatMentions(ingressId: number): ChatMentionOutcome {
  try {
    if (!isMainChatMentionsReady()) return 'not_ready';
    const row = chatMentionIngressDb.read(ingressId);
    if (!row || row.origin !== 'interactive' || !row.acceptedAt) return 'not_eligible';
    if (row.resolvedAt) return 'already_resolved';
    // M-1: past 24 h a turn never notifies, whatever kept it unresolved.
    if (isStale(row)) return giveUp(row, 'older_than_24h');
    const names = candidatesOf(row.content);
    if (names.length > 0 && !sessionExists(row.sessionId)) return 'deferred';
    const recipients = matchActiveUsers(row.userId, names)
      .filter(userId => canUseSession(row.sessionId as string, userId, 'read'))
      .slice(0, MAX_MENTIONS);
    const result = commit(row, recipients);
    if (!result) return 'already_resolved';
    for (const userId of result.notified) notificationRealtime.publishCount(userId);
    if (names.length > 0) logResolved(row, recipients.length, result);
    return 'resolved';
  } catch (error) {
    console.error('chat_mentions_failed', { ingressId, error: error instanceof Error ? error.name : 'unknown' });
    return 'not_ready';
  }
}

/** Resolves now and, while deferred, retries on the in-memory backoff. */
export function scheduleChatMentionResolution(ingressId: number, attempt = 0): void {
  if (resolveChatMentions(ingressId) !== 'deferred' || attempt >= RETRY_DELAYS_MS.length) return;
  const timer = setTimeout(() => {
    retries.delete(timer);
    scheduleChatMentionResolution(ingressId, attempt + 1);
  }, RETRY_DELAYS_MS[attempt]);
  timer.unref?.();
  retries.add(timer);
}

/**
 * Boot sweep (and test hook). Turns accepted more than 24 h ago are stamped
 * resolved with nobody in one write; only the last 24 h are resolved, so a
 * stale turn never notifies and never holds a SWEEP_LIMIT slot.
 */
export function sweepUnresolvedChatMentions(): number {
  if (!isMainChatMentionsReady()) return 0;
  const cutoff = new Date(Date.now() - GIVE_UP_MS).toISOString();
  const abandoned = chatMentionIngressDb.abandonUnresolvedBefore(cutoff);
  if (abandoned > 0) console.log('chat_mentions_sweep_abandoned', { abandoned, reason: 'older_than_24h' });
  return chatMentionIngressDb.unresolvedInteractiveIds(cutoff, SWEEP_LIMIT)
    .filter(id => resolveChatMentions(id) === 'resolved').length;
}

/** Drops every pending retry (shutdown and tests). */
export function cancelChatMentionRetries(): void {
  for (const timer of retries) clearTimeout(timer);
  retries.clear();
}

/** Connects the started-turn acceptor to this resolver (composition root). */
export function installChatMentionHooks(): void {
  configureStartedTurnHooks({
    isReady: isMainChatMentionsReady,
    onInteractiveStarted: ingressId => scheduleChatMentionResolution(ingressId),
  });
}
