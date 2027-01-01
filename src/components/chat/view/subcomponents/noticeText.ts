import type { TFunction } from 'i18next';

import { formatUsd } from '../../../quick-settings-panel/subscriptionHelpers';
import type { ChatMessage } from '../../types/types';

/** B-1699: reasons a scheduled wake-up hold closes (server WAKEUP_HOLD_CLOSE_REASONS). */
const WAKEUP_CLOSED_REASONS: ReadonlySet<string> = new Set([
  'expired', 'cap', 'total_cap', 'drain', 'listeners_gone', 'quota', 'disabled',
  // ADR-248, owner decision 2026-12-09: the shared subscription's token expired.
  'grant_expired',
]);

/** T-2113: disk errors the CLI names on `session_writes_lost`. */
const WRITES_LOST_REASONS: ReadonlySet<string> = new Set(['ENOSPC', 'EDQUOT']);

/** T-2273: why a chat started with a warning (server claude-redaction-gate.js). */
const REDACTION_START_REASONS: ReadonlySet<string> = new Set(['unprotected', 'busy', 'stale', 'foreign_hook', 'codex_transport']);

/** T-2113: the cause, then one sentence per kind of write that was lost. */
function writesLostText(message: Pick<ChatMessage, 'noticeReason' | 'lostWrites'>, t: TFunction): string {
  const reason = WRITES_LOST_REASONS.has(message.noticeReason ?? '') ? message.noticeReason : 'unknown';
  const lost = message.lostWrites ?? [];
  return [
    t(`chatNotice.sessionWritesLost.${reason}`),
    ...(lost.includes('transcript') ? [t('chatNotice.sessionWritesLost.transcript')] : []),
    ...(lost.includes('global_config') ? [t('chatNotice.sessionWritesLost.globalConfig')] : []),
  ].join(' ');
}

/** Keeps a run of the other direction, an amount say, from moving the words around it (FSI … PDI). */
const isolate = (text: string): string => `\u2068${text}\u2069`;

/** B-2322: a reply another session started ended at its spend limit after a person joined it. */
function peerSpendLimitText(limitUsd: number, noticeReason: string | undefined, t: TFunction, locale: string): string {
  return [
    t('chatNotice.peerSpendLimit.ended', { limit: isolate(formatUsd(limitUsd, locale)) }),
    ...(noticeReason === 'background_stopped' ? [t('chatNotice.peerSpendLimit.backgroundStopped')] : []),
  ].join(' ');
}

/**
 * Text of a neutral notice row: known notice codes render translated, everything
 * else shows the server text as sent (B-1624).
 */
export function noticeText(
  message: Pick<ChatMessage, 'content' | 'noticeCode' | 'noticeReason' | 'lostWrites' | 'spendLimitUsd'>,
  t: TFunction,
  locale = 'en',
): string {
  if (message.noticeCode === 'scheduled_wakeup') return t('chatNotice.scheduledWakeup');
  if (message.noticeCode === 'hook_no_verdict') {
    return t(`chatNotice.hookNoVerdict.${message.noticeReason === 'timed_out' ? 'timed_out' : 'no_answer'}`);
  }
  if (message.noticeCode === 'hook_failed') return t('chatNotice.hookFailed');
  if (message.noticeCode === 'redaction_hook_drift') {
    return t(REDACTION_START_REASONS.has(message.noticeReason ?? '')
      ? `chatNotice.redactionStart.${message.noticeReason}` : 'chatNotice.redactionHookDrift');
  }
  // ADR-269: a shared writer's turn landed in a private copy; the link was restored.
  if (message.noticeCode === 'shared_write_link_replaced') return t('chatNotice.sharedWriteLinkReplaced');
  // B-2183: in `common`, the one chat text file every locale has.
  if (message.noticeCode === 'agy_conversation_unidentified') return t('common:chatNotice.agyConversationUnidentified');
  if (message.noticeCode === 'session_writes_lost') return writesLostText(message, t);
  if (message.noticeCode === 'peer_time_limit' && message.noticeReason === 'wall_clock_cap') {
    return t('chatNotice.peerTimeLimit');
  }
  if (message.noticeCode === 'peer_spend_limit' && typeof message.spendLimitUsd === 'number') {
    return peerSpendLimitText(message.spendLimitUsd, message.noticeReason, t, locale);
  }
  // B-1132: a drain proved the held background task gone and ended the wait.
  if (message.noticeCode === 'background_hold_closed' && message.noticeReason === 'drain_proven_idle') {
    return t('chatNotice.backgroundHoldClosed.drain_proven_idle');
  }
  if (message.noticeCode === 'scheduled_wakeup_closed' && WAKEUP_CLOSED_REASONS.has(message.noticeReason ?? '')) {
    return t(`chatNotice.wakeupClosed.${message.noticeReason}`);
  }
  return typeof message.content === 'string' ? message.content : '';
}

/** T-2113: a notice with `audienceUserId` (the run owner) shows to that signed-in user only. */
export function isNoticeForUser(message: Pick<ChatMessage, 'audienceUserId'>,
  userId: number | string | null | undefined): boolean {
  return message.audienceUserId === undefined || String(message.audienceUserId) === String(userId ?? '');
}
