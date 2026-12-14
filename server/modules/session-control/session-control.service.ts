/**
 * ADR-254 (T-2209) — stop, close or reopen sessions on the requesting user's
 * explicit request, from inside one of their Claude runs.
 *
 * Pure over injected gates (composition root: server/index.js). Order of checks:
 * input grammar (whole batch) → server-held user → turn origin → principal still
 * current (once per batch) → per target: write gate, self rule, effect. A target
 * the user cannot write answers `not_found`, exactly like an unknown id, so the
 * tool is never an existence oracle. One audit row per target.
 */

import { createHash } from 'node:crypto';

import { isSessionId } from '@/shared/session-id.js';

import {
  SESSION_CONTROL_ACTIONS,
  SESSION_CONTROL_MAX_IDS,
  SESSION_CONTROL_REASON_MAX,
  type BatchRefusalCode,
  type SessionControlAction,
  type SessionControlResult,
  type StopOutcome,
  type TargetResult,
} from './session-control.contract.js';

/** What the run gives the tool: identity from the spawn, never from model input. */
export type SessionControlRun = {
  /** The server-held ws.userId of the run's starter. */
  userId: number | null;
  /** The run's authenticated principal (revocation fence). */
  principal: unknown;
  /** The run's own session id, read at call time (a new chat learns it at init). */
  liveSessionId: () => string | null;
  /** Non-null when this turn did not come from the user (see the origin guard). */
  originDenial: () => 'hop_denied' | 'origin_denied' | null;
};

export type SessionControlDependencies = {
  /** Session read+write gates of the user (both must pass). */
  canWrite: (sessionId: string, userId: number) => boolean;
  isPrincipalCurrent: (principal: unknown, userId: number) => boolean;
  stopTurn: (sessionId: string, userId: number) => Promise<StopOutcome>;
  isClosed: (sessionId: string) => boolean;
  closeSession: (sessionId: string, userId: number) => void;
  reopenSession: (sessionId: string) => void;
  getProvider: (sessionId: string) => string | null;
  notifyChanged: (sessionId: string, provider: string | null) => void;
  audit: (userId: number, metadata: Record<string, unknown>) => void;
};

type ParsedInput = { sessionIds: string[]; action: SessionControlAction; reason: string | null };

type Context = { userId: number; selfId: string | null; deps: SessionControlDependencies };

const refusal = (code: BatchRefusalCode, message: string): SessionControlResult => ({ ok: false, code, message });

/** Validates the raw tool input; any malformed id rejects the whole batch. */
export function parseSessionControlInput(raw: unknown): ParsedInput | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const input = raw as Record<string, unknown>;
  const ids = input.session_ids;
  if (!Array.isArray(ids) || ids.length < 1 || ids.length > SESSION_CONTROL_MAX_IDS) return null;
  if (!ids.every(isSessionId)) return null;
  if (!SESSION_CONTROL_ACTIONS.includes(input.action as SessionControlAction)) return null;
  const reason = input.reason;
  if (reason !== undefined && (typeof reason !== 'string' || reason.length > SESSION_CONTROL_REASON_MAX)) return null;
  return {
    sessionIds: [...new Set(ids as string[])],
    action: input.action as SessionControlAction,
    reason: typeof reason === 'string' && reason ? reason : null,
  };
}

const validUserId = (userId: unknown): userId is number => Number.isSafeInteger(userId) && (userId as number) > 0;

function notify(ctx: Context, sessionId: string): void {
  try {
    ctx.deps.notifyChanged(sessionId, ctx.deps.getProvider(sessionId));
  } catch { /* a missed refresh never undoes the change */ }
}

function closeOne(ctx: Context, id: string): TargetResult {
  if (ctx.deps.isClosed(id)) return { id, ok: true, closed: true, code: 'already_closed' };
  ctx.deps.closeSession(id, ctx.userId);
  notify(ctx, id);
  return { id, ok: true, closed: true };
}

function reopenOne(ctx: Context, id: string): TargetResult {
  if (!ctx.deps.isClosed(id)) return { id, ok: true, closed: false, code: 'already_open' };
  ctx.deps.reopenSession(id);
  notify(ctx, id);
  return { id, ok: true, closed: false };
}

async function stopOne(ctx: Context, id: string): Promise<TargetResult> {
  const outcome = await ctx.deps.stopTurn(id, ctx.userId);
  if (outcome.stopped) return { id, ok: true, stopped: true };
  if (outcome.code === 'not_running') return { id, ok: true, stopped: false, code: 'not_running' };
  return { id, ok: false, stopped: false, code: outcome.code };
}

async function stopAndCloseOne(ctx: Context, id: string): Promise<TargetResult> {
  const outcome = await ctx.deps.stopTurn(id, ctx.userId);
  if (!outcome.stopped && outcome.code !== 'not_running') {
    return { id, ok: false, stopped: false, closed: false, code: 'stop_failed', detail: outcome.code };
  }
  const closed = closeOne(ctx, id);
  return { ...closed, stopped: outcome.stopped };
}

async function controlOne(ctx: Context, id: string, action: SessionControlAction): Promise<TargetResult> {
  try {
    if (!ctx.deps.canWrite(id, ctx.userId)) return { id, ok: false, code: 'not_found' };
    const self = ctx.selfId !== null && id === ctx.selfId;
    if (self && (action === 'stop' || action === 'stop_and_close')) return { id, ok: false, code: 'self_target' };
    if (action === 'stop') return await stopOne(ctx, id);
    if (action === 'stop_and_close') return await stopAndCloseOne(ctx, id);
    return action === 'close' ? closeOne(ctx, id) : reopenOne(ctx, id);
  } catch {
    return { id, ok: false, code: 'internal_error' };
  }
}

/**
 * qa C1: the reason is model-written free text, so the audit row keeps only its
 * SHA-256 and length (audit-log.ts: no PII or tokens; as session_steer_injection).
 */
function reasonFingerprint(reason: string | null): { reason_sha256: string | null; reason_length: number | null } {
  if (!reason) return { reason_sha256: null, reason_length: null };
  return { reason_sha256: createHash('sha256').update(reason).digest('hex'), reason_length: reason.length };
}

function auditTarget(ctx: Context, input: ParsedInput, id: string, result: string): void {
  try {
    ctx.deps.audit(ctx.userId, {
      action: input.action, session_id: id, via_session_id: ctx.selfId, ...reasonFingerprint(input.reason), result,
    });
  } catch { /* auditLogDb.record already swallows; never fail the action on it */ }
}

/** The audit `result` of a target: its code, else `ok`. */
const resultLabel = (target: TargetResult): string => target.code ?? (target.ok ? 'ok' : 'failed');

function readSelfId(run: SessionControlRun): string | null {
  try {
    const id = run.liveSessionId();
    return typeof id === 'string' && id ? id : null;
  } catch {
    return null;
  }
}

/**
 * Runs one `control_sessions` call. Batch refusals touch no target; otherwise
 * each target is gated and applied independently, in input order.
 */
export async function controlSessions(
  raw: unknown,
  run: SessionControlRun,
  deps: SessionControlDependencies,
): Promise<SessionControlResult> {
  const input = parseSessionControlInput(raw);
  if (!input) {
    return refusal('invalid_input', `session_ids must hold 1-${SESSION_CONTROL_MAX_IDS} valid session ids; `
      + `action must be one of ${SESSION_CONTROL_ACTIONS.join(', ')}; reason at most ${SESSION_CONTROL_REASON_MAX} chars.`);
  }
  if (!validUserId(run.userId)) return refusal('unauthenticated', 'This run has no signed-in user.');
  const ctx: Context = { userId: run.userId, selfId: readSelfId(run), deps };
  let origin: 'hop_denied' | 'origin_denied' | null;
  try { origin = run.originDenial(); } catch { origin = 'origin_denied'; }
  if (origin) {
    for (const id of input.sessionIds) auditTarget(ctx, input, id, origin);
    return refusal(origin, 'Session control is only available in a turn the user started in this conversation.');
  }
  let current = false;
  try { current = deps.isPrincipalCurrent(run.principal, run.userId); } catch { current = false; }
  if (!current) return refusal('identity_changed', 'The signed-in identity of this run is no longer current.');
  const results: TargetResult[] = [];
  for (const id of input.sessionIds) {
    const target = await controlOne(ctx, id, input.action);
    auditTarget(ctx, input, id, resultLabel(target));
    results.push(target);
  }
  return { ok: true, action: input.action, results };
}
