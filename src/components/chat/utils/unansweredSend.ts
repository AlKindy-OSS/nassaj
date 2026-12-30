/**
 * B-2278 — a message written into a socket that was already dead.
 *
 * A phone can keep such a socket looking open, so the browser reports the send as done and
 * nothing ever comes back. Once the bytes have left and a short silence has passed, the
 * server is asked whether it has this message id. Only when it definitely has none is the
 * connection redialled and the same frame sent once more, with the same id. The server
 * claims each id once (`messageCoordinationDb.claim`), so a late first copy does not run
 * twice, except after the copy was refused before it started: that id can be claimed again,
 * so a refused copy only gives the text back (`wasResent`).
 *
 * A message with images is one large frame that may still be under way, so it is never sent
 * again from here. Any doubt means no resend; the message is then shown as unconfirmed.
 */
import { authenticatedFetch } from '../../../utils/api';
import { consumeDraft, draftAttachmentIds, readDraft, type SentDraft } from '../drafts/draftStore';

import { getOutboxAccountEpoch, getOutboxSnapshot, markOutboxDispatchUnconfirmed, markOutboxFailed, resolveOutboxVerdict } from './messageOutbox';
import { withoutSentText } from './steerCommand';
import { SLOW_BYTES_PER_TICK, UPLINK_TICK_MS, UplinkStall } from './uplinkStall';

/** The clock counts its own ticks: a phone that slept has not waited. */
const SILENCE_TICKS = 8;
/** Bytes that left the browser can still wait in the system or a proxy: up to 4 MB. */
const MAX_BYTES_ON_THE_WAY = 4 * 1024 * 1024;
const LOOKUP_TIMEOUT_MS = 8_000;
const MAX_UNCLEAR_LOOKUPS = 3;
const ALREADY_STARTED = 'client_msg_id_already_started';
/** A supervised run cannot tell what became of the first copy. */
const AMBIGUOUS_COPY_CODES = new Set(['recovery_ambiguous', 'recovery_replay_unavailable']);

type LedgerAnswer = 'absent' | 'recorded' | 'unknown';

type SendWatch = {
  clientMsgId: string;
  sessionId: string | null;
  /** The exact frame that was written, for one identical copy. */
  wire: unknown;
  send: (message: unknown) => { ok: boolean } | void;
  reconnect: () => Promise<boolean>;
  /** Bytes the open socket has not handed over yet. */
  bufferedAmount: () => number;
  /** Changes with every connection attempt, whoever made it. */
  connectionEpoch: () => number;
  onResent: () => void;
  /** The message never reached the server; it is now a card. */
  onLost: () => void;
  /** Nobody can say yet whether it runs; it is now a card to verify. */
  onUnconfirmed: () => void;
};
type OpenWatch = SendWatch & {
  timer?: ReturnType<typeof setTimeout>;
  hasImages: boolean; patience: number; quietTicks: number; stall: UplinkStall;
  /** The connection this message was last written to. */
  epoch: number;
  /** The server has it: only the announcement of its new chat is still awaited. */
  isRecorded: boolean;
  resent: boolean; stopped: boolean; unclear: number;
};

const watches = new Map<string, OpenWatch>();
const resentIds = new Set<string>();

/** Images travel inside the frame as text; files travel as names only. */
function imageBytes(wire: unknown): number {
  const images = (wire as { options?: { images?: unknown } } | null)?.options?.images;
  if (!Array.isArray(images)) return 0;
  return images.reduce<number>((sum, image) => sum + Math.max(1, String((image as { data?: unknown } | null)?.data ?? '').length), 0);
}

/** This id was sent twice: a copy of it may run even after the other one was refused. */
export const wasResent = (clientMsgId: string): boolean => resentIds.has(clientMsgId);

/** Starts the silence clock of a message just written to the socket. */
export function watchUnansweredSend(watch: SendWatch): void {
  forget(watch.clientMsgId);
  const bytes = imageBytes(watch.wire);
  const open: OpenWatch = {
    ...watch, hasImages: bytes > 0,
    patience: SILENCE_TICKS + Math.ceil(Math.min(bytes, MAX_BYTES_ON_THE_WAY) / SLOW_BYTES_PER_TICK),
    quietTicks: 0, stall: new UplinkStall(), epoch: watch.connectionEpoch(), isRecorded: false, resent: false, stopped: false, unclear: 0,
  };
  watches.set(watch.clientMsgId, open);
  arm(open);
}

/**
 * Called for every incoming frame. A frame naming the message is the server's sign.
 * True when the frame must be dropped: a second copy sent from here, refused because of the
 * first one, is no failure of the message.
 */
export function observeServerSign(frame: unknown): boolean {
  const { clientMsgId, code } = (frame ?? {}) as { clientMsgId?: unknown; code?: unknown };
  if (typeof clientMsgId !== 'string' || !clientMsgId) return false;
  observeDirectSign(clientMsgId, frame as Record<string, unknown>);
  const watch = watches.get(clientMsgId);
  forget(clientMsgId);
  if (!resentIds.has(clientMsgId)) return false;
  const isAmbiguous = typeof code === 'string' && AMBIGUOUS_COPY_CODES.has(code);
  if (!isAmbiguous && code !== ALREADY_STARTED) return false;
  // The first copy of a new chat announced it on the connection that was closed since.
  if (isAmbiguous || watch?.sessionId === null) leaveUnconfirmed(clientMsgId, watch);
  return true;
}

/** Stop was pressed in this conversation: its unanswered message is never resent. */
export function stopUnansweredSends(sessionId: string | null): void {
  watches.forEach((watch) => { if (watch.sessionId === sessionId) watch.stopped = true; });
}

function forget(clientMsgId: string): void {
  clearTimeout(watches.get(clientMsgId)?.timer);
  watches.delete(clientMsgId);
}

/** Waits for silence, counted from the moment the last byte left. */
function arm(watch: OpenWatch): void {
  watch.quietTicks = 0;
  watch.stall = new UplinkStall();
  keepWaiting(watch);
}

function keepWaiting(watch: OpenWatch): void {
  watch.timer = setTimeout(() => tick(watch), UPLINK_TICK_MS);
}

function tick(watch: OpenWatch): void {
  if (watch.isRecorded) {
    if (isOpen(watch)) awaitNewChat(watch);
    return;
  }
  const left = watch.bufferedAmount();
  watch.quietTicks = left > 0 ? 0 : watch.quietTicks + 1;
  const isDead = watch.stall.isDead(left);
  if (isDead || (watch.quietTicks >= watch.patience && !isImageUnderWay(watch))) void check(watch, isDead);
  else keepWaiting(watch);
}

/** A new chat is announced on the connection its message came by; after a redial nobody hears it. */
function awaitNewChat(watch: OpenWatch): void {
  watch.isRecorded = true;
  if (watch.connectionEpoch() === watch.epoch) keepWaiting(watch);
  else leaveUnconfirmed(watch.clientMsgId, watch);
}

/** Redialling for this message would cut off another one whose images are still leaving. */
const isImageUnderWay = (watch: OpenWatch): boolean => !watch.hasImages
  && [...watches.values()].some((other) => other !== watch && other.hasImages && !other.isRecorded);

/** Still unanswered, and still this account's pending message. */
function isOpen(watch: OpenWatch): boolean {
  if (watches.get(watch.clientMsgId) !== watch) return false;
  if (getOutboxSnapshot().some((entry) => entry.id === watch.clientMsgId && entry.status === 'pending')) return true;
  forget(watch.clientMsgId);
  return false;
}

async function askLedger(clientMsgId: string): Promise<LedgerAnswer> {
  const lookup = new AbortController();
  const timer = setTimeout(() => lookup.abort(), LOOKUP_TIMEOUT_MS);
  try {
    const response = await authenticatedFetch(
      `/api/providers/message-delivery/${encodeURIComponent(clientMsgId)}`, { signal: lookup.signal },
    );
    if (!response.ok) return 'unknown';
    const { status } = await response.json() as { status?: unknown };
    return status === 'absent' || status === 'recorded' ? status : 'unknown';
  } catch {
    return 'unknown';
  } finally {
    clearTimeout(timer);
  }
}

/** The ledger's answer when it is "absent"; any other answer is handled here. */
async function isAbsent(watch: OpenWatch): Promise<boolean> {
  const answer = await askLedger(watch.clientMsgId);
  if (!isOpen(watch)) return false;
  if (answer === 'absent') return true;
  if (answer === 'recorded') {
    if (watch.sessionId === null) awaitNewChat(watch);
    else forget(watch.clientMsgId);
    return false;
  }
  watch.unclear += 1;
  if (watch.unclear < MAX_UNCLEAR_LOOKUPS) { arm(watch); return false; }
  forget(watch.clientMsgId);
  markOutboxDispatchUnconfirmed(watch.clientMsgId);
  return false;
}

function declareLost(watch: OpenWatch): void {
  forget(watch.clientMsgId);
  markOutboxFailed(watch.clientMsgId, { code: 'transport', sameClientMsgIdRetryable: true });
  watch.onLost();
}

/** Shown as unconfirmed: it can be verified, never sent again by one press. */
function leaveUnconfirmed(clientMsgId: string, watch?: OpenWatch): void {
  forget(clientMsgId);
  markOutboxDispatchUnconfirmed(clientMsgId);
  watch?.onUnconfirmed();
}

async function check(watch: OpenWatch, isDead: boolean): Promise<void> {
  if (!isOpen(watch) || !await isAbsent(watch)) return;
  // Something else started leaving meanwhile, or this one still waits on the way.
  if (!isDead && watch.bufferedAmount() > 0) { arm(watch); return; }
  if (watch.hasImages) { leaveUnconfirmed(watch.clientMsgId, watch); return; }
  if (watch.resent || watch.stopped) { declareLost(watch); return; }
  const ready = await watch.reconnect();
  // The first copy may have landed while the socket was redialled.
  if (!isOpen(watch) || !await isAbsent(watch)) return;
  if (!ready || watch.stopped) { declareLost(watch); return; }
  watch.resent = true;
  resentIds.add(watch.clientMsgId);
  if (watch.send(watch.wire)?.ok === false) { declareLost(watch); return; }
  watch.epoch = watch.connectionEpoch();
  watch.onResent();
  arm(watch);
}

if (typeof window !== 'undefined') {
  window.addEventListener('auth:identity-changing', () => {
    watches.forEach((watch) => clearTimeout(watch.timer));
    watches.clear();
    resentIds.clear();
    directSends.forEach(clearDirect);
    directSends.clear();
    notifyDirect();
  });
}


/** A one-off send without an outbox copy has no replay path, even on reconnect. */
type DirectSend = {
  clientMsgId: string;
  sessionId: string | null;
  draftKey: string | null;
  sent: SentDraft;
  epoch: number;
  provider: string;
  verify?: (sessionId: string, id: string, provider: string, signal: AbortSignal) => Promise<boolean | 'accepted' | 'unknown'>;
  onFailure: () => void;
};
type DirectWatch = DirectSend & {
  timer?: ReturnType<typeof setTimeout>;
  checking?: AbortController;
  detached?: boolean;
  status: 'sending' | 'unconfirmed' | 'rejected';
};
const directSends = new Map<string, DirectWatch>();
const directListeners = new Set<() => void>();
const notifyDirect = () => directListeners.forEach(listener => listener());

/** Direct sends live across chat remounts, not across accounts. */
export function subscribeDirectSends(listener: () => void) {
  directListeners.add(listener);
  return () => { directListeners.delete(listener); };
}

/** Keep a new-session button from carrying the unanswered message to another chat. */
export function hasDirectSend(key: string) {
  return [...directSends.values()].some(watch => watch.draftKey === key && watch.epoch === getOutboxAccountEpoch()
    && watch.status === 'sending');
}

function matchesDraft(watch: DirectWatch, text: string, images: File[], files: File[]) {
  if (watch.detached || watch.sent.text !== text) return false;
  const ids = draftAttachmentIds([...images, ...files]);
  return ids.length === watch.sent.attachmentIds.length && ids.every((id, i) => id === watch.sent.attachmentIds[i]);
}

/** The message still awaits its answer and something was only added after it: it is not a draft again (B-2290). */
function isAddedTo(watch: DirectWatch, text: string, images: File[], files: File[]) {
  if (watch.detached || watch.status !== 'sending') return false;
  if (watch.sent.text.trim()) return withoutSentText(text, watch.sent.text) !== text;
  const ids = draftAttachmentIds([...images, ...files]);
  return watch.sent.attachmentIds.every((id) => ids.includes(id));
}

/** Only an unchanged message, or one with an addition, may still be awaiting its own acknowledgement. */
export function directSendStatus(key: string | null, text: string, images: File[], files: File[]) {
  for (const watch of directSends.values()) {
    if (watch.draftKey === key && watch.epoch === getOutboxAccountEpoch()
      && (matchesDraft(watch, text, images, files) || isAddedTo(watch, text, images, files))) {
      return watch.status;
    }
  }
  return null;
}

/** An edited draft belongs to its author, even if they later retype the same words. */
export function reconcileDirectDraft(key: string | null, retryRejected = false) {
  if (!key || !directSends.size) return;
  const draft = readDraft(key);
  for (const watch of directSends.values()) {
    if (watch.draftKey !== key || watch.detached) continue;
    if (!(retryRejected && watch.status === 'rejected') && matchesDraft(watch, draft.text, draft.images, draft.files)) continue;
    if (isAddedTo(watch, draft.text, draft.images, draft.files)) continue;
    watch.detached = true;
    if (watch.status !== 'sending') directSends.delete(watch.clientMsgId);
    notifyDirect();
  }
}

function clearDirect(watch: DirectWatch) {
  clearTimeout(watch.timer);
  watch.checking?.abort();
}

function settleDirect(watch: DirectWatch, status: 'accepted' | 'rejected' | 'unconfirmed') {
  if (directSends.get(watch.clientMsgId) !== watch) return;
  clearDirect(watch);
  directSends.delete(watch.clientMsgId);
  if (watch.epoch !== getOutboxAccountEpoch()) return;
  if (status === 'accepted') {
    if (!watch.detached && watch.draftKey) consumeDraft(watch.draftKey, watch.sent);
  } else {
    // Keep an unconfirmed id for a late verdict, without retaining uploaded payloads.
    if (!watch.detached) directSends.set(watch.clientMsgId, { ...watch, status, onFailure: () => {}, verify: undefined });
    watch.onFailure();
  }
  notifyDirect();
}

function observeDirectSign(id: string, frame: Record<string, unknown>) {
  const watch = directSends.get(id);
  if (!watch || watch.status === 'rejected' || (watch.sessionId && frame.sessionId && frame.sessionId !== watch.sessionId)
    || (frame.provider && frame.provider !== watch.provider)) return;
  const verdict = resolveOutboxVerdict(frame, {
    isActiveViewSession: false, readErrorCode: () => null, readErrorDetail: () => null,
  });
  if (verdict?.action === 'confirm') settleDirect(watch, 'accepted');
  if (verdict?.action === 'unconfirmed') settleDirect(watch, 'unconfirmed');
  if (verdict?.action === 'fail') settleDirect(watch, 'rejected');
}

async function verifyDirect(watch: DirectWatch) {
  if (!watch.verify || !watch.sessionId || watch.epoch !== getOutboxAccountEpoch()) {
    settleDirect(watch, 'unconfirmed');
    return;
  }
  watch.checking = new AbortController();
  watch.timer = setTimeout(() => settleDirect(watch, 'unconfirmed'), LOOKUP_TIMEOUT_MS);
  try {
    const proof = await watch.verify(watch.sessionId, watch.clientMsgId, watch.provider, watch.checking.signal);
    settleDirect(watch, proof === true || proof === 'accepted' ? 'accepted' : 'unconfirmed');
  } catch {
    settleDirect(watch, 'unconfirmed');
  }
}

/** Wait for canonical acceptance. A socket write or a claimed id alone proves nothing. */
export function watchDirectSend(send: DirectSend): void {
  const watch: DirectWatch = { ...send, status: 'sending' };
  directSends.set(send.clientMsgId, watch);
  watch.timer = setTimeout(() => void verifyDirect(watch), SILENCE_TICKS * UPLINK_TICK_MS);
  notifyDirect();
}
