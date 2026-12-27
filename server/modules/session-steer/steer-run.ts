/**
 * Run-owned steer queue (T-1903 / ADR-190). Lives on the run object, OUTSIDE
 * the prompt generator: the generator only `take()`s from it, the websocket
 * layer only `enqueue()`s into it, and the input-close logic asks
 * `hasPendingWork()` before it may close stdin.
 *
 * Life of an item: queued → (yielded) in flight → settled by the next `result`
 * → delivery confirmed from the transcript (delivered | unconfirmed).
 * Closing the input (run end, grace expiry) or aborting rejects what is still
 * queued; after close every enqueue answers turn_not_active.
 *
 * Push transports (B-2038, Codex App Server `turn/steer`) pass `dispatch`: each
 * accepted item is written ONCE by the transport and stays in flight until a
 * witness (`witness(uuid)`) or the close-time confirmation settles it. There is
 * no retry path: a lost reply is `unknown`, and a resend could deliver twice.
 */

import type { PeerRunState } from '@/modules/peer-relay/index.js';

import type {
  SteerDeliveryStatus, SteerEvent, SteerFileRef, SteerImageRef, SteerRejectCode,
} from '../../../shared/session-steer.contract.js';

// No run-level bound: the owner left steering to the harness (2026-12-10, T-2167),
// lifting the former 10-per-turn cap and the 3-item queue bound. The CLI takes
// queued items at its own pace; the only volume guard is the per-sender flood
// limit in steer-service.ts.

export type SteerItem = {
  clientMsgId: string;
  senderUserId: number;
  senderName: string;
  text: string;
  wrapped: string;
  uuid: string;
  /** Store refs of the steer's images (B-1697); absent when it carried none. */
  images?: SteerImageRef[];
  /** Inbox names and sizes of the steer's non-image files; absent when it carried none. */
  files?: SteerFileRef[];
  /**
   * ADR-219 P2 live steer: a relayed peer row, not a member's steer. It is sent as an
   * isSynthetic message, never broadcast or persisted as a steer, never attributed to a
   * member on echo; its settlement goes to the relay only.
   */
  peer?: { onSettled: (status: SteerDeliveryStatus) => void };
};

/** What a push transport answers for one write: accepted, refused, or not known (lost reply). */
export type SteerDispatchOutcome = 'sent' | 'rejected' | 'unknown';

export type SteerRunDeps = {
  sessionId: () => string | null;
  turnId: string;
  starterUserId: number | null;
  /** Live run state, never a value copied from a client or a snapshot of the initial hop. */
  peerRun?: Pick<PeerRunState, 'autoSteerBoundary'> | null;
  permissionMode: () => string | null;
  /** The run can take an injection at all (controller armed, streaming input). Gates every sender. */
  injectionArmed: () => boolean;
  /** Called after every accepted enqueue (the runner re-arms its input-close timer). */
  onQueued?: (item: SteerItem) => void;
  /** Broadcast to the starter and every mirror of the session. */
  broadcast: (event: SteerEvent) => void;
  persistStatus: (item: SteerItem, status: SteerDeliveryStatus) => void;
  /** Resolves true once the uuid is found in the transcript. */
  confirmDelivery: (item: SteerItem) => Promise<boolean>;
  /** Push transport: writes the item at most once. Absent → the pull path (`take()`). */
  dispatch?: (item: SteerItem) => Promise<SteerDispatchOutcome>;
};

type Usage = { input_tokens: number; output_tokens: number; cache_read_input_tokens: number; cache_creation_input_tokens: number };

export type RunUsageAggregate = { results: number; totalCostUsd: number | null; usage: Usage };

export type EnqueueResult = { ok: true } | { ok: false; code: SteerRejectCode };

/** Creates the steer controller for one Claude run. */
export function createSteerRun(deps: SteerRunDeps) {
  const queue: SteerItem[] = [];
  const inFlight: SteerItem[] = [];
  const byUuid = new Map<string, SteerItem>();
  // Every uuid this run yielded, peer items included (they are never in byUuid).
  const ownUuids = new Set<string>();
  let waiter: ((item: SteerItem | null) => void) | null = null;
  let closedReason: SteerRejectCode | null = null;
  let accepted = 0;
  let deferredAutoSteer = false;
  // ADR-254: steers accepted from anyone but the starter (session control is then denied).
  let foreignAccepted = 0;
  // ADR-219 qa H2/C1: every such sender, latest last (a relay send needs all their write rights).
  const foreignSenders: number[] = [];
  const aggregate: RunUsageAggregate = { results: 0, totalCostUsd: null,
    usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } };

  const event = (type: SteerEvent['type'], item: SteerItem, deliveryStatus: SteerDeliveryStatus,
    extra: Partial<SteerEvent> = {}): SteerEvent => ({
    type, sessionId: deps.sessionId() ?? '', turnId: deps.turnId, clientMsgId: item.clientMsgId,
    sender: { userId: item.senderUserId, displayName: item.senderName },
    starterUserId: deps.starterUserId, deliveryStatus, ...extra,
  });

  const settle = (item: SteerItem, status: SteerDeliveryStatus, type: SteerEvent['type'], reason?: SteerRejectCode) => {
    if (item.peer) { item.peer.onSettled(status); return; }
    try { deps.persistStatus(item, status); } catch { /* the event still reaches the members */ }
    deps.broadcast(event(type, item, status, reason ? { reason } : {}));
  };

  const confirm = (item: SteerItem) => {
    deps.confirmDelivery(item).then(found => found, () => false).then((found) => {
      settle(item, found ? 'delivered' : 'unconfirmed', 'steer-delivered');
    });
  };

  /** Removes an in-flight item; false when it was already settled. */
  const takeInFlight = (item: SteerItem): boolean => {
    const at = inFlight.indexOf(item);
    if (at < 0) return false;
    inFlight.splice(at, 1);
    return true;
  };

  /** Push path: one write; only a refusal settles here (accepted or unknown wait for a witness). */
  const push = (item: SteerItem, dispatch: NonNullable<SteerRunDeps['dispatch']>) => {
    inFlight.push(item);
    let written: Promise<SteerDispatchOutcome>;
    try { written = dispatch(item); } catch { written = Promise.resolve('unknown'); }
    written.then(outcome => outcome, () => 'unknown' as const).then((outcome) => {
      // A definite refusal (turn ended, expectedTurnId mismatch) delivered nothing for certain: rejected, as on Claude.
      if (outcome === 'rejected' && takeInFlight(item)) settle(item, 'rejected', 'steer-rejected', 'turn_not_active');
    });
  };

  /** B-1372: the runner's hook must never break an admission that already happened. */
  const notifyQueued = (item: SteerItem) => {
    try { deps.onQueued?.(item); } catch { /* the item is queued; only the hook failed */ }
  };

  return {
    turnId: deps.turnId,
    starterUserId: deps.starterUserId,
    autoSteerBoundary: () => deps.peerRun?.autoSteerBoundary ?? null,
    /** Nothing is queued here. The client holds the send until a proven successful end. */
    markAutoSteerDeferred: () => { deferredAutoSteer = true; },
    hasDeferredAutoSteer: () => deferredAutoSteer,
    everInjected: () => accepted > 0,
    everForeignInjected: () => foreignAccepted > 0,
    /** Every accepted sender other than the starter (peer rows included), each once, the latest last. */
    foreignSenderUserIds: (): number[] => [...foreignSenders],
    isClosed: () => closedReason !== null,
    hasPendingWork: () => queue.length > 0 || inFlight.length > 0,
    injectionArmed: () => deps.injectionArmed(),
    permissionMode: () => deps.permissionMode(),
    /** The accepted item that carries this native uuid (live echo attribution). */
    findByUuid: (uuid: unknown): SteerItem | null => (typeof uuid === 'string' ? byUuid.get(uuid) ?? null : null),
    /** True for the uuid of any item this run accepted, a relayed peer item included. */
    ownsUuid: (uuid: unknown): boolean => typeof uuid === 'string' && ownUuids.has(uuid),
    usage: (): RunUsageAggregate => ({ ...aggregate, usage: { ...aggregate.usage } }),

    /** Turn liveness, without side effects. */
    precheck(): SteerRejectCode | null {
      if (closedReason !== null) return closedReason;
      return null;
    },

    /** Queues one authorized item; re-checks turn liveness itself. */
    enqueue(item: SteerItem): EnqueueResult {
      const refused = this.precheck();
      if (refused) return { ok: false, code: refused };
      accepted += 1;
      if (item.senderUserId !== deps.starterUserId) {
        foreignAccepted += 1;
        const seen = foreignSenders.indexOf(item.senderUserId);
        if (seen >= 0) foreignSenders.splice(seen, 1);
        foreignSenders.push(item.senderUserId);
      }
      ownUuids.add(item.uuid);
      if (!item.peer) {
        byUuid.set(item.uuid, item);
        deps.broadcast(event('steer-queued', item, 'queued',
          { text: item.text, queuedAt: new Date().toISOString(), ...(item.images?.length ? { images: item.images } : {}),
            ...(item.files?.length ? { files: item.files } : {}) }));
      }
      if (deps.dispatch) {
        push(item, deps.dispatch);
      } else if (waiter) {
        const wake = waiter; waiter = null;
        inFlight.push(item);
        wake(item);
      } else {
        queue.push(item);
      }
      notifyQueued(item);
      return { ok: true };
    },

    /**
     * Push path: the transport saw this uuid reach the model (Codex: the
     * `userMessage` item carrying our clientId). True when it settled an item.
     */
    witness(uuid: unknown): boolean {
      if (typeof uuid !== 'string') return false;
      // A peer can have a push receipt but must never appear in the member attribution index.
      const item = byUuid.get(uuid) ?? (deps.dispatch && inFlight.find(entry => entry.peer && entry.uuid === uuid));
      if (!item || !takeInFlight(item)) return false;
      settle(item, 'delivered', 'steer-delivered');
      return true;
    },

    /** Generator side: next queued item, or null once the input is closed. */
    take(): Promise<SteerItem | null> {
      const next = queue.shift();
      if (next) { inFlight.push(next); return Promise.resolve(next); }
      if (closedReason !== null) return Promise.resolve(null);
      return new Promise(resolve => { waiter = resolve; });
    },

    /** A `result` settles everything yielded before it and folds its usage in. */
    onResult(message: Record<string, any>) {
      aggregate.results += 1;
      const usage = message?.usage ?? {};
      for (const key of Object.keys(aggregate.usage) as Array<keyof Usage>) {
        if (Number.isFinite(usage[key])) aggregate.usage[key] += usage[key];
      }
      // total_cost_usd is cumulative across results of one CLI process (measured by
      // the T-1903 smoke on SDK 0.3.152): keep the largest, never sum.
      if (Number.isFinite(message?.total_cost_usd)) {
        aggregate.totalCostUsd = Math.max(aggregate.totalCostUsd ?? 0, message.total_cost_usd);
      }
      for (const item of inFlight.splice(0)) confirm(item);
    },

    /** Input closed or run aborted: nothing more may be delivered. */
    close(reason: 'input_closed' | 'turn_aborted') {
      if (closedReason !== null) return;
      closedReason = reason === 'turn_aborted' ? 'turn_aborted' : 'turn_not_active';
      const code = closedReason;
      for (const item of queue.splice(0)) settle(item, 'rejected', 'steer-rejected', code);
      if (reason === 'turn_aborted') {
        for (const item of inFlight.splice(0)) settle(item, 'unconfirmed', 'steer-rejected', code);
      } else {
        for (const item of inFlight.splice(0)) confirm(item);
      }
      if (waiter) { const wake = waiter; waiter = null; wake(null); }
    },
  };
}

export type SteerRun = ReturnType<typeof createSteerRun>;
