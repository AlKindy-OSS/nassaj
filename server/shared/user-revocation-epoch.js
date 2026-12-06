/**
 * B-1327 (qa M2): closes the pre-registration window of administrative
 * revocation. A run is visible to revocation only once it registers (monitor
 * registration needs a session id; supervised runs bind on onSession), so a
 * turn launched just before an account is disabled could register afterwards
 * and survive. Every writer is stamped with a logical epoch when created;
 * revocation advances the epoch per user. A registration whose writer predates
 * its user's latest revocation is handed to the bound late-run handler, which
 * aborts it with the same typed reason.
 *
 * Process-local on purpose: runs and writers are process-local too. Unstamped
 * objects (ad-hoc test doubles) are never judged revoked.
 */

import { WRITER_TARGET, unwrapWriter } from './writer-target.js';

let clock = 0;
const writerEpochs = new WeakMap();
/** String(userId) → { epoch, reason } of that user's latest revocation. */
const revocations = new Map();
let lateRunHandler = null;
/** Run tokens whose late abort is already scheduled (B-1826c: one stop per run). */
const scheduledLateAborts = new WeakSet();

/**
 * Hands `run` to the late-run handler on the next turn of the event loop, once
 * per run token: a re-registration of the same run (setPid, writer refresh)
 * before or after the stop must not send a second stop frame.
 *
 * The token is marked when the abort is SCHEDULED, not when it lands. That is
 * safe because the handler (abortLateRevokedRun) skips a token only when it is
 * no longer the current registration, and a token never becomes current again:
 * a new registration mints a new token, which is judged afresh.
 */
function scheduleLateAbort(handler, run, reason) {
  const token = run.token;
  if (token && typeof token === 'object') {
    if (scheduledLateAborts.has(token)) return;
    scheduledLateAborts.add(token);
  }
  setImmediate(() => handler({ ...run, reason }));
}

/**
 * Records the creation epoch of a transport writer. Call from every writer
 * constructor (or factory) whose runs may be revoked. Returns the writer.
 * @template T
 * @param {T} writer
 * @returns {T}
 */
export function stampWriterEpoch(writer) {
  if (writer && typeof writer === 'object') writerEpochs.set(writer, clock);
  return writer;
}

/**
 * Marks every writer of `userId` created so far as revoked for `reason`.
 * @param {number|string} userId
 * @param {string} reason typed revocation reason (account_disabled, …)
 */
export function recordUserRevocation(userId, reason) {
  if (userId === null || userId === undefined || String(userId) === '') return;
  clock += 1;
  revocations.set(String(userId), { epoch: clock, reason });
}

/**
 * The revocation reason that applies to `writer` (seen through any proxy), or
 * null when its user was not revoked after the writer was created.
 * @param {unknown} writer
 * @returns {string|null}
 */
export function revocationReasonForWriter(writer) {
  const raw = unwrapWriter(writer);
  if (!raw || typeof raw !== 'object') return null;
  const born = writerEpochs.get(raw);
  const userId = raw.userId;
  if (born === undefined || userId === null || userId === undefined || String(userId) === '') return null;
  const revoked = revocations.get(String(userId));
  return revoked && born < revoked.epoch ? revoked.reason : null;
}

/**
 * Binds the handler that aborts a run registered after its user's revocation.
 * Returns an unbind that only removes this handler.
 * @param {(run: { sessionId: string, provider: string, token: unknown, writer: unknown, reason: string }) => void} handler
 * @returns {() => void}
 */
export function bindLateRevokedRunHandler(handler) {
  lateRunHandler = handler;
  return () => {
    if (lateRunHandler === handler) lateRunHandler = null;
  };
}

/**
 * Called by every registration point. When the writer predates its user's
 * revocation, schedules the abort on the next turn of the event loop (after
 * the provider finished wiring its own session map) and returns true.
 * @param {{ sessionId: string, provider: string, token: unknown, writer: unknown }} run
 * @returns {boolean}
 */
export function abortIfWriterRevoked(run) {
  const reason = revocationReasonForWriter(run?.writer);
  const handler = lateRunHandler;
  if (!reason || !handler || !run?.sessionId) return false;
  scheduleLateAbort(handler, run, reason);
  return true;
}

/** ADR-233 (T-2123, qa HIGH-2): typed reason of a run that lost project access before registering. */
export const PROJECT_ACCESS_REVOKED = 'project_access_revoked';
let lateProjectAccessCheck = null;
/** Per-run writer → logical project path the turn was admitted for (B-1826b). */
const admittedProjectPaths = new WeakMap();

/**
 * Records the logical project path a turn was admitted for on its per-run
 * writer, so a late registration that knows neither a session row nor a cwd is
 * still judged (B-1826b). Never call it with a shared socket writer: every run
 * on that socket would inherit the path.
 * @param {unknown} writer per-run writer (a wrapper, not the socket writer)
 * @param {string|null|undefined} projectPath
 */
export function recordAdmittedProjectPath(writer, projectPath) {
  if (!writer || typeof writer !== 'object' || typeof projectPath !== 'string' || projectPath.trim() === '') return;
  admittedProjectPaths.set(writer, projectPath);
}

/** The admitted path recorded on `writer` or on any writer it wraps, or null. */
function admittedProjectPathFor(writer) {
  let current = writer;
  for (let depth = 0; depth < 32 && current && typeof current === 'object'; depth += 1) {
    const recorded = admittedProjectPaths.get(current);
    if (recorded) return recorded;
    const inner = current[WRITER_TARGET];
    if (!inner || inner === current) return null;
    current = inner;
  }
  return null;
}

/**
 * Binds the predicate that tells whether a registering run's launcher has lost
 * the project it runs in (e.g. a turn admitted under visibility 'all' that
 * registers after the owner switched to 'members'). Returns an unbind that
 * only removes this check.
 * @param {(run: { userId: unknown, sessionId: string, projectPath: string|null,
 *   admittedProjectPath: string|null }) => boolean} check
 * @returns {() => void}
 */
export function bindLateProjectAccessCheck(check) {
  lateProjectAccessCheck = check;
  return () => {
    if (lateProjectAccessCheck === check) lateProjectAccessCheck = null;
  };
}

/**
 * Called by every registration point after abortIfWriterRevoked. When the bound
 * check says the launcher lost access, the run is handed to the same late-run
 * handler with reason `project_access_revoked`. A throwing check fails closed.
 * @param {{ sessionId: string, provider: string, token: unknown, writer: unknown }} run
 * @param {string|null|undefined} projectPath working directory the run registered with
 * @returns {boolean}
 */
export function abortIfProjectAccessLost(run, projectPath) {
  const handler = lateRunHandler;
  const check = lateProjectAccessCheck;
  if (!handler || !check || !run?.sessionId) return false;
  const userId = unwrapWriter(run.writer)?.userId ?? null;
  let lost;
  try {
    lost = check({
      userId,
      sessionId: run.sessionId,
      projectPath: projectPath ?? null,
      admittedProjectPath: admittedProjectPathFor(run.writer),
    }) === true;
  } catch {
    lost = true;
  }
  if (!lost) return false;
  scheduleLateAbort(handler, run, PROJECT_ACCESS_REVOKED);
  return true;
}
