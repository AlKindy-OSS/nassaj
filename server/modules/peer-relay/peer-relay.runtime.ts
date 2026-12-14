/**
 * ADR-219 S1 — composition of the relay runtime: the dispatcher over the
 * `peer_messages` repository, the shared delivery ledger, the pinned transcript
 * proof scan and the sanctioned turn runner. server/index.js supplies only the
 * seams that live in other modules (run liveness, usage, cost, dispatch).
 */

import { closedSessionsDb, sessionsDb, type PeerMessageRow } from '@/modules/database/index.js';
// eslint-disable-next-line boundaries/dependencies -- ADR-219: the relay's own tables as a leaf (see peer-relay.service.ts).
import { peerMessagesDb } from '@/modules/database/repositories/peer-messages.db.js';
// eslint-disable-next-line boundaries/dependencies -- T-2212: the retired hold table as a leaf (one retiring write).
import { peerHoldsDb } from '@/modules/database/repositories/peer-holds.db.js';
import {
  ledgerHasDelivery, readLedger, scanJsonlForProofFrom, transcriptByteSize, writeDeliveryLedgerEntries,
} from '@/modules/workflow-supervisor/index.js';

import { createHarnessReachabilityProbe } from './peer-harness-probe.js';
import {
  createPeerDispatcher, isPeerDeliveryEnabled, type PeerDispatcher, type PeerDispatcherDependencies,
} from './peer-dispatcher.js';
import { PEER_PARKED_TTL_MS, quotaPercent } from './peer-policy.js';
import {
  configurePeerRelay, peerRelayDeps, publishPeerMessage, readSessionMode, senderName,
} from './peer-relay.service.js';
import { isPeerSessionParked } from './peer-park.js';
import { isPeerSteerEnabled, type PeerSteerTarget } from './peer-steer.js';
import { createPeerTurnRunner, peerTurnMaxMs, type PeerTurnRunnerDependencies } from './peer-turn-runner.js';

type UsageWindow = { utilization: number } | null | undefined;
type TurnWriter = { send(payload: unknown): void };

export type PeerRelayRuntimeInput<W extends TurnWriter> = Omit<PeerTurnRunnerDependencies<W>, 'getSession'> & {
  isSessionRunLive: (sessionId: string) => boolean;
  /** P2 live steer: the target's live steerable Claude run, or null. */
  findSteerTarget?: (sessionId: string) => PeerSteerTarget | null;
  resolveClaudeBinary: () => string;
  /** Usage windows of the user's own credentials (CLAUDE_CONFIG_DIR). */
  readUsage: (userId: number) => Promise<{ session: UsageWindow; weeklyAllModels: UsageWindow }>;
  /** Measured session total from the cost ledger, null when unavailable. */
  ledgerCostUsd: (sessionId: string, userId: number) => Promise<number | null>;
  /** ADR-089 write predicate: the one admission rule of a relayed message (T-2212). */
  canWriteSession: (sessionId: string, userId: number) => boolean;
  notifySession: (sessionId: string, serialized: string) => void;
  activeMemberCount: () => number;
  env?: NodeJS.ProcessEnv;
};

/** Why delivery cannot run on this node now (kill switch or an ignoring dispatch path), or null. */
function deliveryUnavailableReason(env: NodeJS.ProcessEnv, isUnsupportedPath: () => boolean): string | null {
  if (!isPeerDeliveryEnabled(env)) return 'relay delivery is disabled on this node';
  if (isUnsupportedPath()) return 'relay delivery is unavailable while hosted supervision is on for Claude';
  return null;
}

function log(level: 'info' | 'warn' | 'error', msg: string, meta: Record<string, unknown>): void {
  const line = JSON.stringify({ level, msg, component: 'peer-relay', ...meta });
  if (level === 'error') console.error(line);
  else console.info(line);
}

export type PeerDispatcherSeams = {
  env: NodeJS.ProcessEnv;
  isSessionRunLive: (sessionId: string) => boolean;
  findSteerTarget?: (sessionId: string) => PeerSteerTarget | null;
  harnessReachable: () => Promise<boolean>;
  readUsage: PeerRelayRuntimeInput<TurnWriter>['readUsage'];
  ledgerCostUsd: PeerRelayRuntimeInput<TurnWriter>['ledgerCostUsd'];
  runTurn: PeerDispatcherDependencies['runTurn'];
};

/** L5: parked rows nobody released for 72 h fail `parked_expired`; each is published (the notice). */
function expireParkedRows(nowMs: number): void {
  for (const id of peerMessagesDb.expireParked(nowMs - PEER_PARKED_TTL_MS, nowMs)) {
    const row = peerMessagesDb.get(id);
    if (row) publishPeerMessage(row);
  }
}

/** The dispatcher over the real repository, ledger and proof scan; external seams injected. */
export function buildPeerDispatcherDependencies(seams: PeerDispatcherSeams): PeerDispatcherDependencies {
  return {
    now: Date.now,
    enabled: () => isPeerDeliveryEnabled(seams.env),
    listDeliverable: (nowMs, limit) => peerMessagesDb.listDeliverable(nowMs, limit),
    listDelivering: () => peerMessagesDb.listDelivering(),
    claim: (id, nowMs, offset, path) => peerMessagesDb.claim(id, nowMs, offset, path),
    transition: (id, from, to, change) => peerMessagesDb.transition(id, from, to, change),
    defer: (id, nextAttemptAt, nowMs) => peerMessagesDb.defer(id, nextAttemptAt, nowMs),
    senderCanWrite: (row) => peerRelayDeps().canWriteSession(row.to_session_id, row.from_user_id),
    isSessionClosed: (sessionId) => closedSessionsDb.isClosed(sessionId),
    getRow: (id) => peerMessagesDb.get(id),
    isSessionRunLive: seams.isSessionRunLive,
    steerEnabled: () => isPeerSteerEnabled(seams.env),
    isParked: isPeerSessionParked,
    steerMaxTurnMs: () => peerTurnMaxMs(seams.env),
    findSteerTarget: seams.findSteerTarget,
    harnessReachable: seams.harnessReachable,
    quotaPercent: async (userId) => {
      const usage = await seams.readUsage(userId);
      return quotaPercent([usage.session, usage.weeklyAllModels]);
    },
    sessionMode: readSessionMode,
    senderName,
    transcriptPath: (sessionId) => sessionsDb.getSessionById(sessionId)?.jsonl_path ?? null,
    transcriptSize: transcriptByteSize,
    hasProof: scanJsonlForProofFrom,
    ledgerHas: (sessionId, id) => ledgerHasDelivery(readLedger(seams.env, sessionId), 'peer', id),
    ledgerCommit: (sessionId, row: PeerMessageRow) => writeDeliveryLedgerEntries(seams.env, sessionId,
      [{ kind: 'peer', deliveryId: row.id, ref: row.ref_token, outcome: 'DELIVERED' }]),
    costBaseline: (sessionId) => peerMessagesDb.getCostTotal(sessionId),
    ledgerCostUsd: seams.ledgerCostUsd,
    runTurn: seams.runTurn,
    publish: publishPeerMessage,
    log,
    memberName: (userId) => peerMessagesDb.memberName(userId) ?? 'member',
    sweep: expireParkedRows,
    retireHolds: () => peerHoldsDb.retireHeld(Date.now()),
  };
}

/** Builds the dispatcher and configures the intake; nothing runs until `start()`. */
export function createPeerRelayRuntime<W extends TurnWriter>(input: PeerRelayRuntimeInput<W>): PeerDispatcher {
  const runTurn = createPeerTurnRunner<W>({ ...input, getSession: (id) => sessionsDb.getSessionById(id) });
  const env = input.env ?? process.env;
  const dispatcher = createPeerDispatcher(buildPeerDispatcherDependencies({
    env,
    isSessionRunLive: input.isSessionRunLive,
    findSteerTarget: input.findSteerTarget,
    harnessReachable: createHarnessReachabilityProbe(input.resolveClaudeBinary),
    readUsage: input.readUsage,
    ledgerCostUsd: input.ledgerCostUsd,
    runTurn,
  }));
  configurePeerRelay({
    canWriteSession: input.canWriteSession,
    notifySession: input.notifySession,
    activeMemberCount: input.activeMemberCount,
    deliveryUnavailable: () => deliveryUnavailableReason(env, input.isUnsupportedPath),
    kickDispatcher: () => dispatcher.kick(),
  });
  return dispatcher;
}
