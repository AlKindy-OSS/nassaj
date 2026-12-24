/**
 * ADR-280 §3 — what a relay tool does for a run: list the sessions it can see, send one of
 * them a message, and (ADR-281) reach its member's reminders.
 *
 * Only wiring: the list, the recipient grammar, the hop rule and the intake are the ones
 * Claude's hook uses. Nothing in the input can name a sender; it is read from the run.
 */

import { callReminderTool } from '@/modules/reminders/index.js';

import { ambiguousText, sendToSession } from './peer-hook.js';
import { classifyRecipient } from './peer-recipient.js';
import { enqueuePeerMessage, peerRelayDeps } from './peer-relay.service.js';
import { peerSenders } from './peer-run.js';
import { describePeerSessions, findPeerSessions } from './peer-session-list.js';
import type { RelayRunGrant } from './relay-run-token.js';

export const RELAY_LIST_TOOL = 'list_sessions';
export const RELAY_SEND_TOOL = 'send_message';

export type RelayToolResult = { text: string; isError: boolean };

const refused = (text: string): RelayToolResult => ({ text, isError: true });

/** One page of the sessions the members behind this run can see. */
export function listSessions(grant: RelayRunGrant, input: Record<string, unknown>): RelayToolResult {
  const text = describePeerSessions(
    { run: grant.run, sessionId: grant.run.sessionId, cwd: grant.cwd, cursor: input.cursor }, peerRelayDeps(),
  );
  return { text, isError: /^(?:refused|relay unavailable):/u.test(text) };
}

const NO_SUCH_RECIPIENT = `refused: that address is not a nassaj session you can see; use ${RELAY_LIST_TOOL}`;

/** The session a recipient names, or the refusal text. `main` and agent ids name nothing here. */
function resolveRecipient(grant: RelayRunGrant, to: string): { sessionId: string } | string {
  const { run } = grant;
  const verdict = classifyRecipient(to, {
    isKnownAgent: () => false,
    findSessions: (matches) => findPeerSessions(run, run.sessionId, matches, peerRelayDeps()),
  });
  if (verdict.kind === 'relay' && 'sessionId' in verdict.target) return verdict.target;
  if (verdict.kind === 'deny' && verdict.reason === 'ambiguous_title') return ambiguousText(verdict.candidates, run.tools.list);
  return NO_SUCH_RECIPIENT;
}

/** Queues one message from this run's session; every unknown input field is ignored. */
export function sendMessage(grant: RelayRunGrant, input: Record<string, unknown>): RelayToolResult {
  const { to, message, summary } = input;
  if (typeof to !== 'string' || !to.trim()) return refused('refused: "to" must be a session address, for example "nassaj:<id>"');
  if (typeof message !== 'string') return refused('refused: "message" must be text');
  const target = resolveRecipient(grant, to.trim());
  if (typeof target === 'string') return refused(target);
  const outcome = sendToSession({ run: grant.run, sessionId: grant.run.sessionId, agentId: null, effective: grant.run.peerHop },
    target.sessionId, { message, summary, notifyWhenIdle: false }, enqueuePeerMessage);
  return { text: outcome.text, isError: outcome.status !== 'queued' };
}

/**
 * A reminder tool for the run's member (ADR-281 §1). Refused once anyone else wrote into the turn:
 * another session or member must not set, read or cancel this member's reminders.
 */
export const reminderTool = (name: string) => (grant: RelayRunGrant, input: Record<string, unknown>): RelayToolResult => {
  const { userId, peerHop, sessionId } = grant.run;
  const writers = peerSenders(grant.run)?.writers ?? [];
  if (userId === null || peerHop > 0 || writers.some((writer) => writer !== userId) || writers.length === 0) {
    return refused('refused: another session or member wrote into this turn, so it cannot use reminders. '
      + 'Tell the user to ask again after this turn ends.');
  }
  return callReminderTool(name, { userId, sessionId, cwd: grant.cwd }, input);
};
