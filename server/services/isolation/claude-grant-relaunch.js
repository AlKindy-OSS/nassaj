/**
 * claude-grant-relaunch — a grant turn refused for its credential (ADR-248 Decision 7).
 *
 * A grantee's process carries only the grantor's ACCESS token (no refresh token, F1),
 * so a token that dies mid-turn cannot be renewed inside that process. The CLI then
 * reports an authentication failure (HTTP 401). Nassaj relaunches the session ONCE
 * with a freshly obtained bearer (forced refresh under the CLI locks) and resumes it,
 * with a clear notice. A second refusal stops with a second notice. Turns longer than
 * a token's life (F13: max 10.3 h) depend on this path.
 *
 * The relaunch is a new launch: when the first run was admitted by the permission
 * gateway, the relaunch must be admitted again (`reauthorize`); without that it does
 * not run and the stop notice is shown.
 */

export const GRANT_RELAUNCH_NOTICE_CODE = 'grant_credential_relaunched';
export const GRANT_RELAUNCH_NOTICE_AR = 'انتهت صلاحية اعتماد المنحة أثناء الدور، فأُعيد تشغيله تلقائياً واستُكمل من حيث توقف.';
export const GRANT_STOP_NOTICE_CODE = 'grant_credential_unrenewable';
export const GRANT_STOP_NOTICE_AR = 'تعذّر تجديد اعتماد المنحة؛ اطلب من صاحبها إعادة الربط أو اختر اعتمادك.';

/**
 * The resume message of the relaunch. Sent as a SYNTHETIC message (isSynthetic, no
 * human origin, qa r1 M1), so it is never recorded as something the member wrote.
 */
export const GRANT_RESUME_PROMPT = 'Continue only the unfinished part of the last request; do not redo completed actions.';

/**
 * True when one streamed SDK message says Anthropic refused the run's credential.
 * @param {unknown} message
 * @returns {boolean}
 */
export function isGrantAuthRejection(message) {
  if (!message || typeof message !== 'object') return false;
  const m = /** @type {{ type?: string, error?: unknown, api_error_status?: unknown }} */ (message);
  if (m.type === 'assistant' && m.error === 'authentication_failed') return true;
  return m.type === 'result' && m.api_error_status === 401;
}

/**
 * @typedef {{ grantAuthExpired?: boolean, sessionId?: string|null } & Record<string, unknown>} RunResult
 */

/**
 * Applies the one-relaunch rule to a finished run.
 * @param {RunResult|undefined} first the run's result
 * @param {{ relaunch: (sessionId: string, started: () => void) => Promise<RunResult|null>,
 *   notify: (code: string, text: string, level: 'info'|'error', sessionId: string|null) => void }} io
 *   `relaunch` calls `started` once the relaunch really starts (reserved and admitted),
 *   and resolves `{ skipped: true }` when another run took the session first, or null
 *   when it could not start (not re-admitted)
 * @returns {Promise<RunResult|undefined>}
 */
export async function applyGrantRelaunch(first, io) {
  if (!first?.grantAuthExpired) return first;
  const sessionId = typeof first.sessionId === 'string' && first.sessionId ? first.sessionId : null;
  if (!sessionId) {
    io.notify(GRANT_STOP_NOTICE_CODE, GRANT_STOP_NOTICE_AR, 'error', null);
    return first;
  }
  let started = false;
  const second = await io.relaunch(sessionId, () => {
    started = true;
    io.notify(GRANT_RELAUNCH_NOTICE_CODE, GRANT_RELAUNCH_NOTICE_AR, 'info', sessionId);
  });
  // Another run took the session first: it starts with a fresh bearer of its own.
  if (second?.skipped) return first;
  if (!started || !second || second.grantAuthExpired) {
    io.notify(GRANT_STOP_NOTICE_CODE, GRANT_STOP_NOTICE_AR, 'error', sessionId);
  }
  return second ?? first;
}
