/**
 * ADR-253 (T-2195): the `replaceJobId` branch of `POST /api/system/update/jobs`
 * and the `replaceable` field of the job payloads.
 *
 * Contract (shared with the client):
 *   body  { expectedVersion, replaceJobId, consent: { version: expectedVersion },
 *           activateWhenIdle?: true, deferUntilIdle?: boolean }   + Idempotency-Key header
 *         (consent is mandatory; it is the owner's consent for the NEW version,
 *          so the new job always carries auto_activate = 1)
 *   202   { jobId, state, statusUrl, reused, retryAfterMs, replacedJobId }
 *         (also on an idempotent replay of the same key: reused = true)
 *   400   invalid_replace_job_id | update_consent_required
 *   404   update_job_not_found            (missing, or another owner's job)
 *   409   idempotency_mismatch | update_consent_mismatch
 *         | update_replace_target_not_active (the id is not the owner's active job)
 *         | update_target_not_newer        (expectedVersion ≤ the old job's version)
 *         | update_target_not_latest { latestVersion | reason: 'discovery_unavailable' }
 *         | update_not_replaceable { reason } (see REPLACE_BLOCKED_REASONS)
 *         | update_in_progress
 *   503   schema-group / capability refusals as for a normal start
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const reply = (status, body) => ({ status, body });
const refuse = (status, code, extra = {}) => reply(status, { success: false, code, ...extra });
const accepted = (job, reused, replacedJobId) => reply(202, {
    jobId: job.id, state: job.state, statusUrl: `/api/system/update/jobs/${encodeURIComponent(job.id)}`,
    reused, retryAfterMs: 1000, replacedJobId,
});

/**
 * The `replaceable` field every job payload publishes (F3): whether the dialog
 * may offer "update to <latestVersion>" instead of continuing the pending job.
 *
 * @param {{ ok: boolean, reason?: string, latestVersion: string | null } | null} evaluation
 */
export function replaceFields(evaluation) {
    const ok = evaluation?.ok === true;
    return {
        replaceable: ok ? { ok: true } : { ok: false, reason: evaluation?.reason ?? 'latest_unknown' },
        latestVersion: evaluation?.latestVersion ?? null,
    };
}

/**
 * Serve a replacement request. Order: syntax → idempotent replay (first, so a
 * replay never supersedes twice) → consent → latest release (F1) → replace.
 *
 * @param {object} request
 * @param {number} request.ownerId
 * @param {unknown} request.replaceJobId
 * @param {string} request.expectedVersion already validated as a release version
 * @param {unknown} request.consentVersion
 * @param {string} request.strategy
 * @param {boolean} request.deferUntilIdle
 * @param {string} request.idempotencyKeyHash
 * @param {(input: object) => object} request.create the normal start's create path (defer logic included)
 * @param {object} deps
 * @param {ReturnType<import('../services/update-job-replace.js').createUpdateJobReplacer>} deps.replacer
 * @param {(() => Promise<{ release: { version: string } }>) | null} deps.discoverLatest
 * @param {(ownerId: number, version: string, strategy: string, autoActivate: boolean,
 *   deferUntilIdle: boolean, replaceJobId: string) => string} deps.fingerprint
 * @param {() => string} deps.newId
 * @returns {Promise<{ status: number, body: object }>}
 */
export async function replaceUpdateJob(request, { replacer, discoverLatest, fingerprint, newId }) {
    const { ownerId, replaceJobId, expectedVersion, strategy, deferUntilIdle, idempotencyKeyHash } = request;
    if (typeof replaceJobId !== 'string' || !UUID.test(replaceJobId)) return refuse(400, 'invalid_replace_job_id');
    const requestFingerprint = fingerprint(ownerId, expectedVersion, strategy, true, deferUntilIdle, replaceJobId);
    const replay = replacer.findReplay({ ownerId, idempotencyKeyHash, requestFingerprint });
    if (replay) return replay.mismatch ? refuse(409, 'idempotency_mismatch') : accepted(replay.job, true, replaceJobId);
    if (typeof request.consentVersion !== 'string' || !request.consentVersion) return refuse(400, 'update_consent_required');
    if (request.consentVersion !== expectedVersion) return refuse(409, 'update_consent_mismatch');
    let latestVersion = null;
    try { latestVersion = typeof discoverLatest === 'function' ? (await discoverLatest())?.release?.version ?? null : null; } catch {
        latestVersion = null;
    }
    if (!latestVersion) return refuse(409, 'update_target_not_latest', { reason: 'discovery_unavailable' });
    if (latestVersion !== expectedVersion) return refuse(409, 'update_target_not_latest', { latestVersion });
    const jobInput = { id: newId(), ownerId, expectedVersion, strategy, autoActivate: true, idempotencyKeyHash, requestFingerprint };
    const result = replacer.replace({ ownerId, replaceJobId, expectedVersion, jobInput, create: request.create });
    switch (result.outcome) {
    case 'replaced': return accepted(result.job, false, replaceJobId);
    case 'replayed': return result.mismatch ? refuse(409, 'idempotency_mismatch') : accepted(result.job, true, replaceJobId);
    case 'not_found': return refuse(404, 'update_job_not_found');
    case 'not_active': return refuse(409, 'update_replace_target_not_active');
    case 'not_newer': return refuse(409, 'update_target_not_newer');
    case 'blocked': return refuse(409, 'update_not_replaceable', { reason: result.reason });
    default: return refuse(409, 'update_in_progress');
    }
}
