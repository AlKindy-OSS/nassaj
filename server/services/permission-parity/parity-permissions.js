/**
 * parity-permissions — the member answers every "ask" of a harness that mirrors Claude
 * (dsh: T-2086 S3, ADR-224; OpenCode: ADR-226 §3). One pending table for every harness, so
 * the shared `claude-permission-response` frame settles any of them.
 *
 * Each ask becomes a `permission_request` frame (with the harness `provider`) on the turn's
 * socket and stays open until ONE of:
 *   - the turn owner answers through `resolveParityPermission` (once only);
 *   - the owner's socket closes            → 'offline'  (permission_cancelled); a question
 *     (requestParityQuestion) waits for Claude's listener grace window first, so a tab that
 *     reconnects still finds it (pendingParityPermissions);
 *   - Claude's approval timeout passes     → 'timeout'  (permission_cancelled): 55 s for a
 *     tool, 30 min for an interactive question (parityPermissionTimeoutMs, the same values and
 *     env overrides as claude-sdk.js);
 *   - the run ends / is cancelled / drains → 'cancel'.
 * A settled question never re-opens. Nothing is ever approved without an answer.
 * Card answers (ADR-226 M11, `rejectRewrites`, on unless the caller opts out): an answer
 * carrying `updatedInput` is a reject (a rewritten call is not the call the engine decided);
 * "always allow" (`rememberEntry`) acts as allow-once. Stricter than Claude; documented.
 */
import crypto from 'node:crypto';

import { createNormalizedMessage } from '../../shared/utils.js';
import { watchListenerLoss } from './approval-listener-watch.js';

/** Claude's non-interactive tool approval timeout (claude-sdk.js TOOL_APPROVAL_TIMEOUT_MS). */
export const PARITY_TOOL_APPROVAL_TIMEOUT_MS = 55000;
/** Claude's interactive ceiling (claude-sdk.js INTERACTIVE_APPROVAL_MAX_WAIT_MS). */
export const PARITY_INTERACTIVE_APPROVAL_TIMEOUT_MS = 1800000;

/**
 * The approval timeout Claude would use, with Claude's env overrides.
 * @param {boolean} interactive the question waits for a human answer (AskUserQuestion-like)
 * @param {NodeJS.ProcessEnv} [env]
 */
export function parityPermissionTimeoutMs(interactive, env = process.env) {
  if (interactive) {
    return Number.parseInt(env.CLAUDE_INTERACTIVE_APPROVAL_TIMEOUT_MS ?? '', 10) || PARITY_INTERACTIVE_APPROVAL_TIMEOUT_MS;
  }
  return Number.parseInt(env.CLAUDE_TOOL_APPROVAL_TIMEOUT_MS ?? '', 10) || PARITY_TOOL_APPROVAL_TIMEOUT_MS;
}

/** @typedef {'allow'|'reject'|'offline'|'timeout'|'cancel'} ParitySettlement */

/**
 * @type {Map<string, { runId: string, rejectRewrites: boolean, requireInteractiveOwner: boolean,
 *   card: { requestId: string, provider: string, toolName: string,
 *   ownerUserId: unknown, input: unknown, sessionId: string|null, receivedAt: Date }, settle: (how: ParitySettlement, updatedInput?: unknown) => void }>}
 */
const pending = new Map();

/** Settles 'offline' as soon as the owner's socket is gone; returns the detach function. */
function watchSocketClose(raw, settle) {
  if (raw && typeof raw.readyState === 'number' && raw.readyState !== 1) {
    settle('offline');
    return null;
  }
  const onClose = () => settle('offline');
  raw?.once?.('close', onClose);
  return () => raw?.off?.('close', onClose);
}

/**
 * Opens one prompt; resolves with how it settled and the answer's `updatedInput`.
 * @param {object} ask see requestParityPermission
 * @param {(settle: (how: ParitySettlement) => void) => (() => void) | null} watch starts the listener watch
 * @returns {Promise<{ how: ParitySettlement, updatedInput?: unknown }>}
 */
function openPrompt(ask, watch) {
  const provider = String(ask.provider || 'parity');
  const requireInteractiveOwner = ask.requireInteractiveOwner === true;
  const visibility = requireInteractiveOwner ? { externalIdentity: true, starterUserId: ask.ownerUserId } : {};
  const requestId = `${provider}-perm-${crypto.randomUUID()}`;
  const send = (fields) => {
    try {
      ask.writer?.send?.(createNormalizedMessage({ ...fields, requestId, sessionId: ask.sessionId ?? '', provider }));
    } catch {
      // the socket is gone; the close/timeout path settles the question
    }
  };
  return new Promise((resolve) => {
    let timer = null;
    let detach = null;
    const settle = (how, updatedInput) => {
      if (!pending.has(requestId)) return;
      pending.delete(requestId);
      clearTimeout(timer);
      detach?.();
      if (how !== 'allow' && how !== 'reject') send({ kind: 'permission_cancelled', reason: how });
      resolve(how === 'allow' && updatedInput !== undefined ? { how, updatedInput } : { how });
    };
    pending.set(requestId, { runId: ask.runId, rejectRewrites: ask.rejectRewrites !== false, requireInteractiveOwner, settle,
      card: { ...visibility, requestId, provider, toolName: ask.toolName, ownerUserId: ask.ownerUserId,
        input: ask.input, sessionId: ask.sessionId, receivedAt: new Date() } });
    detach = watch(settle);
    if (!pending.has(requestId)) return;
    timer = setTimeout(() => settle('timeout'), ask.timeoutMs ?? parityPermissionTimeoutMs(ask.interactive === true));
    timer.unref?.();
    send({ kind: 'permission_request', toolName: ask.toolName, input: ask.input, ...visibility });
    ask.onAsked?.(requestId);
  });
}

/**
 * Asks the member; resolves with how the question settled ('allow' only on an owner's approval).
 * @param {{ provider: string, runId: string, ownerUserId: unknown, sessionId: string|null, toolName: string,
 *   input: unknown, writer: any, timeoutMs?: number, interactive?: boolean, rejectRewrites?: boolean, requireInteractiveOwner?: boolean }} ask
 * @returns {Promise<ParitySettlement>}
 */
export async function requestParityPermission(ask) {
  return (await openPrompt(ask, (settle) => watchSocketClose(ask.writer?.ws, settle))).how;
}

/**
 * Asks the member a harness's own question (ADR-275 S12), waiting as Claude waits: the
 * interactive ceiling, and the listener grace window when the socket drops. `updatedInput`
 * carries the answers; `onAsked` gets the request id once the card is out.
 * @param {{ provider: string, runId: string, ownerUserId: unknown, sessionId: string|null, toolName: string,
 *   input: unknown, writer: any, timeoutMs?: number, graceMs?: number, onAsked?: (requestId: string) => void }} ask
 */
export function requestParityQuestion({ graceMs, ...ask }) {
  return openPrompt({ ...ask, interactive: true, rejectRewrites: false },
    (settle) => watchListenerLoss(ask.writer, ask.sessionId, () => settle('offline'), graceMs));
}

/**
 * The member's answer. Only the turn owner may answer (`requesterUserId` is the
 * authenticated socket user; omitted only by in-process callers). Accepts
 * `(requestId, decision)` or one object `{ requestId, ...decision }`. Returns true when
 * this call settled the question, false when it was unknown, settled or foreign.
 * @param {string|{ requestId: string, allow?: boolean, updatedInput?: unknown, requesterUserId?: unknown, requesterAuthKind?: unknown }} requestOrAnswer
 * @param {{ allow?: boolean, updatedInput?: unknown, requesterUserId?: unknown, requesterAuthKind?: unknown }} [decision]
 */
export function resolveParityPermission(requestOrAnswer, decision = {}) {
  const answer = typeof requestOrAnswer === 'object' && requestOrAnswer !== null ? requestOrAnswer : { ...decision, requestId: requestOrAnswer };
  const entry = typeof answer.requestId === 'string' ? pending.get(answer.requestId) : undefined;
  if (!entry) return false;
  // B-2268: an in-process answer with no actor, or a token belonging to the same
  // user, cannot stand in for a human approval from an authenticated chat socket.
  if (entry.requireInteractiveOwner && (answer.requesterUserId == null
    || (answer.requesterAuthKind !== 'session' && answer.requesterAuthKind !== 'device_session'))) return false;
  if (answer.requesterUserId !== undefined && String(answer.requesterUserId) !== String(entry.card.ownerUserId)) {
    console.warn('[parity] refused a permission answer from a non-owner', { requestId: answer.requestId, provider: entry.card.provider });
    return false;
  }
  const rewritten = answer.updatedInput !== undefined && (entry.requireInteractiveOwner || (entry.rejectRewrites && answer.updatedInput !== null));
  entry.settle(answer.allow === true && !rewritten ? 'allow' : 'reject', answer.updatedInput);
  return true;
}

/** True while `requestId` waits for an answer. */
export function isParityPermissionPending(requestId) {
  return pending.has(requestId);
}

/**
 * The open prompts of a session, as a reconnecting tab needs them (the shape of claude-sdk.js
 * getPendingApprovalsForSession); every session's without an id.
 * @param {string} [sessionId]
 */
export function pendingParityPermissions(sessionId) {
  const cards = [...pending.values()].map((entry) => entry.card);
  return sessionId === undefined ? cards : cards.filter((card) => card.sessionId === sessionId);
}

/** Cancels every question of one run (turn ended, cancelled or killed). */
export function cancelParityPermissionsForRun(runId) {
  for (const entry of [...pending.values()]) if (entry.runId === runId) entry.settle('cancel');
}

/** Cancels every pending question (drain/shutdown). Returns how many were open. */
export function cancelAllParityPermissions() {
  const open = [...pending.values()];
  for (const entry of open) entry.settle('cancel');
  return open.length;
}
