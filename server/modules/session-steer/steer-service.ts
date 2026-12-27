/**
 * `session-steer` admission (T-1903 / ADR-190). Checks run in the approved
 * order and every one of them fails closed; only a request that passes all of
 * them is audited, persisted and queued to the run.
 */

import { createHash, randomUUID } from 'node:crypto';

// Namespace import: the realtime tests mock the database barrel partially, and a
// named import of a member such a mock omits fails ESM linking (see chat-websocket.service.ts).
import * as databaseModule from '@/modules/database/index.js';

import { harnessCapabilitiesOf } from '../../../shared/harness-capabilities.contract.js';
import {
  isSteerFileName, readSteerFileRefs, readSteerImageRefs, STEER_FILES_MAX,
} from '../../../shared/session-steer.contract.js';
import type {
  SessionSteerResult, SteerFileRef, SteerImageRef, SteerRejectCode,
} from '../../../shared/session-steer.contract.js';

import { isSteeringAllowedFor } from './steer-policy.js';
import { getMidTurnInjection } from './steer-registry.js';
import type { SteerRun } from './steer-run.js';
import { buildSteerWrapper, sanitizeSteerText, STEER_NOTE_MAX_CHARS } from './steer-text.js';

// Flood guard only, not a usage cap: the sole rate limiter on the steer path (T-2167).
export const STEER_RATE_PER_MINUTE = 60;
const RATE_WINDOW_MS = 60_000;
const CLIENT_MSG_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
const TURN_ID = /^[0-9a-f-]{36}$/u;

const STATUS: Record<SteerRejectCode, number> = {
  invalid_request: 400, text_empty: 400, not_writable: 403, steer_not_consented: 403,
  steer_unsupported: 409, turn_not_active: 409, starter_unknown: 409, plan_mode: 409, steer_unavailable: 409,
  peer_turn_active: 409, duplicate: 409, turn_aborted: 409, image_rejected: 400, file_rejected: 400,
  text_too_long: 413, attachments_too_long: 413, steer_rate_limited: 429, steer_turn_limit: 429,
  steer_queue_full: 429, internal_error: 500,
};

export type SteerContext = {
  senderUserId: number | null;
  /** Server principal only. A peer-woken run's payer need not own this conversation. */
  interactive?: boolean;
  sessionOwner?: (sessionId: string) => number | null;
  isWritable: (sessionId: string, userId: number) => boolean;
  getSessionProvider: (sessionId: string) => string | null;
  getDisplayName: (userId: number) => string | null;
  /**
   * Server-built image path note (buildChatImageNote) for images already
   * stored by the caller. Appended to the model-facing payload only; never
   * read from the client request.
   */
  imageNote?: string;
  /** Store refs of those same images, shown in the steer bubble (B-1697); never absolute paths. */
  images?: SteerImageRef[];
  /**
   * Lazy resolver for the request's non-image files (B-1931): called only after
   * every admission gate has passed, so a refused steer never touches the disk.
   * Absent while the request carries files → file_rejected (fail closed).
   */
  resolveFiles?: (files: unknown[]) => ResolvedSteerFiles | null;
  now?: () => number;
};

type ResolvedSteerFiles = { note: string; files: SteerFileRef[] };

const recent = new Map<string, number[]>();
const RATE_KEYS_MAX = 10_000;

/** Sliding one-minute window per sender per session; counts only persisted injections. */
function rateLimited(key: string, now: number): boolean {
  const kept = (recent.get(key) ?? []).filter(at => now - at < RATE_WINDOW_MS);
  if (kept.length === 0) recent.delete(key); else recent.set(key, kept);
  return kept.length >= STEER_RATE_PER_MINUTE;
}

/**
 * Records one admission. Bounded memory without ever forgetting a LIVE window:
 * at the cap, keys whose timestamps are all stale are evicted first; only if
 * every key is live is the oldest-inserted key dropped.
 */
function recordRate(key: string, now: number): void {
  recent.set(key, [...(recent.get(key) ?? []), now]);
  if (recent.size <= RATE_KEYS_MAX) return;
  for (const [candidate, stamps] of recent) {
    if (stamps.every(at => now - at >= RATE_WINDOW_MS)) recent.delete(candidate);
  }
  for (const candidate of recent.keys()) {
    if (recent.size <= RATE_KEYS_MAX) break;
    if (candidate !== key) recent.delete(candidate);
  }
}

/** Test seam: record one admission for a key. */
export function __recordSteerRateForTests(key: string, now: number): void {
  recordRate(key, now);
}

/** Test seam: number of tracked rate keys. */
export function __steerRateKeysForTests(): number {
  return recent.size;
}

/** Test seam. */
export function __resetSteerRateLimitForTests(): void {
  recent.clear();
}

type Request = { sessionId: string; turnId: string; clientMsgId: string; text: unknown; autoSteer: boolean };

function readRequest(data: unknown): Request | null {
  const d = (data && typeof data === 'object' ? data : {}) as Record<string, unknown>;
  if (typeof d.sessionId !== 'string' || !d.sessionId || Buffer.byteLength(d.sessionId) > 256
    || (d.autoSteer !== undefined && d.autoSteer !== true)
    || typeof d.turnId !== 'string' || !TURN_ID.test(d.turnId)
    || typeof d.clientMsgId !== 'string' || !CLIENT_MSG_ID.test(d.clientMsgId)) return null;
  return { sessionId: d.sessionId, turnId: d.turnId, clientMsgId: d.clientMsgId, text: d.text, autoSteer: d.autoSteer === true };
}

function reply(req: Partial<Request>, code: SteerRejectCode | null): SessionSteerResult {
  return {
    type: 'session-steer-result',
    sessionId: typeof req.sessionId === 'string' ? req.sessionId : '',
    turnId: typeof req.turnId === 'string' ? req.turnId : '',
    clientMsgId: typeof req.clientMsgId === 'string' ? req.clientMsgId : '',
    ok: code === null,
    status: code === null ? 202 : STATUS[code],
    ...(code === null ? { deliveryStatus: 'queued' as const } : { code, deliveryStatus: 'rejected' as const }),
  };
}

/** What a steer carried, for the audit: counts and bare inbox names, never a path. */
type AuditAttachments = { imageCount: number; fileCount: number; fileNames: string[] };

function auditAttachments(images: unknown, files: unknown): AuditAttachments {
  const fileList = Array.isArray(files) ? files : [];
  const fileNames = fileList.slice(0, STEER_FILES_MAX)
    .map(file => (file && typeof file === 'object' ? (file as Record<string, unknown>).name : undefined))
    .filter(isSteerFileName);
  return { imageCount: Array.isArray(images) ? images.length : 0, fileCount: fileList.length, fileNames };
}

type AuditEntry = {
  sender: number; starter: number | null; mode: string | null; text: string | null;
  result: SteerRejectCode | 'queued'; attachments: AuditAttachments;
};

function audit(req: Request, entry: AuditEntry): void {
  const { sender, starter, mode, text, result, attachments } = entry;
  databaseModule.auditLogDb.recordStrict('session_steer_injection', {
    userId: sender,
    metadata: {
      senderUserId: sender, starterUserId: starter, sessionId: req.sessionId, turnId: req.turnId,
      clientMsgId: req.clientMsgId, permissionMode: mode, result,
      textSha256: text ? createHash('sha256').update(text).digest('hex') : null,
      textLength: text ? text.length : null,
      ...attachments,
    },
  });
}

const presentList = (value: unknown) => value !== undefined && !(Array.isArray(value) && value.length === 0);

function requestField(data: unknown, key: 'images' | 'files'): unknown {
  return data && typeof data === 'object' ? (data as Record<string, unknown>)[key] : undefined;
}

/** The request's files through the lazy resolver; none → an empty note; null → refuse. */
function resolveRequestFiles(data: unknown, ctx: SteerContext): ResolvedSteerFiles | null {
  const files = requestField(data, 'files');
  if (!presentList(files)) return { note: '', files: [] };
  const resolved = Array.isArray(files) && ctx.resolveFiles ? ctx.resolveFiles(files) : null;
  return resolved?.note ? resolved : null;
}

type GateInput = { turnId: string; senderId: number; mode: string | null; rateKey: string; now: number };

/** The run-bound admission gates in their approved order; the first refusal, or null. */
function gateRefusal(run: SteerRun, g: GateInput): SteerRejectCode | null {
  const starter = run.starterUserId;
  if (starter === null) return 'starter_unknown';
  if (g.mode === 'plan') return 'plan_mode';
  const allowed = isSteeringAllowedFor(starter, g.senderId);
  if (!allowed.allowed) return allowed.code;
  if (!run.injectionArmed()) return 'steer_unavailable';
  if (run.turnId !== g.turnId) return 'turn_not_active';
  if (rateLimited(g.rateKey, g.now)) return 'steer_rate_limited';
  return run.precheck();
}

/** Only a human starter, or the proven conversation owner on a peer wake, may wait for their own turn. */
function needsFreshTurn(req: Request, run: SteerRun, ctx: SteerContext, senderId: number): boolean {
  if (!req.autoSteer || ctx.interactive !== true) return false;
  const boundary = run.autoSteerBoundary();
  if (boundary === 'peer_woken') return ctx.sessionOwner?.(req.sessionId) === senderId;
  return boundary === 'hop_limit' && run.starterUserId === senderId;
}

/**
 * Admits one steer request. Order: shape → write access → provider capability
 * → live run → known starter → plan mode → consent (others only) →
 * arming → turn authority → rate limit / turn liveness → files (lazy) → text
 * bounds. Never throws.
 *
 * The starter may steer his own turn: consent (which is about OTHERS) is
 * skipped for him. Another member needs the starter's current consent (else
 * steer_not_consented). Both need only the run's armed injection path. Once
 * admitted, a member's steer changes nothing about tool permissions: the turn
 * runs exactly as the starter's own (ADR-250, superseding ADR-237 D3/D4/D7).
 */
export function handleSessionSteer(data: unknown, ctx: SteerContext): SessionSteerResult {
  const req = readRequest(data);
  const sender = ctx.senderUserId;
  if (!req || !Number.isSafeInteger(sender) || (sender as number) <= 0) {
    return reply((data ?? {}) as Partial<Request>, 'invalid_request');
  }
  const senderId = sender as number;
  try {
    if (!ctx.isWritable(req.sessionId, senderId)) return reply(req, 'not_writable');
    const provider = ctx.getSessionProvider(req.sessionId);
    const adapter = getMidTurnInjection(provider);
    if (!adapter) return reply(req, 'steer_unsupported');
    const run = adapter.findRun(req.sessionId);
    if (!run && adapter.hasUnarmedRun?.(req.sessionId)) return reply(req, 'steer_unavailable');
    if (!run || run.isClosed()) return reply(req, 'turn_not_active');
    const starter = run.starterUserId;
    const mode = run.permissionMode();
    const attachments = auditAttachments(ctx.images, requestField(data, 'files'));
    const record = (result: SteerRejectCode | 'queued', text: string | null) =>
      audit(req, { sender: senderId, starter, mode, text, result, attachments });
    const refuse = (code: SteerRejectCode, text: string | null = null) => {
      record(code, text);
      return reply(req, code);
    };
    const now = (ctx.now ?? Date.now)();
    const rateKey = `${senderId}:${req.sessionId}`;
    const gate = gateRefusal(run, { turnId: req.turnId, senderId, mode, rateKey, now });
    if (gate) return refuse(gate);
    const selfSteer = senderId === starter;
    // A steer carries what a first message of this harness may carry (matrix `input`).
    const input = harnessCapabilitiesOf(provider)?.input;
    if (presentList(requestField(data, 'files')) && input?.files !== true) return refuse('file_rejected');
    if (presentList(ctx.images) && input?.images !== true) return refuse('image_rejected');
    const files = resolveRequestFiles(data, ctx);
    if (!files) return refuse('file_rejected');
    const attachmentNote = (ctx.imageNote ?? '') + files.note;
    const clean = sanitizeSteerText(req.text, { allowEmpty: Boolean(attachmentNote) });
    if (!clean.ok) return refuse(clean.code);
    if (attachmentNote.length > STEER_NOTE_MAX_CHARS) return refuse('attachments_too_long', clean.text);
    const senderName = ctx.getDisplayName(senderId) ?? 'member';
    const wrapped = buildSteerWrapper(senderName, clean.text, selfSteer ? 'owner' : 'member', attachmentNote);
    if (!wrapped) return refuse('text_too_long', clean.text);
    const images = readSteerImageRefs(ctx.images);
    const payloadSha256 = adapter.payloadHash(wrapped, images);
    if (!payloadSha256) return refuse('text_too_long', clean.text);
    if (needsFreshTurn(req, run, ctx, senderId)) {
      // A retry of an already accepted note must never become a second, ordinary turn.
      const receipt = databaseModule.messageCoordinationDb.readDelivery({
        sessionId: req.sessionId, clientMsgId: req.clientMsgId, userId: senderId, provider: provider as string,
      });
      if (receipt) return refuse('duplicate', clean.text);
      const result = refuse('peer_turn_active', clean.text);
      run.markAutoSteerDeferred();
      return result;
    }
    return admit(req, run, { provider: provider as string, senderId, senderName, text: clean.text,
      images, files: readSteerFileRefs(files.files), wrapped, payloadSha256, record, refuse,
      receiptIdentity: adapter.receiptIdentity === true, onPersisted: () => recordRate(rateKey, now) });
  } catch {
    return reply(req, 'internal_error');
  }
}

/**
 * Stores steer images; resolves the model-facing path note and the display refs,
 * or null when any image was rejected.
 */
export type SteerImageStore = (images: unknown[]) => Promise<{ note: string; images: SteerImageRef[] } | null>;

/**
 * Resolves a steer's non-image file refs for a session: the model-facing path
 * note and the display refs, or null when any ref does not resolve.
 */
export type SteerFileResolver = (sessionId: string, files: unknown[]) => { note: string; files: SteerFileRef[] } | null;

/**
 * Audits a steer refused for its images, before admission looked at the run:
 * starter and mode come from the live run when there is one.
 */
function refuseImages(req: Request, ctx: SteerContext, sender: number,
  fields: Record<string, unknown>): SessionSteerResult {
  const code: SteerRejectCode = 'image_rejected';
  const run = getMidTurnInjection(ctx.getSessionProvider(req.sessionId))?.findRun(req.sessionId) ?? null;
  audit(req, {
    sender, starter: run?.starterUserId ?? null, mode: run?.permissionMode() ?? null,
    text: typeof req.text === 'string' ? req.text : null, result: code,
    attachments: auditAttachments(fields.images, fields.files),
  });
  return reply(req, code);
}

/**
 * Admits a steer that may carry images and non-image files. Images are stored
 * only for a well-formed request from a member who may write the session; files
 * are resolved lazily, only once every admission gate has passed (B-1931). A
 * rejected image or file refuses the whole steer (never a silent partial
 * delivery), and files without a resolver are refused (fail closed). Stored
 * images of a steer that admission later refuses stay in the store, as with any
 * uploaded image. Never throws.
 */
export async function handleSessionSteerWithImages(data: unknown, ctx: SteerContext,
  storeImages: SteerImageStore, resolveFiles?: SteerFileResolver): Promise<SessionSteerResult> {
  const fields = (data && typeof data === 'object' ? data : {}) as Record<string, unknown>;
  const { images, files } = fields;
  if (!presentList(images) && !presentList(files)) return handleSessionSteer(data, ctx);
  const req = readRequest(data);
  const sender = ctx.senderUserId;
  if (!req || (images !== undefined && !Array.isArray(images)) || (files !== undefined && !Array.isArray(files))
    || !Number.isSafeInteger(sender) || (sender as number) <= 0) {
    return reply((data ?? {}) as Partial<Request>, 'invalid_request');
  }
  try {
    if (!ctx.isWritable(req.sessionId, sender as number)) return reply(req, 'not_writable');
    let attached: SteerContext = resolveFiles
      ? { ...ctx, resolveFiles: (list) => resolveFiles(req.sessionId, list) }
      : ctx;
    if (presentList(images)) {
      const stored = await storeImages(images as unknown[]);
      if (!stored?.note) return refuseImages(req, ctx, sender as number, fields);
      attached = { ...attached, imageNote: stored.note, images: stored.images };
    }
    return handleSessionSteer(data, attached);
  } catch {
    return reply(req, 'internal_error');
  }
}

type Admission = {
  provider: string; senderId: number; senderName: string; text: string; images: SteerImageRef[];
  files: SteerFileRef[];
  wrapped: string; payloadSha256: string; receiptIdentity: boolean;
  record: (result: SteerRejectCode | 'queued', text: string | null) => void;
  refuse: (code: SteerRejectCode, text?: string | null) => SessionSteerResult;
  onPersisted: () => void;
};

/**
 * Ingress row → audit (strict) → queue. One audit record per request: a
 * duplicate is audited as 'duplicate' only, and a provider the store does not keep
 * as 'steer_unsupported' (B-2022); an audit failure after the row is
 * written marks the row rejected and nothing is queued. The rate window counts
 * persisted injections only.
 */
function admit(req: Request, run: SteerRun, a: Admission): SessionSteerResult {
  const uuid = randomUUID();
  const inserted = databaseModule.messageCoordinationDb.insertSteer({
    clientMsgId: req.clientMsgId, userId: a.senderId, provider: a.provider, sessionId: req.sessionId,
    turnId: req.turnId, text: a.text, uuid, payloadSha256: a.payloadSha256, images: a.images,
    files: a.files, receiptIdentity: a.receiptIdentity,
  });
  if (inserted === 'duplicate') return a.refuse('duplicate', a.text);
  if (inserted === 'provider_unsupported') return a.refuse('steer_unsupported', a.text);
  if (inserted !== 'inserted') return a.refuse('internal_error', a.text);
  a.onPersisted();
  try {
    a.record('queued', a.text);
  } catch {
    databaseModule.messageCoordinationDb.updateSteerStatus(req.clientMsgId, a.senderId, 'rejected');
    return reply(req, 'internal_error');
  }
  const queued = run.enqueue({ clientMsgId: req.clientMsgId, senderUserId: a.senderId,
    senderName: a.senderName, text: a.text, wrapped: a.wrapped, uuid,
    ...(a.images.length > 0 ? { images: a.images } : {}),
    ...(a.files.length > 0 ? { files: a.files } : {}) });
  if (!queued.ok) {
    databaseModule.messageCoordinationDb.updateSteerStatus(req.clientMsgId, a.senderId, 'rejected');
    return a.refuse(queued.code, a.text);
  }
  return reply(req, null);
}
