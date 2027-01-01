/**
 * ADR-280 §6 — the guaranteed reply. When a message WOKE a session of a harness whose turns
 * may end without writing back (every one but Claude), nassaj returns that turn's final answer
 * to the asker, once: a row like any other (same permission, caps and hop), sent as the member
 * the woken turn ran as and marked by the reserved agent id only the server writes.
 *
 * Once: its id is derived from the answered row and it is written before that row settles, so
 * a crash or a repair in between finds it. An answer, explicit or automatic, is never answered
 * automatically: the woken session may still write with its own tool.
 *
 * A message that failed before it was delivered gets one notice (T-2276): its sender's model
 * was told it is queued. A notice about a notice never exists.
 */

import type { PeerMessageRow } from '@/modules/database/index.js';
// eslint-disable-next-line boundaries/dependencies -- ADR-219: the relay's own table as a leaf (see peer-relay.service.ts).
import { peerMessagesDb } from '@/modules/database/repositories/peer-messages.db.js';

import { deliveryAccount } from './peer-payer.js';
import { deliveryNoticeId, isDeliveryNotice, PEER_HOP_MAX } from './peer-policy.js';
import { enqueuePeerMessage, readActiveMemberCount, readSessionMode } from './peer-relay.service.js';
import { createPeerRunState } from './peer-run.js';
import {
  adapterOfSession, mayBeAnsweredAutomatically, recordPathOf, scanStartOf, type RelayAdapters, type RelayFinalAnswer,
} from './relay-adapters.js';

/** How the woken turn ended, as far as the dispatcher knows. */
export type PeerTurnEnd = 'ended' | 'wall_clock_cap' | 'stopped';

/** How long the record of a target that may have taken a message is waited for before the message fails. */
export const UNCONFIRMED_WAIT_MS = 10 * 60 * 1000;

/** How much of a message that did not arrive its asker is shown, to know which one it was. */
const QUOTED_CHARS = 120;

const quoted = (row: PeerMessageRow): string => JSON.stringify([...row.body].slice(0, QUOTED_CHARS).join(''));

const automaticId = (row: PeerMessageRow): string => `pm_auto_${row.id}`;

/** The row may be answered, and nobody answered it yet; `replyId` is the automatic message's own. */
function isUnanswered(row: PeerMessageRow, replyId: string): boolean {
  return mayBeAnsweredAutomatically(row) && !peerMessagesDb.get(replyId)
    && !peerMessagesDb.answeredInChain(row.chain_id, row.to_session_id, row.from_session_id, row.updated_at);
}

const END_NOTE: Record<Exclude<PeerTurnEnd, 'ended'>, string> = {
  wall_clock_cap: 'nassaj stopped that turn at its time limit, before it finished.',
  stopped: 'A member stopped that turn before it finished.',
};

/** The reply's text: the answer alone when the turn finished with one, else what happened and what there is. */
function replyText(answer: RelayFinalAnswer, end: PeerTurnEnd): string {
  const text = answer.text?.trim() ? answer.text : null;
  if (answer.finished && text) return text;
  if (answer.finished) return 'That session finished its turn without writing an answer.';
  const note = end === 'ended' ? 'That turn ended early, before it finished.' : END_NOTE[end];
  return text ? `${note} What it had written:\n\n${text}` : `${note} It had written nothing.`;
}

/**
 * Queues the automatic reply `row` is still owed, if any. The caller has proven the delivery
 * and has not settled the row yet. A refusal (permission, caps) is the relay's ordinary one.
 */
export function sendAutoReply(adapters: RelayAdapters, row: PeerMessageRow, end: PeerTurnEnd, personJoined = false): void {
  const adapter = adapterOfSession(adapters, row.to_session_id);
  const recordPath = recordPathOf(adapters, row.to_session_id);
  if (!adapter.finalAnswer || !recordPath || row.delivery_path !== 'resume' || !isUnanswered(row, automaticId(row))) return;
  // The live controller can know about a member before the rollout has flushed the steer.
  if (personJoined) { queueReadNotice(adapters, row); return; }
  const answer = adapter.finalAnswer(recordPath, scanStartOf(adapter, recordPath, row.proof_scan_offset), row.ref_token, row.to_session_id);
  // B-2319: a member wrote into that turn, so what it ended with may be his answer, not the asker's.
  if (answer.personJoined) { queueReadNotice(adapters, row); return; }
  sendAsTarget(adapters, row, automaticId(row), replyText(answer, end));
}

/** A witnessed question gets only a receipt at turn end. Its host's answer belongs to the member. */
export function sendReadNotice(adapters: RelayAdapters, row: PeerMessageRow): void {
  const adapter = adapterOfSession(adapters, row.to_session_id);
  if (row.delivery_path === 'steer' && adapter.steerProof === 'witnessed') queueReadNotice(adapters, row);
}

/** The receipt itself, once: the turn read the message and nothing it wrote goes along. */
function queueReadNotice(adapters: RelayAdapters, row: PeerMessageRow): void {
  if (!isUnanswered(row, deliveryNoticeId(row.id))) return;
  const { label } = adapterOfSession(adapters, row.to_session_id);
  sendAsTarget(adapters, row, deliveryNoticeId(row.id),
    `That ${label} session read your message during its running turn and ended the turn without replying.`);
}

/**
 * Tells the asker that nassaj could not read the target's record in time, so whether the message
 * arrived is not known. For every harness, once, unless the target answered by itself meanwhile.
 */
export function sendUnconfirmedNotice(adapters: RelayAdapters, row: PeerMessageRow): void {
  if (!isUnanswered(row, deliveryNoticeId(row.id))) return;
  const { label } = adapterOfSession(adapters, row.to_session_id);
  sendAsTarget(adapters, row, deliveryNoticeId(row.id), `The record of that ${label} session could not be read for `
    + `${UNCONFIRMED_WAIT_MS / 60_000} minutes after it was handed your message, so it is not known whether the message arrived. It was not sent `
    + `again, because that could run it twice. The message began: ${quoted(row)}`);
}

/** What the common causes mean; any other one is shown as its code. */
const FAILURE_REASON: Readonly<Record<string, string>> = {
  CREDENTIAL_NOT_LINKED: 'it runs on the sending member\'s own account, and that member has no linked account for that harness in nassaj',
  shared_writing_unsupported: 'that conversation cannot be continued on another member\'s account on this server',
  parked_expired: 'that session was stopped or closed, and no member wrote there within 72 hours',
  no_transcript: 'that session has no conversation record to continue',
};

/** Tells the sending session, once, that its message failed before it was delivered. Never about a notice. */
export function sendFailureNotice(adapters: RelayAdapters, row: PeerMessageRow): void {
  if (isDeliveryNotice(row) || peerMessagesDb.get(deliveryNoticeId(row.id))) return;
  const { label } = adapterOfSession(adapters, row.to_session_id);
  const cause = row.cause ?? 'unknown';
  const reason = Object.hasOwn(FAILURE_REASON, cause) ? `${FAILURE_REASON[cause]} (${cause})` : cause;
  sendAsTarget(adapters, row, deliveryNoticeId(row.id), `Your message to that ${label} session was not delivered: ${reason}. `
    + `It will not be tried again. The message began: ${quoted(row)}`);
}

/**
 * Queues `message` to the row's sender in the name of its target, through the ordinary intake: every
 * rule of a send holds. An answer is sent by the member the turn ran as, so one who was not added to
 * the asker's project cannot write there this way either. nassaj's own notice holds no member's text
 * but the asker's, and is sent by the asker.
 */
function sendAsTarget(adapters: RelayAdapters, row: PeerMessageRow, id: string, message: string): void {
  const adapter = adapterOfSession(adapters, row.to_session_id);
  const userId = id === automaticId(row) ? deliveryAccount(row).userId : row.run_user_id ?? row.from_user_id;
  const run = createPeerRunState({ activeMemberCount: readActiveMemberCount(), userId,
    sessionId: row.to_session_id, permissionMode: null });
  run.modeCategory = adapter.modeCategory(recordPathOf(adapters, row.to_session_id), readSessionMode(row.to_session_id, row.to_user_id));
  run.chainId = row.chain_id;
  run.parentId = row.id;
  const sent = enqueuePeerMessage({ run, senderSessionId: row.to_session_id, senderAgentId: null, targetSessionId: row.from_session_id,
    message, summary: null, hop: Math.min(row.hop + 1, PEER_HOP_MAX), notifyWhenIdle: false, automaticId: id });
  // Nobody reads this result: a missing permission, a cap or a fault must leave a trace.
  if (sent.status === 'refused') {
    console.warn(JSON.stringify({ level: 'warn', msg: 'peer_auto_reply_refused', component: 'peer-relay', id: row.id,
      fromSessionId: row.to_session_id, toSessionId: row.from_session_id, refusedRowId: sent.id }));
  }
}
