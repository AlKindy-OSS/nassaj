/**
 * ADR-219 S1 — runs one peer delivery as a resume turn through the NORMAL
 * provider dispatch (permission gateway, workspace binding, run fence), under
 * the sanctioned internal-service principal pattern of scheduled messages
 * (B-1390): the RUN USER's persisted principal with
 * `authenticationKind: 'internal_service'` and a purpose-bound credential id
 * `peer-message:<id>`. No permission layer is bypassed. The run user (peer-payer.ts,
 * computed once by the dispatcher) is the member whose account the sending run was on
 * (T-2276): the turn runs on his own identity, Claude tree and quota, as if he typed
 * there. Where only its creator can continue a conversation, it is that creator.
 *
 * The message type, the hard stop and the unsupported path are the target harness's own
 * (relay-adapters.ts); a session of any other harness is refused.
 *
 * The delivery descriptor rides under a Symbol key the harness's runner reads; a
 * path that does not consume it (a hosted supervision cell) is refused before
 * dispatch, because there the wrapper would arrive as ordinary text.
 */

import type { LLMProvider } from '@/shared/types.js';
import { createNormalizedMessage } from '@/shared/utils.js';
import type { PeerMessageRow } from '@/modules/database/index.js';
import { availabilityRefusal } from '@/modules/harness-availability/index.js';

import { HARNESS_DISABLED_CODE, HARNESS_NOT_READY_ON_WINDOWS_CODE } from '../../../shared/harness-availability.contract.js';

import type { PeerTurnOutcome } from './peer-dispatcher.js';
import { PEER_DELIVERY_TURN, type PeerDeliveryTurn } from './peer-run.js';
import { peerTurnLimits } from './peer-turn-budget.js';
import { armTurnCap } from './peer-turn-cap.js';
import { stopTurn } from './peer-turn-stop.js';
import type { RelayAdapter } from './relay-adapters.js';

type ActiveUser = { id: number; role: string; authorization_generation: number; status?: string; is_active?: unknown };
type TurnWriter = { send(payload: unknown): void };
type WriterLease = { release(): void };
type TerminalFrame = { kind?: unknown; code?: unknown; notStarted?: unknown };

export type PeerTurnRunnerDependencies<W extends TurnWriter> = {
  getUser: (userId: number) => ActiveUser | undefined;
  getSession: (sessionId: string) => { project_path?: string | null; provider?: string | null } | null | undefined;
  /** A real writer (mirror fan-out) with an inert primary sink. */
  createWriter: (userId: number, sessionId: string) => W;
  dispatchProviderCommand: (messageType: string, data: Record<string, unknown>, writer: W,
    userId: number, principal: unknown) => Promise<void>;
  acquireWriterLease: (kind: string) => Promise<WriterLease>;
  runOutsideWriterContext: <T>(fn: () => Promise<T>) => Promise<T>;
  /** Per harness: its message type, its unsupported path, and the hard stop of the wall-clock cap (qa م-6). */
  adapters: Readonly<Record<string, Pick<RelayAdapter, 'commandType' | 'isUnsupportedPath' | 'abort'>>>;
  /** Wall-clock cap of one delivery turn in ms (NASSAJ_PEER_RELAY_TURN_MAX_MS, default 60 min); a person who joins lifts it (B-2322). */
  maxTurnMs?: number;
  env?: NodeJS.ProcessEnv;
};

/**
 * Not-started codes that retrying cannot fix: a run user's launch refused for their
 * own credential, workspace or shared-writer resume ends permanently, never retried
 * and never rerouted to another member's tree.
 */
const PERMANENT_CODES = new Set([
  'peer_delivery_unavailable', 'CREDENTIAL_NOT_LINKED', 'session_workspace_forbidden',
  'shared_writing_unsupported', 'shared_write_transcript_conflict', 'shared_write_transcript_unavailable',
  'shared_writing_forbidden', 'codex_permission_mode_unsupported',
  // ADR-258 C3: the target's harness is off, by the owner or on Windows.
  HARNESS_DISABLED_CODE, HARNESS_NOT_READY_ON_WINDOWS_CODE,
]);

/** The wall-clock cap for the next delivery, with a 60-minute default. */
export function peerTurnMaxMs(env: NodeJS.ProcessEnv = process.env): number {
  return peerTurnLimits(env).effectiveTurnMaxMs ?? Number.POSITIVE_INFINITY;
}

const notStarted = (code: string, permanent = false): PeerTurnOutcome => ({ started: false, code, permanent });

function isTerminal(payload: unknown): payload is TerminalFrame {
  const kind = (payload as TerminalFrame | null)?.kind;
  return kind === 'complete' || kind === 'error';
}

/** The principal of the run user for this delivery, or null when not active. */
function principalFor(user: ActiveUser | undefined, row: PeerMessageRow): Record<string, unknown> | null {
  if (!user || (user.status !== undefined && user.status !== 'active')) return null;
  return {
    ...user,
    authenticationKind: 'internal_service',
    authenticationCredentialId: `peer-message:${row.id}`,
    authorizationGeneration: user.authorization_generation,
  };
}

/** The dispatch payload of a delivery: a resume turn of the target, in the gate's mode. */
function deliveryData(row: PeerMessageRow, turn: PeerDeliveryTurn, projectPath: string, permissionMode: string) {
  return {
    command: turn.wrapped,
    sessionId: row.to_session_id,
    options: {
      sessionId: row.to_session_id,
      cwd: projectPath,
      projectPath,
      permissionMode,
      // Unique per claim (a refunded busy attempt must not replay the earlier verdict).
      clientMsgId: `peer:${row.id}:${row.updated_at}`,
      [PEER_DELIVERY_TURN]: turn,
    },
  };
}

/** Runs `work` under a `provider-turn` lease; true when the update gate refused the lease. */
async function underLease<W extends TurnWriter>(deps: PeerTurnRunnerDependencies<W>, work: () => Promise<void>): Promise<boolean> {
  return deps.runOutsideWriterContext(async () => {
    let lease: WriterLease;
    try {
      lease = await deps.acquireWriterLease('provider-turn');
    } catch {
      return true;
    }
    try {
      await work();
    } finally {
      lease.release();
    }
    return false;
  });
}

/**
 * Creates the `runTurn` the dispatcher calls (`permissionMode` is the gate's single read,
 * qa ح-2; `runUserId` is the dispatcher's single choice of account).
 */
export function createPeerTurnRunner<W extends TurnWriter>(deps: PeerTurnRunnerDependencies<W>) {
  return async (row: PeerMessageRow, turn: PeerDeliveryTurn, permissionMode: string,
    runUserId: number | null): Promise<PeerTurnOutcome> => {
    if (runUserId === null || !Number.isSafeInteger(runUserId) || runUserId <= 0) {
      return notStarted('target_owner_unresolved', true);
    }
    const session = deps.getSession(row.to_session_id);
    const adapter = session?.provider && Object.hasOwn(deps.adapters, session.provider) ? deps.adapters[session.provider] : undefined;
    if (!session?.project_path || !session.provider || !adapter) return notStarted('session_unavailable', true);
    if (adapter.isUnsupportedPath()) return notStarted('unsupported_dispatch_path', true);
    // ADR-258 C3: checked before the lease, so a closed update gate can never mask it.
    const availability = availabilityRefusal(session.provider);
    if (availability) return notStarted(availability.code, !availability.retryable);
    const principal = principalFor(deps.getUser(runUserId), row);
    if (!principal) return notStarted(runUserId === row.to_user_id ? 'target_owner_inactive' : 'sender_inactive', true);
    const writer = deps.createWriter(runUserId, row.to_session_id);
    let terminal: TerminalFrame | null = null;
    const forward = writer.send.bind(writer);
    writer.send = (payload: unknown) => {
      if (isTerminal(payload)) terminal = payload;
      // The target is busy: the row waits. Its viewers are watching another turn, not an error.
      if (!turn.consumed && isTerminal(payload) && payload.code === 'session_busy') return;
      stampDelivery(payload, row.id);
      forward(payload);
    };
    let capped = false;
    const maxTurnMs = deps.maxTurnMs ?? peerTurnMaxMs(deps.env);
    const data = deliveryData(row, turn, session.project_path, permissionMode);
    let cancelStop = () => {};
    const cancelCap = armTurnCap(maxTurnMs, turn.personGates, () => {
      capped = true;
      if (turn.consumed) {
        try {
          writer.send(createNormalizedMessage({ kind: 'notice', noticeCode: 'peer_time_limit', noticeReason: 'wall_clock_cap',
            sessionId: row.to_session_id, provider: session.provider as LLMProvider,
            content: 'This reply was started by another session and reached its time limit.' }));
        } catch { /* A disconnected viewer must never prevent the stop. */ }
      }
      cancelStop = stopTurn({ id: row.id, sessionId: row.to_session_id,
        stop: () => adapter.abort(row.to_session_id, data.options.clientMsgId) });
    }, turn.onCapLifted);
    const refused = await underLease(deps, () => deps.dispatchProviderCommand(adapter.commandType, data, writer,
      runUserId, principal)).finally(() => { cancelCap(); cancelStop(); });
    if (refused) return notStarted('update_maintenance_active');
    const code = capped ? 'wall_clock_cap' : readCode(terminal);
    if (!turn.consumed) return notStarted(code ?? 'not_started', code !== null && PERMANENT_CODES.has(code));
    return { started: true, code, permanent: false };
  };
}

/**
 * ADR-219 S1 (coordinator 3c): the server marker of a peer-woken turn. Set in
 * place (the replay ring holds the same object) on every normalized frame of
 * the delivery, from the delivery row — never from a client-craftable id.
 */
function stampDelivery(payload: unknown, peerMessageId: string): void {
  if (!payload || typeof payload !== 'object' || Object.isFrozen(payload)) return;
  const frame = payload as { kind?: unknown; peerDeliveryId?: unknown; peerProofRef?: unknown };
  delete frame.peerProofRef; // the proof anchor never leaves the server
  if (typeof frame.kind === 'string') frame.peerDeliveryId = peerMessageId;
}

function readCode(frame: TerminalFrame | null): string | null {
  return typeof frame?.code === 'string' ? frame.code : null;
}
