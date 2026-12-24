/**
 * pendingModelStamp.ts — B-1483 one-shot handoff, mirroring
 * engineProviderSession.ts's PENDING slot (T-915) for the same class of bug.
 *
 * ## The problem it solves
 * Picking a Claude model BEFORE any session exists (the composer's model
 * picker with no `sessionId` yet) only ever writes the client-local
 * provider-wide default (`setStoredProviderModel` → `claudeModel` React state
 * + `localStorage['claude-model']`). Nothing is persisted server-side for the
 * SESSION that is about to be created — there is no session id yet to POST
 * `/api/providers/claude/sessions/:id/active-model` against.
 *
 * When `session_created` later fires, `useSessionActiveModel`'s Effect-1
 * (useSessionActiveModel.ts) sees the sessionId go from null → real and
 * re-fetches `GET .../active-model` for display. The server has no override
 * on record for a session that is milliseconds old, so it answers with its
 * own provider-current default — NOT the model the user just picked — and the
 * picker display flips from "haiku" to "default" a moment after creation
 * (B-1483). The frame actually SENT to start the turn is unaffected (it reads
 * `claudeModel` directly, untouched by this race); this is a display-only bug.
 *
 * Bind Claude's pending pick to the confirmed id in session_created.
 * Navigation alone cannot identify the chat created by this send.
 */

const PENDING_MODEL_STAMP_KEY = '__nassaj_pending_model_stamp';

/** T-2274: Antigravity has a slot of its own, so its stamp may wait without another harness reading it. */
const slotOf = (provider?: 'antigravity') => (
  provider ? `${PENDING_MODEL_STAMP_KEY}:${provider}` : PENDING_MODEL_STAMP_KEY
);

/**
 * Records the model about to be sent in a brand-new claude-command
 * (resume=false). Must be called just before dispatch, exactly like
 * writePendingEngineStamp, so useSessionActiveModel can consume it instead of
 * racing the server's GET for a session that was just minted.
 */
export function writePendingModelStamp(model: string | null | undefined, provider?: 'antigravity'): void {
  if (!provider) sessionStorage.removeItem(CLAUDE_TARGET);
  const trimmed = typeof model === 'string' ? model.trim() : '';
  if (trimmed) {
    sessionStorage.setItem(slotOf(provider), trimmed);
  } else {
    sessionStorage.removeItem(slotOf(provider));
  }
}

/**
 * Reads and immediately clears the pending model stamp (one-shot, like
 * consumePendingEngineStamp). Returns null when nothing was written — the
 * normal case when opening an existing session rather than starting a new one.
 */
export function consumePendingModelStamp(provider?: 'antigravity'): string | null {
  const val = sessionStorage.getItem(slotOf(provider));
  sessionStorage.removeItem(slotOf(provider));
  return val && val.trim() ? val.trim() : null;
}

const CLAUDE_TARGET = `${PENDING_MODEL_STAMP_KEY}:target`;

/** Called only after the realtime handler accepts this tab's new Claude session. */
export function bindPendingClaudeModel(sessionId: string): void {
  if (sessionStorage.getItem(PENDING_MODEL_STAMP_KEY)) sessionStorage.setItem(CLAUDE_TARGET, sessionId);
}

/** A saved chat opened while creation is pending must read its own persisted model. */
export function consumeCreatedClaudeModel(sessionId: string): string | null {
  if (sessionStorage.getItem(CLAUDE_TARGET) !== sessionId) return null;
  sessionStorage.removeItem(CLAUDE_TARGET);
  return consumePendingModelStamp();
}
