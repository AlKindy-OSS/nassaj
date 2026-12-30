/**
 * ADR-253 (T-2195): the owner replaces a stale pending update job with the
 * newest release in one click. There is no silent retarget (ADR-159 consent is
 * per version): the old job is settled as terminal `superseded` and a NEW job
 * is created for the new version, carrying the owner's fresh consent. Both
 * writes, the old job's receipt, its command-board rows and the lease release
 * share one database transaction with a CAS on (state, progress_seq), so a
 * failure to create the new job leaves the old one exactly as it was.
 *
 * Replaceable (narrower than abandon, ADR-253 F7):
 *   - `awaiting_sessions` (no worker, no lease, no gate effect yet);
 *   - `restart_queued` only when the abandoner's fail-closed probes find
 *     nothing in flight (blockedReason === null) AND no bound restart row was
 *     already claimed for execution.
 * Every worker state (accepted..candidate_sealed) and every activation state
 * (activating, runtime_verifying, rollback_pending) is refused.
 */

export const UPDATE_SUPERSEDED_BY_NEWER_RELEASE = 'update_superseded_by_newer_release';
const SUPERSEDED_MESSAGE = 'The owner replaced this update with a newer release; nothing was activated.';
export const REPLACE_BLOCKED_REASONS = Object.freeze([
    'latest_unknown', 'not_newer', 'terminal', 'activation_started', 'worker_running',
    'in_flight_restart', 'gate_closed', 'head_moved_unverified', 'restart_claimed', 'changed',
]);

const TERMINAL_STATES = new Set(['activated', 'rolled_back', 'failed', 'superseded', 'manual_recovery_required', 'cancelled']);
const ACTIVATION_STATES = new Set(['activating', 'runtime_verifying', 'rollback_pending']);

/** Thrown inside the transaction to roll the supersede back when the new job was not created. */
class ReplaceRollback extends Error {
    constructor(result) { super('update_replace_rolled_back'); this.result = result; }
}

/**
 * Build the replacer. Every dependency is injected so the route and tests share it.
 *
 * @param {object} deps
 * @param {object} deps.jobs sourceUpdateJobsDb (getForOwner, getActiveForOwner, getByIdempotencyKey, abandonByOwner, listRuntimeReferences)
 * @param {object} deps.actions pendingServerActionsDb (listOpenForSourceUpdateJob, failExecutingAttempt, supersedeQueued)
 * @param {{ record(action: string, details: object): void }} deps.audit
 * @param {(fn: () => any) => any} deps.transact runs fn in one database transaction
 * @param {ReturnType<import('./update-job-abandon.js').createUpdateJobAbandoner>} deps.abandoner
 * @param {(fromRows: string, code: string, actions: object) => number} deps.settleRows settleSourceUpdateJobRows
 * @param {(a: string, b: string) => number} deps.compareVersions compareNassajReleaseVersions
 * @param {((context: object) => unknown) | null} [deps.afterTerminal] the runtime orchestrator hook, when one exists
 * @param {(message: string) => void} [deps.warn]
 */
export function createUpdateJobReplacer({
    jobs, actions, audit, transact, abandoner, settleRows, compareVersions, afterTerminal = null,
    warn = (message) => console.warn(message),
}) {
    const restartClaimed = (jobId) => actions.listOpenForSourceUpdateJob(jobId).some((row) => row.status === 'executing');

    /** Why this job's STATE forbids replacement now, or null. Reads only. */
    const stateBlockedReason = (job) => {
        if (TERMINAL_STATES.has(job.state)) return 'terminal';
        if (ACTIVATION_STATES.has(job.state)) return 'activation_started';
        if (job.state === 'awaiting_sessions') return null;
        if (job.state !== 'restart_queued') return 'worker_running';
        // Same conditions as abandon, never a shortcut of them (no in-flight
        // restart, gate open, runtime pre-update, no live worker or effect).
        const reason = abandoner.blockedReason(job);
        if (reason) return reason;
        return restartClaimed(job.id) ? 'restart_claimed' : null;
    };

    /**
     * Whether the dialog may offer "update to <latest>" for this job (F3).
     *
     * @param {object | null} job
     * @param {string | null} latestVersion the node's last discovered latest release
     * @returns {{ ok: boolean, reason?: string, latestVersion: string | null }}
     */
    const evaluate = (job, latestVersion) => {
        const latest = typeof latestVersion === 'string' && latestVersion ? latestVersion : null;
        if (!job) return { ok: false, reason: 'terminal', latestVersion: latest };
        if (!latest) return { ok: false, reason: 'latest_unknown', latestVersion: null };
        let newer = false;
        try { newer = compareVersions(latest, job.expected_version) > 0; } catch { newer = false; }
        if (!newer) return { ok: false, reason: 'not_newer', latestVersion: latest };
        let reason;
        try { reason = stateBlockedReason(job); } catch { reason = 'in_flight_restart'; }
        return reason ? { ok: false, reason, latestVersion: latest } : { ok: true, latestVersion: latest };
    };

    /** A request already served under this idempotency key (checked before anything else). */
    const findReplay = ({ ownerId, idempotencyKeyHash, requestFingerprint }) => {
        const job = jobs.getByIdempotencyKey(ownerId, idempotencyKeyHash);
        return job ? { job, mismatch: job.request_fingerprint !== requestFingerprint } : null;
    };

    /** The supersede + create, all-or-nothing. Runs inside `transact`. */
    const supersedeAndCreate = (old, { ownerId, expectedVersion, jobInput, create }) => {
        // Re-read under the writer lock: an idempotent replay may have won the race.
        const replay = findReplay({ ownerId, ...jobInput });
        if (replay) return { outcome: 'replayed', ...replay };
        if (old.state === 'restart_queued') {
            if (abandoner.workerOrEffectLive(old)) return { outcome: 'blocked', reason: 'in_flight_restart' };
            if (restartClaimed(old.id)) return { outcome: 'blocked', reason: 'restart_claimed' };
        }
        const settled = jobs.abandonByOwner({
            jobId: old.id, ownerId, expectedState: old.state, expectedProgressSeq: Number(old.progress_seq),
            terminalState: 'superseded', code: UPDATE_SUPERSEDED_BY_NEWER_RELEASE, message: SUPERSEDED_MESSAGE,
            facts: {
                code: UPDATE_SUPERSEDED_BY_NEWER_RELEASE, supersededPhase: old.state, intervention: 'human', actorId: ownerId,
                fromVersion: old.expected_version, toVersion: expectedVersion, supersededByJobId: jobInput.id,
            },
        });
        if (settled.outcome !== 'abandoned') {
            return { outcome: 'blocked', reason: settled.outcome === 'terminal' || settled.outcome === 'already' ? 'terminal' : 'changed' };
        }
        const rows = settleRows(old.id, UPDATE_SUPERSEDED_BY_NEWER_RELEASE, actions);
        // F2: a throw here (schema group 503, constraint) rolls the supersede back.
        const created = create(jobInput);
        if (!created?.job || created.reused || created.mismatch) throw new ReplaceRollback({ outcome: 'conflict', created });
        audit.record('update_job_superseded', {
            userId: ownerId,
            metadata: { jobId: old.id, fromState: old.state, fromVersion: old.expected_version, toVersion: expectedVersion,
                newJobId: created.job.id, rows, receiptSequence: settled.receipt.sequence },
        });
        audit.record('update_consent_recorded', { userId: ownerId, metadata: { version: expectedVersion, jobId: created.job.id } });
        return { outcome: 'replaced', job: created.job, superseded: settled.job, rows };
    };

    /** F6: parity with the worker's terminal path; never blocks or fails the reply. */
    const notifyTerminal = (jobId) => {
        if (typeof afterTerminal !== 'function') return;
        let references = [];
        try { references = jobs.listRuntimeReferences?.() || []; } catch { references = []; }
        Promise.resolve()
            .then(() => afterTerminal({ jobId, state: 'superseded', references }))
            .catch((error) => warn(`[update-replace] afterTerminal failed: ${error?.code || 'unknown'}`));
    };

    /**
     * Replace the owner's active job. The caller has validated the request,
     * checked the idempotency replay first and confirmed `expectedVersion` is the
     * node's latest discovered release.
     *
     * @param {{ ownerId: number, replaceJobId: string, expectedVersion: string,
     *   jobInput: { id: string, idempotencyKeyHash: string, requestFingerprint: string },
     *   create: (input: object) => { job: object, reused: boolean, mismatch: boolean } }} request
     * @returns {{ outcome: 'not_found' | 'not_active' | 'not_newer' }
     *   | { outcome: 'blocked', reason: string }
     *   | { outcome: 'replayed', job: object, mismatch: boolean }
     *   | { outcome: 'conflict', created: object }
     *   | { outcome: 'replaced', job: object, superseded: object, rows: number }}
     */
    const replace = (request) => {
        const { ownerId, replaceJobId, expectedVersion } = request;
        const old = jobs.getForOwner(replaceJobId, ownerId);
        if (!old) return { outcome: 'not_found' };
        if (jobs.getActiveForOwner(ownerId)?.id !== old.id) return { outcome: 'not_active' };
        if (!(compareVersions(expectedVersion, old.expected_version) > 0)) return { outcome: 'not_newer' };
        const reason = stateBlockedReason(old);
        if (reason) return { outcome: 'blocked', reason };
        let result;
        try {
            result = transact(() => supersedeAndCreate(old, request));
        } catch (error) {
            if (error instanceof ReplaceRollback) return error.result;
            throw error;
        }
        if (result.outcome === 'replaced') notifyTerminal(old.id);
        return result;
    };

    return Object.freeze({ evaluate, findReplay, replace });
}

/**
 * B-2283: how the prestager reads the active jobs. `replaceable` is the
 * replacer's own fail-closed verdict for `newerVersion`, so a release is
 * prepared beside a job exactly when the owner could replace that job with it.
 *
 * @param {object} deps
 * @param {{ listRuntimeReferences(): Array<{ jobId: string }>, getById(id: string): any }} deps.jobs
 * @param {(job: object | null, newerVersion: string) => { ok: boolean }} deps.evaluate
 * @returns {(newerVersion: string) => { versions: string[], replaceable: boolean }}
 */
export function createActiveJobInspector({ jobs, evaluate }) {
    return (newerVersion) => {
        const active = jobs.listRuntimeReferences().map(({ jobId }) => jobs.getById(jobId));
        return {
            versions: active.map((job) => job?.expected_version).filter((version) => typeof version === 'string'),
            replaceable: active.every((job) => evaluate(job, newerVersion).ok === true),
        };
    };
}

/**
 * Remember the latest version the node's release discovery returned, so the
 * synchronous job snapshots can say whether a replacement is offered without
 * awaiting the network. `discover` keeps the wrapped function's contract.
 *
 * Discovery services cache only successes, so `peek()` (called on every ~1s
 * dialog poll) re-warms a failed or empty attempt at most once per
 * `retryGapMs` and never while one is in flight (B-1957).
 *
 * @param {(() => Promise<{ release: { version: string } }>) | null} discoverRelease
 * @param {{ now?: () => number, retryGapMs?: number }} [options]
 */
export function createLatestReleaseMemo(discoverRelease, { now = Date.now, retryGapMs = 60_000 } = {}) {
    if (typeof discoverRelease !== 'function') return { discover: null, peek: () => null };
    let latest = null;
    let warming = false;
    let lastFailedAt = null;
    const discover = async () => {
        try {
            const result = await discoverRelease();
            const version = result?.release?.version;
            if (typeof version === 'string' && version) latest = version;
            else lastFailedAt = now();
            return result;
        } catch (error) {
            lastFailedAt = now();
            throw error;
        }
    };
    const peek = () => {
        // Warm the cache in the background; the next poll reads it.
        const backingOff = lastFailedAt !== null && now() - lastFailedAt < retryGapMs;
        if (latest === null && !warming && !backingOff) {
            warming = true;
            discover().catch(() => undefined).finally(() => { warming = false; });
        }
        return latest;
    };
    return { discover, peek };
}
