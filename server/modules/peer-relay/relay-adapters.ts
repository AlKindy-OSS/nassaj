/**
 * ADR-280 §3 — one adapter per harness that can receive a relayed message, in one table. The
 * dispatcher, the turn runner and the automatic reply ask it everything that differs between
 * harnesses; which harness receives at all is the `relay` cell of the capability matrix.
 *
 * `steer` is null while a harness can only be woken when idle. The
 * sending side of a harness (its relay tools) is attached by its own runner.
 */

import { sessionsDb, type PeerMessageRow } from '@/modules/database/index.js';
// eslint-disable-next-line boundaries/dependencies -- ADR-219: the relay's own table as a leaf (see peer-relay.service.ts).
import { peerMessagesDb } from '@/modules/database/repositories/peer-messages.db.js';
import { findJsonlProof, transcriptByteSize, type ProofState } from '@/modules/workflow-supervisor/index.js';

import { createAntigravityAdapter, type AntigravityAdapterSeams } from './adapters/antigravity.adapter.js';
import { createClaudeAdapter, type ClaudeAdapterSeams } from './adapters/claude.adapter.js';
import { createCodexAdapter, type CodexAdapterSeams } from './adapters/codex.adapter.js';
import { createOpenCodeAdapter, type OpenCodeAdapterSeams } from './adapters/opencode.adapter.js';
import type { PeerDispatcherDependencies } from './peer-dispatcher.js';
import {
  PEER_AUTO_REPLY_AGENT, isDeliveryNotice, nextHop, peerReceiveBlocker, type PeerModeCategory, type TargetOwnerBlocker,
} from './peer-policy.js';
import { replyBlocker } from './peer-relay.service.js';
import type { PeerSteerTarget } from './peer-steer.js';
import type { PeerFrame } from './peer-wire.js';

/**
 * What a turn left in the session's record: its last text, and whether it ended by itself.
 * `personJoined`: a member wrote into that turn, so its text may be the answer to him (B-2319).
 */
export type RelayFinalAnswer = { text: string | null; finished: boolean; personJoined?: boolean };

/**
 * Whether a member's own turns can open a conversation, and the record they continue: a transcript,
 * or the database that holds it. `ownAccount` is false while they run on another member's (a grant).
 */
export type RelayAccountRecord =
  { state: 'held'; recordPath: string; ownAccount: boolean } | { state: 'absent' } | { state: 'unreadable' };

/** A harness whose conversations are rows of a member's database instead of a transcript file. */
export type RelayStore = {
  /** Where the record ends now: the scan offset of a row claimed at this moment; null when unreadable. */
  position: (dbPath: string, sessionId: string) => number | null;
  /** Whether the message with this ref is in the conversation at or after `fromOffset`. May throw when unreadable. */
  findProof: (dbPath: string, sessionId: string, fromOffset: number, ref: string) => ProofState;
};

export type RelayAdapter = {
  /** The harness as a reader knows it (frames). */
  label: string;
  /** The tool a session of this harness answers with. */
  replyTool: string;
  /** Message type of the provider dispatch. */
  commandType: string;
  isLive: (sessionId: string) => boolean;
  /** Hard stop of the session's running turn; with `turnKey` (its clientMsgId), of that turn only where the harness can tell. */
  abort: (sessionId: string, turnKey?: string) => Promise<unknown> | unknown;
  steer: ((sessionId: string) => PeerSteerTarget | null) | null;
  /** How a live delivery is proven, including when the original run is gone at boot. */
  steerProof?: PeerSteerTarget['deliveryProof'];
  /** True when the harness can be launched at all (any version). */
  reachable: () => Promise<boolean>;
  /** True when a chat turn would take a dispatch path that ignores the delivery descriptor. */
  isUnsupportedPath: () => boolean;
  /** `line` of the session's record is the delivery of the row with this ref. */
  isProof: (line: unknown, ref: string) => boolean;
  /** A harness whose every member has a home of their own: where the conversation is for that member. Null: `sessions.jsonl_path`. */
  account: ((sessionId: string, userId: number) => RelayAccountRecord) | null;
  /** Null for a harness that writes a transcript file. */
  store: RelayStore | null;
  /** A harness that may move to another record file: `offset` as it counts in this one, null when it does not (then all of it is read). */
  scanStart?: (recordPath: string, offset: number | null) => number | null;
  /** The mode read from the session's record when no spawn recorded one, or null. */
  modeFromRecord: (jsonlPath: string) => string | null;
  /** The label of the mode the session really runs in, for a message sent on its behalf. */
  modeCategory: (jsonlPath: string | null, recordedMode: string | null) => PeerModeCategory;
  /** The answer of the turn that took `ref`; null for a harness whose sessions always answer with their own tools. */
  finalAnswer: ((recordPath: string, fromOffset: number | null, ref: string, sessionId: string) => RelayFinalAnswer) | null;
};

export type RelayAdapters = Readonly<Record<string, RelayAdapter>> & { readonly claude: RelayAdapter };

export type RelayAdapterSeams = { claude: ClaudeAdapterSeams; codex?: CodexAdapterSeams; opencode?: OpenCodeAdapterSeams;
  antigravity?: AntigravityAdapterSeams };

/** The adapter table of this process; a harness without seams (tests of Claude alone) has no row. */
export function createRelayAdapters(seams: RelayAdapterSeams): RelayAdapters {
  return { claude: createClaudeAdapter(seams.claude), ...(seams.codex ? { codex: createCodexAdapter(seams.codex) } : {}),
    ...(seams.opencode ? { opencode: createOpenCodeAdapter(seams.opencode) } : {}),
    ...(seams.antigravity ? { antigravity: createAntigravityAdapter(seams.antigravity) } : {}) };
}

const providerOf = (sessionId: string): string | null => sessionsDb.getSessionById(sessionId)?.provider ?? null;

/** The adapter of a session; a session that is gone reads as Claude, and the gate then fails its rows. */
export function adapterOfSession(adapters: RelayAdapters, sessionId: string): RelayAdapter {
  const provider = providerOf(sessionId);
  return (provider !== null && Object.hasOwn(adapters, provider) ? adapters[provider] : undefined) ?? adapters.claude;
}

/** Where the session's record is read for the relay (a transcript, or the database holding it), or null. */
export function recordPathOf(adapters: RelayAdapters, sessionId: string): string | null {
  const { account } = adapterOfSession(adapters, sessionId);
  if (!account) return sessionsDb.getSessionById(sessionId)?.jsonl_path ?? null;
  const owner = peerMessagesDb.relayOwner(sessionId);
  const held = owner && account(sessionId, owner.userId);
  return held?.state === 'held' ? held.recordPath : null;
}

/** The member a delivery runs for, and what stands against it. `unreadable`: their store cannot be read now. */
export type TargetOwner = { userId: number | null; blocker: TargetOwnerBlocker | null; unreadable: boolean };
export type TargetOwnerResolver = (sessionId: string, provider: string, writers: readonly number[]) => TargetOwner;

/**
 * ADR-280 §5 — whose delivery it is. A proven starter: that member. An owner nassaj only
 * inferred: only when every member behind the sending run (`writers`) IS that member and their
 * turns use their own account. A harness with a home per member must hold the conversation
 * there; one that cannot tell accepts no inferred owner.
 */
export function targetOwnerResolver(adapters: RelayAdapters): TargetOwnerResolver {
  return (sessionId, provider, writers) => {
    const owner = peerMessagesDb.relayOwner(sessionId);
    const accountOf = Object.hasOwn(adapters, provider) ? adapters[provider]!.account : null;
    if (!owner || (owner.inferred && !accountOf)) return { userId: null, blocker: 'owner_unknown', unreadable: false };
    const account = accountOf?.(sessionId, owner.userId) ?? null;
    const verdict = (blocker: TargetOwnerBlocker | null) => ({ userId: owner.userId, blocker, unreadable: account?.state === 'unreadable' });
    if (account?.state === 'absent') return verdict('not_in_owner_store');
    const onlyOwner = writers.length > 0 && writers.every((userId) => userId === owner.userId);
    const ownAccount = account?.state !== 'held' || account.ownAccount;
    return verdict(owner.inferred && !(onlyOwner && ownAccount) ? 'owner_inferred' : null);
  };
}

/**
 * The owner question again at delivery, for a harness with a home per member: `wait` while
 * it cannot be read, a cause that refuses the row (its owner changed meanwhile included), or null.
 */
function ownerHold(adapters: RelayAdapters, row: PeerMessageRow): 'wait' | TargetOwnerBlocker | null {
  const provider = providerOf(row.to_session_id);
  if (provider === null || !adapterOfSession(adapters, row.to_session_id).account) return null;
  const owner = targetOwnerResolver(adapters)(row.to_session_id, provider, [row.from_user_id]);
  if (owner.unreadable) return 'wait';
  return owner.blocker ?? (owner.userId === row.to_user_id ? null : 'owner_unknown');
}

/** `row` is owed an answer: its sender opened the exchange, and it is neither an automatic reply nor the chain's last hop. */
export function mayBeAnsweredAutomatically(row: PeerMessageRow): boolean {
  return row.from_agent_id !== PEER_AUTO_REPLY_AGENT && nextHop(row.hop) !== null && peerMessagesDb.senderOpenedExchange(row);
}

/** The frame of a notice, the cross-harness frame of a row, or null when both sides are Claude: then its own wording stays. */
function crossHarnessFrame(adapters: RelayAdapters, row: PeerMessageRow, memberName: string | null, midTurn: boolean): PeerFrame | null {
  const from = adapterOfSession(adapters, row.from_session_id);
  if (isDeliveryNotice(row)) return { kind: 'delivery_notice', harness: from.label };
  const to = adapterOfSession(adapters, row.to_session_id);
  if (from === adapters.claude && to === adapters.claude) return null;
  const reply = replyBlocker(row)
    ?? { tool: to.replyTool, to: `nassaj:${row.from_session_id}`, automatic: !midTurn && to.finalAnswer !== null && mayBeAnsweredAutomatically(row) };
  return { kind: 'cross_harness', harness: from.label, memberName, midTurn,
    automatic: row.from_agent_id === PEER_AUTO_REPLY_AGENT, reply };
}

/** Where the delivery is looked for in the record as it is now, from the offset of its claim. */
export const scanStartOf = (adapter: RelayAdapter, recordPath: string, offset: number | null): number | null => (
  adapter.scanStart ? adapter.scanStart(recordPath, offset) : offset);

type AdapterDependencies = Pick<PeerDispatcherDependencies, 'isSessionRunLive' | 'findSteerTarget' | 'harnessReachable'
  | 'transcriptPath' | 'transcriptSize' | 'findProof' | 'ownerHold' | 'modeFromRecord' | 'receiveBlocked' | 'crossHarnessFrame'>;

/** The dispatcher's per-harness questions, each answered by the row's own adapter. */
export function adapterDependencies(adapters: RelayAdapters, env: NodeJS.ProcessEnv): AdapterDependencies {
  const of = (sessionId: string) => adapterOfSession(adapters, sessionId);
  return {
    isSessionRunLive: (sessionId) => of(sessionId).isLive(sessionId),
    findSteerTarget: (sessionId) => of(sessionId).steer?.(sessionId) ?? null,
    harnessReachable: (sessionId) => of(sessionId).reachable(),
    transcriptPath: (sessionId) => recordPathOf(adapters, sessionId),
    transcriptSize: (recordPath, sessionId) => {
      const adapter = of(sessionId);
      return adapter.store ? adapter.store.position(recordPath, sessionId) : scanStartOf(adapter, recordPath, transcriptByteSize(recordPath));
    },
    findProof: (row, recordPath) => {
      const adapter = of(row.to_session_id);
      const { store, isProof } = adapter;
      const proof = store ? store.findProof(recordPath, row.to_session_id, row.proof_scan_offset ?? 0, row.ref_token)
        : findJsonlProof(recordPath, scanStartOf(adapter, recordPath, row.proof_scan_offset), row.ref_token, (line) => isProof(line, row.ref_token));
      // A witnessed transport may have accepted a push before the record flushed. Never resend it.
      return proof === 'absent' && row.delivery_path === 'steer' && adapter.steerProof === 'witnessed' ? 'unknown' : proof;
    },
    ownerHold: (row) => ownerHold(adapters, row),
    modeFromRecord: (sessionId, jsonlPath) => of(sessionId).modeFromRecord(jsonlPath),
    receiveBlocked: (sessionId) => {
      const provider = providerOf(sessionId);
      return provider !== null && peerReceiveBlocker(provider, env) !== null;
    },
    crossHarnessFrame: (row, memberName, midTurn) => crossHarnessFrame(adapters, row, memberName, midTurn),
  };
}
