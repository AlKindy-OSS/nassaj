/**
 * ADR-219 S1 — composition of the relay runtime: the dispatcher over the
 * `peer_messages` repository, the shared delivery ledger, the pinned transcript
 * proof scan and the sanctioned turn runner. server/index.js supplies only the
 * seams that live in other modules (run liveness, cost, dispatch).
 */

import { closedSessionsDb, sessionsDb, type PeerMessageRow } from '@/modules/database/index.js';
// eslint-disable-next-line boundaries/dependencies -- ADR-219: the relay's own tables as a leaf (see peer-relay.service.ts).
import { peerMessagesDb } from '@/modules/database/repositories/peer-messages.db.js';
// eslint-disable-next-line boundaries/dependencies -- T-2212: the retired hold table as a leaf (one retiring write).
import { peerHoldsDb } from '@/modules/database/repositories/peer-holds.db.js';
import { ledgerHasDelivery, readLedger, writeDeliveryLedgerEntries } from '@/modules/workflow-supervisor/index.js';

import { sendAutoReply, sendFailureNotice, sendReadNotice, sendUnconfirmedNotice } from './peer-auto-reply.js';
import { createHarnessReachabilityProbe } from './peer-harness-probe.js';
import {
  createPeerDispatcher, isPeerDeliveryEnabled, provenJoinedWake, type PeerDispatcher, type PeerDispatcherDependencies,
} from './peer-dispatcher.js';
import { PEER_PARKED_TTL_MS } from './peer-policy.js';
import {
  configurePeerRelay, publishPeerMessage, readSessionMode, senderName, sendersInProject,
} from './peer-relay.service.js';
import { peerStopHold } from './peer-park.js';
import { isPeerSteerEnabled, type PeerSteerTarget } from './peer-steer.js';
import { armCrossHarnessRelay } from './relay-run-attach.js';
import { createPeerTurnRunner, peerTurnMaxMs, type PeerTurnRunnerDependencies } from './peer-turn-runner.js';
import {
  adapterDependencies, createRelayAdapters, targetOwnerResolver, type RelayAdapters, type RelayAdapterSeams,
} from './relay-adapters.js';

type TurnWriter = { send(payload: unknown): void };

export type PeerRelayRuntimeInput<W extends TurnWriter> = Omit<PeerTurnRunnerDependencies<W>, 'getSession' | 'adapters'> & {
  /** ADR-280: Codex's seams; absent ⇒ Codex sessions receive nothing. */
  codex?: RelayAdapterSeams['codex'];
  /** ADR-280: OpenCode's, likewise. */
  opencode?: RelayAdapterSeams['opencode'];
  /** ADR-280: Antigravity's, likewise. */
  antigravity?: RelayAdapterSeams['antigravity'];
  /** True when a claude chat turn would take a path that ignores the descriptor. */
  isUnsupportedPath: () => boolean;
  /** Hard stop of a Claude session's running turn. */
  abortSession: (sessionId: string, turnKey?: string) => Promise<unknown> | unknown;
  isSessionRunLive: (sessionId: string) => boolean;
  /** P2 live steer: the target's live steerable Claude run, or null. */
  findSteerTarget?: (sessionId: string) => PeerSteerTarget | null;
  resolveClaudeBinary: () => string;
  /** Measured session total from the cost ledger, null when unavailable. */
  ledgerCostUsd: (sessionId: string, userId: number) => Promise<number | null>;
  /** Read access: which sessions a sender is told about (T-2278). Never decides a send. */
  canReadSession: (sessionId: string, userId: number) => boolean;
  /** The member was added to the session's project (T-2276): only he may send there, on any path. */
  isProjectMember: (sessionId: string, userId: number) => boolean;
  /** Is a turn running in this session (any harness); null when unknown. Shown by ListAgents. */
  sessionRunning: (sessionId: string, provider: string) => boolean | null;
  notifySession: (sessionId: string, serialized: string) => void;
  activeMemberCount: () => number;
  env?: NodeJS.ProcessEnv;
};

/** Why delivery cannot run now, on this node (kill switch) or to `provider` (an ignoring dispatch path), or null. */
function deliveryUnavailableReason(env: NodeJS.ProcessEnv, adapters: RelayAdapters, provider?: string): string | null {
  if (!isPeerDeliveryEnabled(env)) return 'relay delivery is disabled on this node';
  const adapter = provider ? adapters[provider] : undefined;
  return adapter?.isUnsupportedPath() ? `relay delivery is unavailable while hosted supervision is on for ${adapter.label}` : null;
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
  codex?: RelayAdapterSeams['codex'];
  /** The process's adapter table; built from the seams above when absent. */
  adapters?: RelayAdapters;
  ledgerCostUsd: PeerRelayRuntimeInput<TurnWriter>['ledgerCostUsd'];
  runTurn: PeerDispatcherDependencies['runTurn'];
};

/** L5: parked rows nobody released for 72 h fail `parked_expired`; each is published and its sender told. */
function expireParkedRows(adapters: RelayAdapters, nowMs: number): void {
  for (const id of peerMessagesDb.expireParked(nowMs - PEER_PARKED_TTL_MS, nowMs)) {
    const row = peerMessagesDb.get(id);
    if (!row) continue;
    publishPeerMessage(row);
    sendFailureNotice(adapters, row);
  }
}

/** The dispatcher over the real repository, ledger and proof scan; external seams injected. */
export function buildPeerDispatcherDependencies(seams: PeerDispatcherSeams): PeerDispatcherDependencies {
  const adapters = seams.adapters ?? createRelayAdapters({ codex: seams.codex, claude: { isLive: seams.isSessionRunLive,
    steer: seams.findSteerTarget, reachable: seams.harnessReachable, abort: () => undefined, isUnsupportedPath: () => false } });
  const harness = adapterDependencies(adapters, seams.env);
  return {
    ...harness,
    autoReply: (row, end, joined) => sendAutoReply(adapters, row, end, joined),
    tellRead: (row) => sendReadNotice(adapters, row),
    tellFailed: (row) => sendFailureNotice(adapters, row),
    tellUnconfirmed: (row) => sendUnconfirmedNotice(adapters, row),
    holdUnconfirmed: (id, from, untilMs) => peerMessagesDb.holdUnconfirmed(id, from, untilMs),
    now: Date.now,
    enabled: () => isPeerDeliveryEnabled(seams.env),
    listDeliverable: (nowMs, limit) => peerMessagesDb.listDeliverable(nowMs, limit),
    listSteerable: (nowMs, limit, free) => peerMessagesDb.listSteerable(nowMs, limit, (id, sessionId, provider, wakeId) => {
      if (!free(id, sessionId, wakeId) || !Object.hasOwn(adapters, provider)) return false;
      const adapter = adapters[provider]!;
      const target = adapter.isLive(sessionId) && adapter.steer?.(sessionId);
      return !!target && (wakeId === null || provenJoinedWake(harness, target, sessionId, peerMessagesDb.get(wakeId)));
    }),
    listDelivering: () => peerMessagesDb.listDelivering(),
    claim: (id, nowMs, offset, path, deadline, wakeId) => peerMessagesDb.claim(id, nowMs, offset, path, deadline, wakeId),
    transition: (id, from, to, change) => peerMessagesDb.transition(id, from, to, change),
    defer: (id, nextAttemptAt, nowMs, cause) => peerMessagesDb.defer(id, nextAttemptAt, nowMs, cause),
    sendersInProject,
    oldestDuePaidBy: (toSessionId, runUserId, nowMs) => peerMessagesDb.oldestDuePaidBy(toSessionId, runUserId, nowMs),
    isSessionClosed: (sessionId) => closedSessionsDb.isClosed(sessionId),
    getRow: (id) => peerMessagesDb.get(id),
    steerEnabled: () => isPeerSteerEnabled(seams.env),
    stopHold: peerStopHold,
    turnMaxMs: () => peerTurnMaxMs(seams.env),
    sessionMode: readSessionMode,
    senderName,
    ledgerHas: (sessionId, id) => ledgerHasDelivery(readLedger(seams.env, sessionId), 'peer', id),
    ledgerCommit: (sessionId, row: PeerMessageRow) => writeDeliveryLedgerEntries(seams.env, sessionId,
      [{ kind: 'peer', deliveryId: row.id, ref: row.ref_token, outcome: 'DELIVERED' }]),
    costBaseline: (sessionId) => peerMessagesDb.getCostTotal(sessionId),
    ledgerCostUsd: seams.ledgerCostUsd,
    runTurn: seams.runTurn,
    publish: publishPeerMessage,
    log,
    memberName: (userId) => peerMessagesDb.memberName(userId) ?? 'member',
    sessionOwner: (sessionId) => peerMessagesDb.relayOwner(sessionId)?.userId ?? null,
    sweep: (nowMs) => expireParkedRows(adapters, nowMs),
    retireHolds: () => peerHoldsDb.retireHeld(Date.now()),
    requeueQuotaDeferred: (nowMs) => peerMessagesDb.requeueQuotaDeferred(nowMs),
  };
}

/** Builds the dispatcher and configures the intake; nothing runs until `start()`. */
export function createPeerRelayRuntime<W extends TurnWriter>(input: PeerRelayRuntimeInput<W>): PeerDispatcher {
  const harnessReachable = createHarnessReachabilityProbe(input.resolveClaudeBinary);
  const adapters = createRelayAdapters({ codex: input.codex, opencode: input.opencode, antigravity: input.antigravity, claude: { isLive: input.isSessionRunLive,
    steer: input.findSteerTarget, reachable: harnessReachable, abort: input.abortSession, isUnsupportedPath: input.isUnsupportedPath } });
  const runTurn = createPeerTurnRunner<W>({ ...input, adapters, getSession: (id) => sessionsDb.getSessionById(id) });
  const env = input.env ?? process.env;
  const dispatcher = createPeerDispatcher(buildPeerDispatcherDependencies({
    env,
    adapters,
    isSessionRunLive: input.isSessionRunLive,
    harnessReachable,
    ledgerCostUsd: input.ledgerCostUsd,
    runTurn,
  }));
  configurePeerRelay({
    canReadSession: input.canReadSession,
    isProjectMember: input.isProjectMember,
    targetOwner: targetOwnerResolver(adapters),
    sessionRunning: input.sessionRunning,
    notifySession: input.notifySession,
    activeMemberCount: input.activeMemberCount,
    deliveryUnavailable: (provider) => deliveryUnavailableReason(env, adapters, provider),
    kickDispatcher: () => dispatcher.kick(),
  });
  armCrossHarnessRelay(env);
  return dispatcher;
}
