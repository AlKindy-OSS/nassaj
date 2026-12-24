import { WS_OPEN_STATE } from '@/modules/websocket/services/websocket-state.service.js';
import {
  applyOutcomePayload,
  isOutcomeSignalKind,
} from '@/modules/websocket/services/session-outcome.service.js';
// eslint-disable-next-line boundaries/no-unknown -- ADR-210: display masking is a leaf service shared by every viewer egress.
import { isSameUser, prepareDisplayFrames } from '@/services/display-secret-mask.js';
import { TurnCredentialReports, type TurnCredentialReport } from '@/services/isolation/turn-credential-report.js';
import type { RealtimeClientConnection } from '@/shared/types.js';
import { abortIfProjectAccessLost, abortIfWriterRevoked, stampWriterEpoch } from '@/shared/user-revocation-epoch.js';

/**
 * Read-only session mirrors (realtime fan-out).
 *
 * Every chat session streams through exactly ONE primary WebSocketWriter — the
 * socket that spawned the run. Swapping that writer mid-run is vetoed (it
 * desynchronises the SDK and aborts tool use), which historically meant a
 * refreshed tab or a second user viewing the same session received NOTHING
 * until they reloaded after the run finished.
 *
 * Mirrors solve this without touching the writer: any additional socket that
 * opens a session is registered here, and `WebSocketWriter.send` fans every
 * payload out to the session's mirrors as a read-only COPY — including
 * permission prompts, so any live viewer can answer an approval whose
 * originating socket is gone. Mirrors never become the writer and never feed
 * input back into the run.
 */
const sessionMirrors = new Map<string, Set<RealtimeClientConnection>>();

/** Bounds per-session fan-out; oldest mirror is evicted first. */
const MAX_MIRRORS_PER_SESSION = 20;

/**
 * Reverse index: socket → the session ids it currently mirrors (B-SEC-MIRROR-LEAK).
 *
 * The original design relied SOLELY on the lazy prune inside `fanOutToMirrors`
 * ("close → readyState !== OPEN → pruned"), which only runs when that same
 * session broadcasts AGAIN. A tab that closes while its session is quiet — or
 * after the run finished — therefore left a permanent `sessionMirrors` entry
 * holding a strong reference to a dead WebSocket (measured: ~7MB/h of retained
 * sockets under normal page-refresh traffic). This index makes the O(1)
 * explicit unregister below possible; it is a WeakMap so a socket dropped
 * without an unregister is still collectable once the forward index releases it.
 */
const mirroredSessionsBySocket = new WeakMap<RealtimeClientConnection, Set<string>>();

/**
 * Best-effort self-cleanup: the FIRST time a socket is registered as a mirror we
 * attach a one-shot `close` listener that unregisters every mirror it holds.
 * Defence in depth behind the explicit `removeSessionMirrorsForSocket` call in
 * the chat close handler — a future registrar that forgets to unregister still
 * cannot leak. Attached once per socket (guarded by the reverse-index entry's
 * creation) so it never accumulates listeners, and feature-detected so the test
 * doubles / SSE-style connections that carry no EventEmitter surface are skipped.
 */
function autoUnregisterMirrorsOnClose(rawWs: RealtimeClientConnection): void {
  const emitter = rawWs as unknown as { once?: (event: string, cb: () => void) => void };
  if (typeof emitter.once !== 'function') {
    return;
  }
  try {
    emitter.once('close', () => {
      removeSessionMirrorsForSocket(rawWs);
    });
  } catch {
    /* listener registration must never break mirror registration */
  }
}

/**
 * Registers a socket as a read-only mirror of a session's live stream.
 * Idempotent per socket. Dead sockets are still pruned opportunistically on every
 * fan-out; the authoritative cleanup is `removeSessionMirrorsForSocket` (called
 * from the chat socket-close handler and from the one-shot listener above).
 */
export function addSessionMirror(sessionId: string, rawWs: RealtimeClientConnection): void {
  if (!sessionId || !rawWs) {
    return;
  }
  let mirrors = sessionMirrors.get(sessionId);
  if (!mirrors) {
    mirrors = new Set();
    sessionMirrors.set(sessionId, mirrors);
  }
  if (!mirrors.has(rawWs) && mirrors.size >= MAX_MIRRORS_PER_SESSION) {
    const oldest = mirrors.values().next().value;
    if (oldest) {
      mirrors.delete(oldest);
      // Keep the reverse index consistent with the eviction.
      mirroredSessionsBySocket.get(oldest)?.delete(sessionId);
    }
  }
  mirrors.add(rawWs);

  let owned = mirroredSessionsBySocket.get(rawWs);
  if (!owned) {
    owned = new Set();
    mirroredSessionsBySocket.set(rawWs, owned);
    autoUnregisterMirrorsOnClose(rawWs);
  }
  owned.add(sessionId);
}

/** Drops one (session, socket) registration from both indexes; true when it existed. */
function detachSocketFromSession(rawWs: RealtimeClientConnection, sessionId: string): boolean {
  mirroredSessionsBySocket.get(rawWs)?.delete(sessionId);
  const mirrors = sessionMirrors.get(sessionId);
  if (!mirrors) {
    return false;
  }
  const removed = mirrors.delete(rawWs);
  if (mirrors.size === 0) {
    sessionMirrors.delete(sessionId);
  }
  return removed;
}

/**
 * B-1666 #5: makes `sessionId` the ONE session this socket mirrors as its view.
 * `check-session-status` means "this is the session now on screen for this
 * socket"; registering a mirror per call (and dropping it only on close) left a
 * long-lived tab receiving the live stream of every session it ever opened.
 * Other sockets' mirrors of the same session are untouched (multi-viewer), and
 * the socket's own runs still reach it through their primary writer.
 */
export function setSocketViewMirror(sessionId: string, rawWs: RealtimeClientConnection): void {
  if (!sessionId || !rawWs) {
    return;
  }
  for (const other of [...(mirroredSessionsBySocket.get(rawWs) ?? [])]) {
    if (other !== sessionId) {
      detachSocketFromSession(rawWs, other);
    }
  }
  addSessionMirror(sessionId, rawWs);
}

/**
 * Unregisters a socket from EVERY session it mirrors (B-SEC-MIRROR-LEAK).
 *
 * Called from the chat websocket `close` handler — the counterpart the module
 * never had. Read-only with respect to the run: it drops fan-out bookkeeping
 * only, never the primary writer, the SDK query or the replay buffer, so the
 * no-swap veto and ADR-042's listener detection are untouched (a session that
 * loses its last mirror simply reports zero live mirrors, exactly as the lazy
 * prune used to report it — just immediately instead of "on the next broadcast,
 * if any").
 *
 * @returns the number of (session, socket) mirror registrations removed.
 */
export function removeSessionMirrorsForSocket(
  rawWs: RealtimeClientConnection | null | undefined,
): number {
  if (!rawWs) {
    return 0;
  }
  const owned = mirroredSessionsBySocket.get(rawWs);
  if (!owned) {
    return 0;
  }
  let removed = 0;
  for (const sessionId of [...owned]) {
    if (detachSocketFromSession(rawWs, sessionId)) {
      removed += 1;
    }
  }
  mirroredSessionsBySocket.delete(rawWs);
  return removed;
}

/**
 * Test-only introspection of the fan-out index size (number of sessions that
 * still hold at least one mirror registration). Exported so the leak regression
 * test can assert on the REAL module state instead of re-implementing it; never
 * used in production code.
 */
/**
 * ADR-172 (P1-2): drops every mirror a given user's sockets hold on the listed
 * sessions — used when the user loses access to the project owning them, so an
 * already-open tab stops receiving that project's stream. Identity is the
 * JWT-stamped `socket.userId`, never client input. Returns the mirrors removed.
 */
export function removeSessionMirrorsForUser(
  userId: string | number,
  sessionIds: Iterable<string>,
): number {
  const target = String(userId);
  let removed = 0;
  for (const sessionId of sessionIds) {
    const mirrors = sessionMirrors.get(sessionId);
    if (!mirrors) {
      continue;
    }
    for (const socket of mirrors) {
      if (socket.userId === null || socket.userId === undefined || String(socket.userId) !== target) {
        continue;
      }
      mirrors.delete(socket);
      mirroredSessionsBySocket.get(socket)?.delete(sessionId);
      removed += 1;
    }
    if (mirrors.size === 0) {
      sessionMirrors.delete(sessionId);
    }
  }
  return removed;
}

/**
 * Every live (sessionId, userId) mirror subscription with an authenticated
 * user. ADR-233 re-checks each against the session predicate on a visibility
 * switch instead of enumerating users x projects.
 */
export function listSessionMirrorSubscriptions(): Array<{ sessionId: string; userId: number }> {
  const seen = new Set<string>();
  const subscriptions: Array<{ sessionId: string; userId: number }> = [];
  for (const [sessionId, mirrors] of sessionMirrors) {
    for (const socket of mirrors) {
      const userId = Number(socket.userId);
      if (socket.userId === null || socket.userId === undefined || !Number.isInteger(userId)) continue;
      const key = `${sessionId}\u0000${userId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      subscriptions.push({ sessionId, userId });
    }
  }
  return subscriptions;
}

export function __mirroredSessionCountForTests(): number {
  return sessionMirrors.size;
}

/**
 * Fans a serialized payload out to a session's mirrors, skipping the primary
 * socket (no double-delivery to the spawner) and pruning closed sockets.
 */
function fanOutToMirrors(
  sessionId: string,
  serialized: string,
  primary: RealtimeClientConnection,
  ownerView?: { serialized: string; userId: string | number | null },
): void {
  const mirrors = sessionMirrors.get(sessionId);
  if (!mirrors || mirrors.size === 0) {
    return;
  }
  for (const mirror of mirrors) {
    if (mirror.readyState !== WS_OPEN_STATE) {
      mirrors.delete(mirror);
      continue;
    }
    if (mirror === primary) {
      continue;
    }
    try {
      // ADR-210: a socket of the run owner (e.g. its second tab) gets the
      // owner view — raw permission input it may edit and send back.
      mirror.send(ownerView && isSameUser(mirror.userId, ownerView.userId) ? ownerView.serialized : serialized);
    } catch {
      mirrors.delete(mirror);
    }
  }
  if (mirrors.size === 0) {
    sessionMirrors.delete(sessionId);
  }
}

/**
 * ADR-042 (B-80c) listener-detection seam. Returns the number of LIVE mirrors a
 * session still has, pruning dead sockets on the way (same eviction discipline
 * as `fanOutToMirrors`). Used by the claude-sdk ghost sweep to decide whether a
 * session has lost every listener; it imports this — never the reverse — so the
 * dependency stays one-directional (claude-sdk → writer) with no circularity.
 * `except` leaves one socket out of the count (ADR-173 P8 B3: "another viewer").
 */
export function countLiveMirrors(sessionId: string, except: RealtimeClientConnection | null = null): number {
  const mirrors = sessionMirrors.get(sessionId);
  if (!mirrors || mirrors.size === 0) {
    return 0;
  }
  let live = 0;
  for (const mirror of mirrors) {
    if (mirror.readyState !== WS_OPEN_STATE) {
      mirrors.delete(mirror);
      continue;
    }
    if (mirror !== except) live += 1;
  }
  if (mirrors.size === 0) {
    sessionMirrors.delete(sessionId);
  }
  return live;
}

/**
 * ADR-218: sends a session-level frame (the `session-agents` snapshot) to EVERY
 * live mirror of the session, the run owner's socket included, whether or not a
 * run or writer exists (a notification after the coordinator's turn, a workflow
 * update). Mirrors are registered only behind the B-137 visibility gate, so this
 * reaches no other viewer. Bypasses the replay ring: a snapshot supersedes the
 * previous one, so there is nothing to replay.
 * @returns how many sockets the frame was handed to.
 */
export function broadcastToSessionMirrors(sessionId: string, serialized: string): number {
  const mirrors = sessionMirrors.get(sessionId);
  if (!mirrors) {
    return 0;
  }
  let delivered = 0;
  for (const mirror of mirrors) {
    if (mirror.readyState !== WS_OPEN_STATE) {
      mirrors.delete(mirror);
      continue;
    }
    try {
      mirror.send(serialized);
      delivered += 1;
    } catch {
      mirrors.delete(mirror);
    }
  }
  if (mirrors.size === 0) {
    sessionMirrors.delete(sessionId);
  }
  return delivered;
}

/**
 * ADR-173 P8 B2: a refusal of one send — `session_busy`, or any terminal frame
 * stamped `notStarted: true` (nothing ran) — answers the sending socket only.
 * Fanned out, every other viewer of the conversation read "your message was not
 * sent" for a message they never wrote. Run frames keep the mirror fan-out.
 */
export function isSenderOnlyRefusal(data: unknown): boolean {
  if (!data || typeof data !== 'object') return false;
  const frame = data as { kind?: unknown; notStarted?: unknown; code?: unknown };
  if (frame.kind !== 'error' && frame.kind !== 'complete') return false;
  return frame.notStarted === true || frame.code === 'session_busy';
}

/** A supervised run as seen by user-level revocation (B-1327). */
export type UserRevocableRun = {
  sessionId: string;
  provider: string;
  token: object;
  writer: WebSocketWriter;
};

/**
 * B-1327: writers that currently hold at least one supervised run. Supervised
 * runs have no process-monitor registration, so without this index a run whose
 * socket already closed would be invisible to user-level revocation. Entries
 * leave the set when their last run is released.
 */
const writersWithRevocableRuns = new Set<WebSocketWriter>();

/** Every supervised run currently bound by a writer stamped with `userId`. */
export function listRevocableRunsForUser(userId: string | number): UserRevocableRun[] {
  const target = String(userId);
  const owned: UserRevocableRun[] = [];
  for (const writer of writersWithRevocableRuns) {
    if (writer.userId === null || writer.userId === undefined || String(writer.userId) !== target) continue;
    owned.push(...writer.listBoundRevocableRuns());
  }
  return owned;
}

/**
 * Thin transport adapter that gives WebSocket connections the same interface as
 * SSE writers used by API routes (`send`, `setSessionId`, `getSessionId`).
 *
 * T-1854: project-membership authority is NOT held here. One socket carries
 * many runs across many projects, so revocation is per run (the run fence in
 * chat-websocket.service); this writer keeps only the identity-revocation
 * fence (4401), which is genuinely per device.
 */
export class WebSocketWriter {
  ws: RealtimeClientConnection;
  sessionId: string | null;
  userId: string | number | null;
  isWebSocketWriter: boolean;
  private readonly revocableRuns: Map<string, { provider: string; token: object }>;
  /** >0 while a run fence mutes this writer's primary socket (I7). */
  private primarySuppression: number;
  /** ADR-273 §3.3: the credential each of this member's turns ran on, for their final frames. */
  private readonly credentialReports = new TurnCredentialReports();

  constructor(ws: RealtimeClientConnection, userId: string | number | null = null) {
    this.ws = ws;
    this.sessionId = null;
    this.userId = userId;
    this.isWebSocketWriter = true;
    this.revocableRuns = new Map();
    this.primarySuppression = 0;
    stampWriterEpoch(this);
  }

  send(data: unknown): void {
    const targetSessionId =
      data && typeof data === 'object' && typeof (data as { sessionId?: unknown }).sessionId === 'string'
        ? (data as { sessionId: string }).sessionId
        : this.sessionId;
    // Mirror fan-out: key by the payload's own sessionId when present (most
    // normalized messages carry it; covers resumed runs where setSessionId was
    // never called on this writer), falling back to the writer's sessionId.
    const payloadSessionId = targetSessionId;
    // ADR-210 (T-2036): every viewer egress is masked here; outcome recording
    // below keeps the raw payload. Unmasked kinds pass byte-for-byte.
    const display = prepareDisplayFrames(data, payloadSessionId);
    // ADR-173 P8 B2: a per-send refusal is the sender's alone; it never fans out.
    const fanOutSessionId = isSenderOnlyRefusal(data) ? null : payloadSessionId;
    if (!display) {
      const serialized = JSON.stringify(data);
      this.deliver(this.ownerFrame(data, payloadSessionId, serialized), serialized, fanOutSessionId);
    } else {
      for (const frame of display.before) {
        const serialized = JSON.stringify(frame);
        this.deliver(serialized, serialized, fanOutSessionId);
      }
      const viewer = JSON.stringify(display.viewer);
      const owner = display.owner === display.viewer ? viewer : JSON.stringify(display.owner);
      this.deliver(this.ownerFrame(display.owner, payloadSessionId, owner), viewer, fanOutSessionId);
    }

    /**
     * ‏B-577 — حالة المحادثة تُكتب هنا، عند المختنق الذي تمرّ به حمولاتُ **كل**
     * مزوّد. فتصير حقيقةً خادميّة يراها كل عضو، بدل اشتقاقٍ في كل متصفّح على
     * حِدة يضيع على من كان مغلقاً لحظة الانتهاء.
     *
     * الحارس أوّلاً: هذه الدالّة تُستدعى مع كل قطعة بثّ (توكن بتوكن)، فلا يدخلها
     * منطقُ اشتقاقٍ ولا لمسُ قاعدة إلا لخمسة أنواع.
     */
    if (
      payloadSessionId
      && data
      && typeof data === 'object'
      && isOutcomeSignalKind((data as { kind?: unknown }).kind)
    ) {
      applyOutcomePayload(payloadSessionId, data as Parameters<typeof applyOutcomePayload>[1]);
    }
  }

  /** Remembers the credential this member's turn runs on (session-credential-pin.js). */
  noteTurnCredential(sessionId: string, report: TurnCredentialReport): void {
    this.credentialReports.note(sessionId, report);
  }

  /** A turn's final frame names its credential to the writer alone: another viewer has their own. */
  private ownerFrame(data: unknown, sessionId: string | null, serialized: string): string {
    const fields = this.credentialReports.fieldsFor(data, sessionId, this.userId);
    return fields ? JSON.stringify({ ...(data as object), ...fields }) : serialized;
  }

  /**
   * ADR-210: sends an already-decided pair of views — `primary` to this
   * writer's socket, `mirror` to the session's mirrors. For listings whose
   * masking depends on who the requester is (pending permissions).
   */
  sendViewerFrames(primary: unknown, mirror: unknown, sessionId: string | null): void {
    const serialized = JSON.stringify(primary);
    this.sendToPrimary(serialized);
    if (sessionId) fanOutToMirrors(sessionId, mirror === primary ? serialized : JSON.stringify(mirror), this.ws);
  }

  /**
   * Sends `owner` to every socket of the run owner (this writer's user) and
   * `viewer` to everyone else — decided per socket, never by position. Since
   * B-1666 a writer reclaim is limited to the owner's own sockets (ADR-210
   * amendment), so the per-socket check is defense in depth.
   */
  private deliver(owner: string, viewer: string, sessionId: string | null): void {
    const ownerSocket = owner !== viewer && isSameUser(this.ws.userId, this.userId);
    this.sendToPrimary(ownerSocket ? owner : viewer);
    if (sessionId) {
      fanOutToMirrors(sessionId, viewer, this.ws, owner === viewer ? undefined : { serialized: owner, userId: this.userId });
    }
  }

  private sendToPrimary(serialized: string): void {
    if (this.primarySuppression === 0 && this.ws.readyState === WS_OPEN_STATE) {
      try {
        this.ws.send(serialized);
      } catch {
        // B-891: a transport failure belongs to this viewer, not the run.
        // Preserve mirror delivery and outcome recording even if send fails
        // after the OPEN check. Never swap the active writer as recovery.
      }
    }
  }

  updateWebSocket(newRawWs: RealtimeClientConnection): void {
    this.ws = newRawWs;
  }

  /**
   * T-1854 (I7, qa M6): runs `emit` with the primary socket muted — mirrors and
   * outcome recording still happen. Used by a run fence whose primary socket now
   * belongs to a user who lost the project. The socket itself is never swapped,
   * so `isPrimarySocketAlive` (B-SEC-DUP-RUN) keeps reporting the real state.
   * Scoped and synchronous: other runs on this writer are unaffected.
   */
  sendWithPrimarySuppressed(emit: () => void): void {
    this.primarySuppression += 1;
    try {
      emit();
    } finally {
      this.primarySuppression -= 1;
    }
  }

  /**
   * Provider terminal handlers use this to skip late transcript persistence.
   * The socket writer itself is never fenced (B-1327: administrative
   * revocation aborts runs instead); the run-fence override answers per run.
   */
  isRunOutputRevoked(_sessionId: string | null = this.sessionId): boolean {
    return false;
  }

  /**
   * Binds a supervised run that has no child-process monitor registration.
   * `runWriter` is the per-run wrapper the caller holds: called through a
   * writer proxy, `this` is the raw socket writer, and only the wrapper carries
   * the project the turn was admitted for (ADR-233, B-1826b).
   */
  bindRevocableRun(sessionId: string, provider: string, runWriter: object = this): object {
    const token = {};
    this.revocableRuns.set(sessionId, { provider, token });
    writersWithRevocableRuns.add(this);
    // B-1327 (qa M2): bound after its user was revoked → aborted right away.
    // ADR-233 (qa HIGH-2): or after its launcher lost the session's project.
    const run = { sessionId, provider, token, writer: runWriter };
    if (!abortIfWriterRevoked(run)) abortIfProjectAccessLost(run, null);
    return token;
  }

  /** Releases only the exact supervised generation that created `token`. */
  releaseRevocableRun(sessionId: string, token: object): void {
    if (this.revocableRuns.get(sessionId)?.token === token) {
      this.revocableRuns.delete(sessionId);
      if (this.revocableRuns.size === 0) writersWithRevocableRuns.delete(this);
    }
  }

  /** Every supervised run bound by this writer, regardless of its socket. */
  listBoundRevocableRuns(): UserRevocableRun[] {
    return [...this.revocableRuns.entries()].map(([sessionId, run]) => ({ sessionId, ...run, writer: this }));
  }

  /** True while `token` is still the bound generation for `sessionId`. */
  isRevocableRunBound(sessionId: string, token: unknown): boolean {
    return this.revocableRuns.get(sessionId)?.token === token;
  }

  /** Returns writer-owned supervised runs for this exact raw transport. */
  getRevocableRuns(expectedRawWs: RealtimeClientConnection): Array<{
    sessionId: string; provider: string; token: unknown;
  }> {
    if (this.ws !== expectedRawWs) return [];
    return [...this.revocableRuns.entries()].map(([sessionId, run]) => ({ sessionId, ...run }));
  }

  /** Rechecks a supervised generation immediately before cancellation. */
  isRevocableRunCurrent(
    run: { sessionId: string; token: unknown },
    expectedRawWs: RealtimeClientConnection,
  ): boolean {
    return this.ws === expectedRawWs
      && this.revocableRuns.get(run.sessionId)?.token === run.token;
  }

  setSessionId(sessionId: string): void {
    this.sessionId = sessionId;
  }

  getSessionId(): string | null {
    return this.sessionId;
  }

  /**
   * ADR-042 (B-80c): true when this session's PRIMARY socket is still open. The
   * ghost sweep treats `false` here (and zero live mirrors) as "no listener",
   * the precondition for detaching the session from the drain count. Read-only —
   * it never swaps or closes the socket (honours the no-swap veto).
   */
  isPrimarySocketAlive(): boolean {
    return this.ws?.readyState === WS_OPEN_STATE;
  }

  /** True while another live socket shows `sessionId` (a pending prompt still has a reader). */
  hasLiveMirror(sessionId: string): boolean {
    return countLiveMirrors(sessionId) > 0;
  }
}
