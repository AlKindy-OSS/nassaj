/**
 * session-steer.contract — WIRE CONTRACT for mid-turn steering (T-1903 / ADR-190).
 *
 * A session member may inject a short message into a running turn. Another
 * member needs the starter's consent (on by default, ADR-235) — the starter
 * need not be connected (owner 2026-12-10). Once admitted, a steer changes no
 * tool permission: the turn runs exactly as the starter's own, in the run's
 * permission mode (ADR-250). The starter himself may always steer his own
 * turn. There is no system on/off policy (removed owner 2026-12-10). Both
 * sides compile against these declarations.
 *
 * REST (all behind authenticateToken):
 *   GET  /api/session-steer/consent  → SteerConsentState               (self)
 *   PUT  /api/session-steer/consent  ← SteerConsentUpdate → SteerConsentState (self; audited)
 *
 * WebSocket (chat socket):
 *   client → server  `session-steer`        SessionSteerRequest
 *   server → sender  `session-steer-result` SessionSteerResult   (unicast, every request)
 *   server → session `steer-turn-state`     SteerTurnState       (starter + mirrors, on run start)
 *   server → viewer  `steer-turn-state`     SteerTurnState       (unicast on check-session-status)
 *   server → session `steer-queued`         SteerEvent           (starter + mirrors)
 *   server → session `steer-delivered`      SteerEvent           (starter + mirrors)
 *   server → session `steer-rejected`       SteerEvent           (starter + mirrors; after queueing)
 *
 * History messages (GET session messages) gain, on a user text row that is a
 * VERIFIED injection (ingress uuid + payload hash match, never text parsing):
 *   injected: true, userId: <sender>, deliveryStatus: 'delivered',
 *   steerClientMsgId: <sender's clientMsgId>, content: the sender's text (wrapper stripped),
 *   images: SteerImageRef[] when the steer carried images (B-1697),
 *   steerFiles: SteerFileRef[] when the steer carried non-image files.
 */

import { ATTACHMENT_MAX_FILES } from './attachment-limits.js';

/**
 * B-1697: one image a steer carried, as a reference into the chat-image store.
 * Never an absolute path: the client builds `/api/chat-images/<bucket>/<name>`
 * from it, the same authenticated route a normal prompt's image uses.
 */
export interface SteerImageRef {
  /** 32 lowercase hex chars. */
  bucket: string;
  /** `image_<n>.<ext>`. */
  name: string;
}

const STEER_IMAGE_BUCKET = /^[0-9a-f]{32}$/u;
const STEER_IMAGE_NAME = /^image_\d{1,4}\.(?:png|jpe?g|gif|webp|svg)$/u;
/** The store's hard per-message ceiling (chat-image-store HARD_MAX_IMAGES). */
export const STEER_IMAGES_MAX = 50;

/**
 * Strict reader for steer image refs from any untrusted carrier (wire frame,
 * stored JSON): keeps only well-formed `{bucket,name}` pairs, drops everything
 * else, never throws. Both server and client use it, so neither ever builds a
 * URL from a malformed ref.
 */
export function readSteerImageRefs(value: unknown): SteerImageRef[] {
  if (!Array.isArray(value)) return [];
  const refs: SteerImageRef[] = [];
  const seen = new Set<string>();
  for (const candidate of value.slice(0, STEER_IMAGES_MAX)) {
    const ref = candidate && typeof candidate === 'object' ? candidate as Record<string, unknown> : null;
    const bucket = ref?.bucket;
    const name = ref?.name;
    if (typeof bucket !== 'string' || typeof name !== 'string'
      || !STEER_IMAGE_BUCKET.test(bucket) || !STEER_IMAGE_NAME.test(name)) continue;
    const key = `${bucket}/${name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    refs.push({ bucket, name });
  }
  return refs;
}

/**
 * One non-image file a steer carried: the name the project's attachment inbox
 * stored it under (`/upload-attachments` returns it) and its size in bytes.
 * Never a path: the server resolves the name inside the session's own project
 * inbox and alone builds the model-facing path note.
 */
export interface SteerFileRef {
  name: string;
  size: number;
}

/** What a client sends for one file: the inbox name `/upload-attachments` returned, nothing else. */
export interface SteerFileUpload {
  name: string;
}

/** The exact alphabet `/upload-attachments` stores names in (sanitizeAttachmentName); never all dots. */
const STEER_FILE_NAME = /^(?!\.+$)[A-Za-z0-9._-]{1,255}$/u;
/** The upload endpoint's per-request ceiling: one shared constant (B-1933). */
export const STEER_FILES_MAX = ATTACHMENT_MAX_FILES;

/** True for a bare inbox file name: no separator, no `..`, nothing outside the upload alphabet. */
export function isSteerFileName(value: unknown): value is string {
  return typeof value === 'string' && STEER_FILE_NAME.test(value);
}

/**
 * Strict reader for steer file refs from any untrusted carrier (wire event,
 * stored JSON): keeps well-formed `{name,size}` pairs, drops everything else,
 * never throws.
 */
export function readSteerFileRefs(value: unknown): SteerFileRef[] {
  if (!Array.isArray(value)) return [];
  const refs: SteerFileRef[] = [];
  const seen = new Set<string>();
  for (const candidate of value.slice(0, STEER_FILES_MAX)) {
    const ref = candidate && typeof candidate === 'object' ? candidate as Record<string, unknown> : null;
    const name = ref?.name;
    const size = ref?.size;
    if (!isSteerFileName(name) || typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0
      || seen.has(name)) continue;
    seen.add(name);
    refs.push({ name, size });
  }
  return refs;
}

export interface SteerConsent {
  /**
   * Starter consent: may other members steer MY running turns. ON by default
   * (ADR-235, owner 2026-12-01); each member may opt out. Self-steer ignores it.
   */
  allowSteerOnMyRuns: boolean;
}

/** Where the consent value came from: never chosen (`default`) or saved by the member. */
export type SteerConsentSource = 'default' | 'explicit';

/** PUT /api/session-steer/consent body. */
export interface SteerConsentUpdate {
  allowSteerOnMyRuns: boolean;
}

/** GET/PUT /api/session-steer/consent response: the consent and where it came from. */
export interface SteerConsentState extends SteerConsent {
  source: SteerConsentSource;
}

export interface SessionSteerRequest {
  type: 'session-steer';
  sessionId: string;
  /** Ordinary composer send while busy. Explicit /steer leaves this absent. Validated only: both are admitted alike (B-2319). */
  autoSteer?: true;
  /** The `turnId` announced by `steer-turn-state` for the running turn. */
  turnId: string;
  /** Sender-generated idempotency id, /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/. */
  clientMsgId: string;
  text: string;
  /**
   * Optional images, in the shape `/upload-images` returns (the same objects a
   * normal prompt carries). The server stores them and appends the same path
   * note a normal prompt gets, inside the steer wrapper.
   */
  images?: unknown[];
  /**
   * Optional non-image files already uploaded through `/upload-attachments`,
   * each `{ name }` exactly as that endpoint returned it. Only the name is read:
   * the server resolves it inside the session's project inbox and refuses the
   * whole steer (`file_rejected`) when any one does not resolve there.
   */
  files?: unknown[];
}

export type SteerRejectCode =
  | 'invalid_request'
  | 'not_writable'
  | 'steer_unsupported'
  | 'turn_not_active'
  /** No longer sent since B-2319 (a person's message always joins the running reply); kept for the client's B-2270 wait. */
  | 'peer_turn_active'
  | 'starter_unknown'
  | 'plan_mode'
  | 'steer_unavailable'
  | 'steer_not_consented'
  | 'steer_rate_limited'
  | 'steer_turn_limit'
  | 'steer_queue_full'
  | 'text_empty'
  | 'text_too_long'
  | 'image_rejected'
  | 'file_rejected'
  | 'attachments_too_long'
  | 'duplicate'
  | 'turn_aborted'
  | 'internal_error';

export type SteerDeliveryStatus = 'queued' | 'delivered' | 'unconfirmed' | 'rejected';

export interface SessionSteerResult {
  type: 'session-steer-result';
  sessionId: string;
  turnId: string;
  clientMsgId: string;
  ok: boolean;
  /** HTTP-equivalent: 202 queued, 400/403/409/413/429/500 refusal. */
  status: number;
  code?: SteerRejectCode;
  deliveryStatus?: SteerDeliveryStatus;
}

/**
 * Who started the live run, and may the receiving viewer steer it.
 *
 * Two emissions:
 *  - BROADCAST at run start (starter + mirrors) for a steer-armed Claude run:
 *    `forViewerUserId: null`; `steerable` means "a member OTHER than the
 *    starter may steer" (injection armed + starter consent, read at
 *    announce time); `starterSteerable` means "the starter may steer his own
 *    turn" (injection armed, not plan mode). The starter
 *    reads `starterSteerable`, everyone else `steerable`.
 *  - UNICAST to one socket whenever it sends `check-session-status` for a
 *    session with a live run of ANY provider (late joiners included):
 *    `forViewerUserId` = that viewer; `steerable` is computed for THAT viewer
 *    (provider capability, write access, not in plan mode; for the
 *    starter an armed injection path, for anyone else that path and the
 *    starter's consent).
 *    Prefer this frame.
 * Admission (`session-steer`) re-checks everything and is the authority.
 * `starter_unknown` (409): the run's starter could not be established, so no
 * one may steer it (fail-closed). An offline starter does not block another
 * member's steer.
 *
 * `starterUserId` is the run's launcher (null only when unknown); a viewer whose
 * id differs from it is NOT the starter and must not be offered Stop/Esc-abort
 * as the owner. `turnId` is null when the run cannot be steered at all.
 */
export interface SteerTurnState {
  type: 'steer-turn-state';
  sessionId: string;
  turnId: string | null;
  starterUserId: number | null;
  steerable: boolean;
  /**
   * The starter may steer his own turn (run armed, not plan mode).
   * Always sent by this server; optional only so older frames still parse (absent → false).
   */
  starterSteerable?: boolean;
  forViewerUserId: number | null;
  /** Server-registered capability of the session's provider. */
  capability: { midTurnInjection: boolean };
}

export interface SteerEvent {
  type: 'steer-queued' | 'steer-delivered' | 'steer-rejected';
  sessionId: string;
  turnId: string;
  clientMsgId: string;
  sender: { userId: number; displayName: string };
  starterUserId: number | null;
  deliveryStatus: SteerDeliveryStatus;
  /**
   * B-1989: ISO time the server accepted the steer, on steer-queued. A viewer that
   * meets the event later (log replay on a session switch) shows this, not its own
   * clock. Optional: older servers omit it.
   */
  queuedAt?: string;
  /** Present on steer-queued so the starter sees what was injected. */
  text?: string;
  /** B-1697: present on steer-queued when the steer carried images. */
  images?: SteerImageRef[];
  /** Present on steer-queued when the steer carried non-image files. */
  files?: SteerFileRef[];
  reason?: SteerRejectCode;
  /**
   * B-2322: with `unconfirmed`: the reply reached its spend limit and never answered this message, so
   * the status replaces any earlier one, an echo's `delivered` included.
   */
  unanswered?: true;
}
