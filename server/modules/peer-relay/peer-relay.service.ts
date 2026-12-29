/**
 * ADR-219 — the relay's intake: a relayed SendMessage becomes a durable
 * `peer_messages` row (queued or refused), and ListAgents becomes the sessions
 * the caller can see (peer-session-list.ts). Identity, mode and hop come from the sender's run entry
 * and the server's tables, never from the tool input. Any member added to the
 * target's project is queued like its owner (T-2212); there is no hold.
 *
 * External seams (session read predicate, dispatcher kick, UI fan-out) are
 * injected at the composition root; unconfigured they fail closed.
 */

import { randomUUID } from 'node:crypto';

import { auditLogDb, closedSessionsDb, sessionsDb, type AuditAction, type PeerMessageRow } from '@/modules/database/index.js';
// eslint-disable-next-line boundaries/dependencies -- ADR-219: the relay's own tables, imported as leaves so a test that mocks the database barrel (for claude-sdk.js) does not have to know them.
import { peerMessagesDb } from '@/modules/database/repositories/peer-messages.db.js';
// eslint-disable-next-line boundaries/dependencies -- ADR-241 L6: the purge event as a leaf (tests mock the barrel).
import { onSessionContentPurged, type SessionContentPurgedEvent } from '@/modules/database/session-row-deletion.js';

// eslint-disable-next-line boundaries/no-unknown -- the single IS_PLATFORM source (server/constants/config.js).
import { IS_PLATFORM } from '../../constants/config.js';

import { buildPeerMessageFrame, toPeerMessageView, type PeerMessageView } from './peer-events.js';
import type { PeerHookDependencies } from './peer-hook.js';
import { deliveryAccount, payerOf } from './peer-payer.js';
import {
  decideIntake, nextHop, PEER_AUTO_REPLY_AGENT, PEER_LOOP_GUARD, PEER_PARKED_TTL_MS, PEER_REPLY_WINDOW_MS,
  PEER_TARGET_QUEUE_HARD_MAX, PEER_TARGET_QUEUE_MAX, peerReceiveBlocker, type IntakeRefusalCause, type TargetOwnerBlocker,
} from './peer-policy.js';
import { readActiveMembers } from './peer-spawn-policy.js';
import { notePeerSteerResult } from './peer-steer.js';
import {
  describePeerSessions, findPeerSessions, membersBehind, peerTargetHold, starterLabel, type PeerTargetHold,
} from './peer-session-list.js';
import { peerSenders, toPeerTurnResult, type PeerDeliveryTurn, type PeerRunState } from './peer-run.js';
import type { TargetOwnerResolver } from './relay-adapters.js';
import {
  isAttributeId, newPeerRefToken, preparePeerBody, quotedSessionLabel, sessionLabel, sha256Hex, type PeerReplyBlocker,
} from './peer-wire.js';

const HOUR_MS = 60 * 60 * 1000;
const SUMMARY_MAX = 200;

export type PeerRelayDependencies = {
  /** Read access (chat-websocket isSessionVisibleToUser): which sessions a sender is told about at all. Never decides a send. */
  canReadSession: (sessionId: string, userId: number) => boolean;
  /**
   * The member was added to the session's project and may write there (chat-websocket
   * isSharedSessionWriter). THE rule of who may send (T-2276, owner 2026-12-23), asked at send
   * and at delivery for every path and harness: with any other account, or a steer, he may not either.
   */
  isProjectMember: (sessionId: string, userId: number) => boolean;
  /** The member a delivery to the session runs for, and what stands against it (ADR-280 §5). */
  targetOwner: TargetOwnerResolver;
  /** Wakes the dispatcher after a row was queued. */
  kickDispatcher: () => void;
  /** Delivers a serialized frame to a session's gated mirrors. */
  notifySession: (sessionId: string, serialized: string) => void;
  activeMemberCount: () => number;
  /** Why delivery cannot run on this node (kill switch), or to `provider`'s sessions (ignoring dispatch path), or null. */
  deliveryUnavailable: (provider?: string) => string | null;
  /** IS_PLATFORM (P2 §2): another member's send is refused there (`cross_user`). */
  platformMode: () => boolean;
  /** Whether a session is running a turn now; null when its harness cannot tell (list display only). */
  sessionRunning: (sessionId: string, provider: string) => boolean | null;
  now: () => number;
};

/**
 * A session's EFFECTIVE permission mode as nassaj last spawned it for `ownerUserId`
 * (the `session_permission_modes` record), or null when no such spawn was recorded.
 * The relay's only mode source: never the transcript (ADR-219). Never throws.
 */
export function readSessionMode(sessionId: string, ownerUserId: number | null): string | null {
  if (ownerUserId === null) return null;
  try {
    return peerMessagesDb.getSessionMode(sessionId, ownerUserId);
  } catch {
    return null;
  }
}

/** Records the mode a spawn actually handed the CLI (called by claude-sdk.js at spawn). Never throws. */
export function recordSessionMode(sessionId: string | null, ownerUserId: unknown, permissionMode: unknown): void {
  if (!sessionId || !Number.isInteger(ownerUserId) || (ownerUserId as number) <= 0) return;
  if (typeof permissionMode !== 'string' || !permissionMode) return;
  try {
    peerMessagesDb.setSessionMode(sessionId, ownerUserId as number, permissionMode, deps.now());
  } catch {
    /* a missing table on an old node: a delivery then runs in the asking mode */
  }
}

const defaults: PeerRelayDependencies = {
  canReadSession: () => false,
  isProjectMember: () => false,
  targetOwner: (sessionId) => {
    const userId = peerMessagesDb.strictSpawnOwner(sessionId);
    return { userId, blocker: userId === null ? 'owner_unknown' : null, unreadable: false };
  },
  kickDispatcher: () => undefined,
  notifySession: () => undefined,
  activeMemberCount: () => readActiveMembers(),
  deliveryUnavailable: () => null,
  platformMode: () => IS_PLATFORM,
  sessionRunning: () => null,
  now: Date.now,
};

let deps: PeerRelayDependencies = { ...defaults };

/** Composition-root seam (server/index.js); tests reset through it too. */
export function configurePeerRelay(overrides: Partial<PeerRelayDependencies>): void {
  deps = { ...deps, ...overrides };
}

/** Test seam: back to the fail-closed defaults plus `overrides`; every writer is a project member unless a test says who is. */
export function resetPeerRelayForTests(overrides: Partial<PeerRelayDependencies> = {}): void {
  deps = { ...defaults, isProjectMember: overrides.canReadSession ?? defaults.isProjectMember, ...overrides };
}

/** The relay's configured seams (read by the park module). */
export function peerRelayDeps(): Readonly<PeerRelayDependencies> {
  return deps;
}

/** Everyone behind this row was added to its target's project, asked again at delivery (older rows too). */
export function sendersInProject(row: Pick<PeerMessageRow, 'from_user_id' | 'run_user_id' | 'to_session_id'>): boolean {
  return membersBehind([row.from_user_id], row.run_user_id).every((userId) => deps.isProjectMember(row.to_session_id, userId));
}

/** Active member count for the spawn-time relay mode (never throws; errors → relay). */
export function readActiveMemberCount(): number {
  return readActiveMembers(() => deps.activeMemberCount());
}

export type PeerSendRequest = {
  run: PeerRunState;
  senderSessionId: string;
  senderAgentId: string | null;
  targetSessionId: string;
  message: string;
  summary: string | null;
  hop: number;
  notifyWhenIdle: boolean;
  /** Server only (peer-auto-reply.ts): the row id of an automatic reply, which marks the row as one. */
  automaticId?: string;
};

export type PeerSendOutcome = { status: 'queued' | 'refused'; id: string | null; text: string };

const refusal = (text: string, id: string | null = null): PeerSendOutcome => ({ status: 'refused', id, text });

/** One text for an unknown id and a session the sender may not see: existence is never disclosed. */
const noSuchSession = (run: PeerSendRequest['run']): string => (
  `refused: no nassaj session you can see has that id; use ${run.tools.list}`);

/** `payerUserId`: the member whose account the message runs on where another member's can (T-2276). */
type TargetFacts = { title: string | null; payerUserId: number | null; targetUserId: number | null; projectPath: string | null; ownerBlocker: TargetOwnerBlocker | null };

/**
 * Server facts about the target session, or a refusal text. Nothing about a session is
 * told to a sender who may not see it.
 */
function readTarget(req: PeerSendRequest, writers: readonly number[], canWrite: boolean): TargetFacts | string {
  if (!isAttributeId(req.targetSessionId)) return 'the address is not a nassaj session id';
  if (req.targetSessionId === req.senderSessionId) return 'a session cannot relay a message to itself';
  const row = sessionsDb.getSessionById(req.targetSessionId);
  if (!row || !canWrite) return noSuchSession(req.run);
  const blocker = peerReceiveBlocker(row.provider);
  if (blocker) return `refused: ${blocker} yet; the message was not sent`;
  const unavailable = deps.deliveryUnavailable(row.provider);
  if (unavailable) return `relay unavailable: ${unavailable}`;
  const owner = deps.targetOwner(req.targetSessionId, row.provider, writers);
  return {
    title: row.custom_name ?? null,
    payerUserId: payerOf(req.run, req.targetSessionId),
    targetUserId: owner.userId,
    ownerBlocker: owner.blocker,
    projectPath: row.project_path ?? null,
  };
}

/** `not_visible` has no text of its own: it reads as an unknown id (noSuchSession). */
type RefusalCause = Exclude<IntakeRefusalCause, 'not_visible'> | 'loop_guard' | 'target_queue_full';

/** L6: one explicit reason per cause (the model reads it as the SendMessage result). */
const REFUSAL_TEXT: Record<RefusalCause, string> = {
  owner_unknown: 'the target session has no single owner whose account nassaj could run the delivery on',
  owner_inferred: 'nassaj only assumes who started that session (it was found in that member\'s folder), so only that member can '
    + 'message it, alone and from a session of their own; once that member opens it in nassaj and writes there, '
    + 'it receives messages like any other',
  not_in_owner_store: 'that conversation is not in the store its member\'s account opens (it is probably in the server\'s old '
    + 'shared one), so nassaj cannot continue it and writing there does not help; ask your user to start a new session instead',
  cross_user: 'this server runs in platform mode, where a message to another member\'s session cannot be relayed',
  sender_not_in_project: 'only members added to that session\'s project can send messages there, on any account, and your user (or a '
    + 'member who steered this turn) is not one; they can ask to be added to the project, then send it again',
  loop_guard: `this session already sent ${PEER_LOOP_GUARD.perOrderedPair} messages to that session in the last `
    + `${PEER_LOOP_GUARD.windowMs / 60_000} minutes (relay loop guard); wait, or ask your user before sending more`,
  target_queue_full: `${PEER_TARGET_QUEUE_MAX} messages are already waiting for the target session; `
    + 'try again once some are delivered',
};

type RowVerdict = { state: 'queued' } | { state: 'refused'; cause: RefusalCause };

/** The new row for `req` from `sender` (identity from the run, never the tool input). */
function newRow(req: PeerSendRequest, sender: number, facts: TargetFacts, verdict: RowVerdict) {
  const { body, bytes, truncated } = preparePeerBody(req.message);
  const id = req.automaticId ?? `pm_${randomUUID()}`;
  const { parentId, chainId } = req.run.replyParents.get(req.targetSessionId) ?? req.run;
  // The mark of an automatic reply is the server's: a caller's agent id can never be it.
  const callerAgentId = req.senderAgentId === PEER_AUTO_REPLY_AGENT ? null : req.senderAgentId;
  const row = {
    id, ref_token: newPeerRefToken(), chain_id: chainId ?? `pc_${randomUUID()}`,
    from_user_id: sender, from_session_id: req.senderSessionId, from_agent_id: req.automaticId ? PEER_AUTO_REPLY_AGENT : callerAgentId,
    from_mode: req.run.modeCategory, to_user_id: facts.targetUserId, to_session_id: req.targetSessionId,
    run_user_id: facts.payerUserId, project_id: null, body, body_sha256: sha256Hex(body), body_bytes: bytes,
    summary: req.summary ? [...req.summary].slice(0, SUMMARY_MAX).join('') : null, hop: req.hop,
    parent_id: parentId, notify_when_idle: req.notifyWhenIdle ? 1 : 0,
    state: verdict.state, cause: verdict.state === 'refused' ? verdict.cause : null, now: deps.now(),
  };
  return { row, truncated };
}

/** Refusals per sender session per hour (qa م-4); beyond it, a refusal leaves no row. */
const REFUSED_ROWS_PER_HOUR = 20;

/** A refusal before any row: delivery off on this node. No hourly send limit (T-2210). */
function preIntakeRefusal(): string | null {
  const unavailable = deps.deliveryUnavailable();
  return unavailable ? `relay unavailable: ${unavailable}` : null;
}

/** The session a send reached, so a title that matched another member's session is noticed. */
function targetLabel(sessionId: string, facts: TargetFacts, sender: number): string {
  const starter = facts.targetUserId === null ? null : peerMessagesDb.memberName(facts.targetUserId);
  return `nassaj:${sessionId} ${quotedSessionLabel(facts.title ?? 'untitled')}, `
    + `started by ${starterLabel(starter, facts.targetUserId === sender)}`;
}

/** A refused verdict: a row (for the sender's view) only under the per-session refusal cap. */
function refuseVerdict(req: PeerSendRequest, sender: number, facts: TargetFacts, cause: RefusalCause): PeerSendOutcome {
  const text = `refused: ${REFUSAL_TEXT[cause]} (target: ${targetLabel(req.targetSessionId, facts, sender)})`;
  if (peerMessagesDb.countRefusedFromSessionSince(req.senderSessionId, deps.now() - HOUR_MS) >= REFUSED_ROWS_PER_HOUR) {
    return refusal(text);
  }
  const { row } = newRow(req, sender, facts, { state: 'refused', cause });
  peerMessagesDb.insert(row);
  publishPeerMessage(peerMessagesDb.get(row.id) as PeerMessageRow);
  return refusal(text, row.id);
}

/** P2d loop guard (qa M2): this ordered session pair already sent its quota since `sinceMs`. */
function loopGuardTripped(req: PeerSendRequest, sinceMs: number): boolean {
  return peerMessagesDb.countPairSince(req.senderSessionId, req.targetSessionId, sinceMs) >= PEER_LOOP_GUARD.perOrderedPair;
}

/**
 * An admitted send: queued within the loop guard and the per-target cap, both counted
 * and inserted in one statement (qa P3); a refused insert is then told which limit held.
 * Held rows never take the place of a reply, which is what the session waits for (ADR-280).
 */
function queueIntake(req: PeerSendRequest, sender: number, facts: TargetFacts): PeerSendOutcome {
  const { row: draft, truncated } = newRow(req, sender, facts, { state: 'queued' });
  const pairSinceMs = deps.now() - PEER_LOOP_GUARD.windowMs;
  const target = targetLabel(req.targetSessionId, facts, sender);
  const isReply = peerMessagesDb.isReply({ ...draft, created_at: draft.now }, PEER_REPLY_WINDOW_MS);
  if (!peerMessagesDb.insertWithinLimits(draft, { maxWaiting: PEER_TARGET_QUEUE_MAX,
    pastHeld: isReply ? PEER_TARGET_QUEUE_HARD_MAX : null, pairMax: PEER_LOOP_GUARD.perOrderedPair, pairSinceMs })) {
    if (!loopGuardTripped(req, pairSinceMs)) return refuseVerdict(req, sender, facts, 'target_queue_full');
    auditPeer('peer_relay_loop_guard', sender, { fromSessionId: req.senderSessionId, toSessionId: req.targetSessionId });
    return refuseVerdict(req, sender, facts, 'loop_guard');
  }
  const row = peerMessagesDb.get(draft.id) as PeerMessageRow;
  publishPeerMessage(row);
  deps.kickDispatcher();
  return { status: 'queued', id: row.id, text: queuedText(row, target, truncated) };
}

/**
 * Intake of one relayed send. Never throws: a failure is a refusal text the hook
 * returns to the sender. The sender is the run's member, or the latest member whose
 * steer joined the run (qa H2); every one of them must be able to write the target (C1). Accepted sends have no hourly limit (T-2210) but a loop
 * guard and a per-target cap (qa M2); refused rows are capped (20/h per sender
 * session) so refusals cannot flood the table.
 */
export function enqueuePeerMessage(req: PeerSendRequest): PeerSendOutcome {
  try {
    const senders = peerSenders(req.run);
    if (senders === null) return refusal('relay unavailable: the sending run has no member identity');
    const { sender } = senders;
    const early = preIntakeRefusal();
    if (early) return refusal(early);
    const senderCanSeeTarget = senders.writers.every((userId) => deps.canReadSession(req.targetSessionId, userId));
    const facts = readTarget(req, senders.writers, senderCanSeeTarget);
    if (typeof facts === 'string') return refusal(facts);
    const inProject = membersBehind(senders.writers, facts.payerUserId).every((userId) => deps.isProjectMember(req.targetSessionId, userId));
    const verdict = decideIntake({ senderUserId: sender, targetUserId: facts.targetUserId, ownerBlocker: facts.ownerBlocker, sendersInProject: inProject,
      platform: deps.platformMode(), senderCanSeeTarget });
    if (verdict.kind === 'queue') return queueIntake(req, sender, facts);
    return verdict.cause === 'not_visible' ? refusal(noSuchSession(req.run)) : refuseVerdict(req, sender, facts, verdict.cause);
  } catch (error) {
    auditPeer('peer_relay_intake_failed', null, { error: error instanceof Error ? error.message : String(error) });
    return refusal('relay unavailable: the message could not be recorded');
  }
}

const HELD_TEXT = 'so the message is held, not delivered: it is delivered only after';
const HELD_END = `It expires if that does not happen within ${PEER_PARKED_TTL_MS / HOUR_MS} hours; tell your user it is waiting. `;

type DeliveryState = NonNullable<PeerTargetHold> | 'idle' | 'stopped_reply';

/** What the dispatcher will do with a row just queued: a reply wakes a stopped session (ADR-280 D2). */
function deliveryOf(row: PeerMessageRow): DeliveryState {
  const hold = peerTargetHold(row.to_session_id, closedSessionsDb.isClosed(row.to_session_id));
  const wakes = hold === 'stopped' && peerMessagesDb.sessionParkedAt(row.to_session_id) !== null
    && peerMessagesDb.isWakeReply(row, PEER_REPLY_WINDOW_MS);
  return wakes ? 'stopped_reply' : hold ?? 'idle';
}

const DELIVERY_TEXT: Record<DeliveryState, string> = {
  idle: 'It can join a compatible running turn, otherwise it waits until the session is idle. ',
  closed: `That session is closed, ${HELD_TEXT} someone reopens the session and a member writes there. ${HELD_END}`,
  stopped: 'A member stopped that session and this is not a reply to a message it sent, '
    + `${HELD_TEXT} a member writes there. ${HELD_END}`,
  stopped_reply: 'A member stopped that session, but this is a reply to a message it sent, so it wakes that session, '
    + 'no sooner than about a minute after the stop. ',
};

/**
 * Why the woken session could not send the row's sender anything back, or null: the member the
 * delivery runs as needs the same permission as every other sender: being added to that project.
 */
export function replyBlocker(row: PeerMessageRow): PeerReplyBlocker | null {
  if (nextHop(row.hop) === null) return 'length_limit';
  const asker = sessionsDb.getSessionById(row.from_session_id);
  if (asker && (peerReceiveBlocker(asker.provider) || deps.deliveryUnavailable(asker.provider))) return 'cannot_receive';
  const { userId: runUserId } = deliveryAccount(row);
  if (runUserId === null || !deps.isProjectMember(row.from_session_id, runUserId)) return 'not_writable';
  return !asker || deps.targetOwner(row.from_session_id, asker.provider, [runUserId]).blocker ? 'cannot_receive' : null;
}

const NO_REPLY_TEXT: Record<PeerReplyBlocker, string> = {
  length_limit: 'through the relay: this chain of messages has reached its length limit',
  not_writable: 'through the relay: the member that session runs for cannot write to your session',
  cannot_receive: 'through the relay: your own session cannot receive messages from that one',
};

/** Said when the sender's account cannot be used there: the cost falls on another member. */
function ownerPaysText(row: PeerMessageRow): string {
  const ownerPays = row.run_user_id !== null && deliveryAccount(row).userId !== row.run_user_id;
  return ownerPays ? 'Only its owner can continue that conversation, so the message runs on the account of that session\'s owner, not yours. ' : '';
}

/** The hook's success text (Alternative 3: the deny reason states success), with the real delivery state. */
function queuedText(row: PeerMessageRow, target: string, truncated: boolean): string {
  const blocker = replyBlocker(row);
  return `SUCCESS (not an error): nassaj queued this message for session ${target} `
    + `(relay id ${row.id}). ${DELIVERY_TEXT[deliveryOf(row)]}${ownerPaysText(row)}Do not send it again.`
    + (blocker ? ` No reply can come back ${NO_REPLY_TEXT[blocker]}, so do not wait for one.` : '')
    + (truncated ? ' Note: the message was longer than 8 KB and was cut to 8 KB.' : '');
}

/**
 * Sends the row's UI frame to the sender's mirrors, and to the target's unless
 * the row was refused (qa م-4: a refused send never reaches the target). Never throws.
 */
export function publishPeerMessage(row: PeerMessageRow): void {
  try {
    const serialized = JSON.stringify(buildPeerMessageFrame(row, senderName(row.from_session_id), senderName(row.to_session_id)));
    deps.notifySession(row.from_session_id, serialized);
    if (row.state !== 'refused' && row.to_session_id !== row.from_session_id) deps.notifySession(row.to_session_id, serialized);
  } catch {
    /* the UI view must never break the relay */
  }
}

/** Server-derived display name of a session (its sanitized title), never message text. */
export function senderName(sessionId: string): string {
  try {
    const name = sessionsDb.getSessionById(sessionId)?.custom_name;
    const title = typeof name === 'string' ? sessionLabel(name) : '';
    return title || 'session';
  } catch {
    return 'session';
  }
}

/** Audit line for relay decisions (no body text). Never throws. */
export function auditPeer(action: AuditAction, userId: number | null, metadata: Record<string, unknown>): void {
  try {
    auditLogDb.record(action, { userId, metadata });
  } catch {
    /* auditing must never break the relay */
  }
}

export type PeerPromptDecision = {
  sessionId: string; requestId: string; toolName: string | null; allowed: boolean; allow: boolean;
  requesterUserId: unknown; requesterAuthKind: string | null; ownerUserId: unknown;
};

/**
 * ADR-219 P2 (qa م-4): the record of an answer to a prompt raised by a relay
 * delivery turn — who answered, with which credential kind, and whether the
 * ownership check admitted it. No tool input, no message text. Never throws.
 */
export function recordPeerPromptDecision(decision: PeerPromptDecision): void {
  const userId = Number.isSafeInteger(Number(decision.requesterUserId)) ? Number(decision.requesterUserId) : null;
  auditPeer('peer_relay_prompt_decided', userId, {
    sessionId: decision.sessionId, requestId: decision.requestId, toolName: decision.toolName, admitted: decision.allowed,
    allow: decision.allow, requesterAuthKind: decision.requesterAuthKind,
    requesterIsOwner: userId !== null && userId === Number(decision.ownerUserId),
  });
}

/** Records the session's latest reported total (the next peer turn's baseline). Never throws. */
export function notePeerSessionCost(sessionId: string | null, totalCostUsd: unknown): void {
  if (!sessionId || typeof totalCostUsd !== 'number' || !Number.isFinite(totalCostUsd) || totalCostUsd < 0) return;
  try {
    peerMessagesDb.setCostTotal(sessionId, totalCostUsd, deps.now());
  } catch {
    /* a missing table on an old node must not break a run */
  }
}

/** Records an agent born in a peer-woken run (ح-2 c). Never throws. */
export function notePeerAgentBirth(run: PeerRunState, sessionId: string | null, agentId: unknown): void {
  if (!sessionId || run.peerHop <= 0 || typeof agentId !== 'string' || !agentId) return;
  try {
    peerMessagesDb.recordAgentOriginHop(sessionId, agentId, run.peerHop, deps.now());
  } catch {
    /* fail open on the record: the run's own hop still applies */
  }
}

/** An agent's origin hop (0 when unknown). Never throws; an error reads as the cap. */
export function readAgentOriginHop(sessionId: string, agentId: string): number {
  try {
    return peerMessagesDb.getAgentOriginHop(sessionId, agentId);
  } catch {
    return Number.MAX_SAFE_INTEGER;
  }
}

type RunMessage = {
  type?: unknown; subtype?: unknown; parent_tool_use_id?: unknown;
  task_id?: unknown; total_cost_usd?: unknown; is_error?: unknown;
};

/**
 * Live hook for every raw SDK message of a Claude run: records agents born in a
 * peer-woken run (task_started), the session's running cost total (each top-level
 * result) and hands a delivery turn, and every row steered into the run, its results.
 * Never throws.
 */
export function observePeerRunMessage(run: PeerRunState, delivery: PeerDeliveryTurn | null,
  sessionId: string | null, raw: unknown): void {
  const message = raw && typeof raw === 'object' ? raw as RunMessage : null;
  if (!message) return;
  try {
    if (sessionId && !run.sessionId) run.sessionId = sessionId;
    if (message.type === 'system' && message.subtype === 'task_started') notePeerAgentBirth(run, sessionId, message.task_id);
    if (message.type !== 'result' || message.parent_tool_use_id) return;
    notePeerSessionCost(sessionId, message.total_cost_usd);
    const result = toPeerTurnResult(message as Record<string, unknown>);
    delivery?.onResult(result);
    notePeerSteerResult(run, result);
  } catch {
    /* the relay's bookkeeping must never break a run */
  }
}

/** The hook's dependencies: this service plus the caller's ADR-218 registry lookup. */
export function createPeerHookDependencies(isKnownAgent: (sessionId: string, value: string) => boolean): PeerHookDependencies {
  return {
    isKnownAgent,
    agentOriginHop: readAgentOriginHop,
    findSessions: (run, excludeSessionId, matches) => findPeerSessions(run, excludeSessionId, matches, deps),
    describeSessions: (request) => describePeerSessions(request, deps),
    enqueue: enqueuePeerMessage,
    audit: auditPeer,
  };
}

const HISTORY_LIMIT = 200;

/**
 * The peer rows of a session for `GET /api/sessions/:id/peer-messages` (the
 * caller has passed the session read gate). Refused rows are listed only on
 * the sender's session, as the live frame is (qa م-4).
 */
export function listPeerMessageViews(sessionId: string): PeerMessageView[] {
  return peerMessagesDb.listForSession(sessionId, HISTORY_LIMIT)
    .filter((row) => row.state !== 'refused' || row.from_session_id === sessionId)
    .map((row) => toPeerMessageView(row, senderName(row.from_session_id), senderName(row.to_session_id)))
    .reverse();
}

/**
 * ADR-241 L6: after a hard delete commits, each relay row kept for a surviving party
 * is re-sent to THAT party only, so an open bubble shows "content deleted with its
 * session" (retired holds have no card any more, T-2212). Never throws.
 */
export function publishPurgedPeerRows(event: SessionContentPurgedEvent): void {
  const deleted = new Set(event.sessionIds);
  const survivor = (from: string, to: string): string | null => (deleted.has(from) ? (deleted.has(to) ? null : to) : from);
  for (const id of event.purge.peer.survivingMessageIds) {
    try {
      const row = peerMessagesDb.get(id);
      const target = row ? survivor(row.from_session_id, row.to_session_id) : null;
      if (row && target) {
        deps.notifySession(target, JSON.stringify(buildPeerMessageFrame(row, senderName(row.from_session_id), senderName(row.to_session_id))));
      }
    } catch { /* the UI view must never break the delete */ }
  }
}

onSessionContentPurged(publishPurgedPeerRows);
