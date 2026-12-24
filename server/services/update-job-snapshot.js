/**
 * Update-job snapshot contract (T-1750, ADR-141). Flattens the failure cause of
 * a source-update job into the flat fields the client reads, and sanitizes any
 * operator-facing message so a filesystem path or an embedded credential never
 * reaches the browser.
 */

import { resolvePublicPagePublisher } from './public-page-agent-guidance.js';

/** True when the public-page publisher exists on this host. Never throws. */
function isPublicPagePublisherInstalled() {
    try { return resolvePublicPagePublisher() !== null; } catch { return false; }
}

// Absolute cap for the human message the client renders.
export const UPDATE_SNAPSHOT_MESSAGE_CAP = 300;

// A machine error code: short identifier only, never free text.
const ERROR_CODE_PATTERN = /^[A-Za-z][A-Za-z0-9_.-]{0,79}$/;

// Only failure/rollback states carry a non-null failedPhase + errorCode; active
// and success states derive none. `cancelled` (T-1730 W7) is a clean terminal
// state, NOT a failure: it is deliberately absent so the client renders no red
// error panel for an owner-cancelled deferral.
export const UPDATE_FAILURE_STATES = new Set([
    'failed', 'rolled_back', 'rollback_pending', 'manual_recovery_required',
]);

/**
 * Redact URL userinfo and token-like values, collapse absolute filesystem paths
 * to their basename, and cap the length. Returns null for empty/non-string.
 */
export function sanitizeUpdateJobMessage(raw) {
    if (typeof raw !== 'string' || raw.length === 0) return null;
    let out = raw
        // Strip credentials embedded in URLs: scheme://user:token@host → scheme://host
        .replace(/([a-zA-Z][\w+.-]*:\/\/)[^/\s@]+@/g, '$1')
        // Redact token-like assignments (token=…, "api_key": …, Authorization: …)
        .replace(/((?:access[_-]?token|refresh[_-]?token|token|api[_-]?key|password|secret|authorization)"?\s*[=:]\s*"?)\S+/gi, '$1…')
        // Collapse absolute filesystem paths to their basename (or "…")
        .replace(/(?:\/[^\s/\\:*?"<>|]+)+\/?/g, (match) => {
            const trimmed = match.replace(/\/+$/, '');
            const base = trimmed.slice(trimmed.lastIndexOf('/') + 1);
            return base || '…';
        })
        .trim();
    if (out.length > UPDATE_SNAPSHOT_MESSAGE_CAP) out = `${out.slice(0, UPDATE_SNAPSHOT_MESSAGE_CAP - 1)}…`;
    return out.length > 0 ? out : null;
}

/** Bounds for the structured drift lists (T-1804): a UI hint, not a file browser. */
const DRIFT_MAX_SAMPLE = 20;
const DRIFT_MAX_PATH_LENGTH = 200;
const DRIFT_GROUPS = ['unexpected', 'missing', 'changed'];
// A dist-relative path and nothing else: no leading `/`, no `..`, no backslash,
// no control bytes. Anything failing this is dropped, so no absolute filesystem
// path can ride this channel into the browser.
const DRIFT_PATH_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._@-]*(?:\/[A-Za-z0-9][A-Za-z0-9._@-]*)*$/;

/** One validated `{ total, sample }` group, or null when the shape is wrong. */
function normalizeDriftGroup(value) {
    if (!value || typeof value !== 'object') return null;
    if (!Number.isSafeInteger(value.total) || value.total < 0) return null;
    if (!Array.isArray(value.sample)) return null;
    const sample = value.sample
        .filter((item) => typeof item === 'string' && item.length <= DRIFT_MAX_PATH_LENGTH
            && DRIFT_PATH_PATTERN.test(item))
        .slice(0, DRIFT_MAX_SAMPLE);
    return { total: value.total, sample };
}

/**
 * Validate the manifest-drift detail into the exact shape the client renders.
 *
 * This is the reason the paths survive at all: `sanitizeUpdateJobMessage` folds
 * every `a/b/c` in free text down to `c`, so a drifted path named inside the
 * message reached the operator as a filename that exists nowhere. A structured,
 * shape-checked field bypasses that filter honestly — the filter exists to stop
 * ABSOLUTE paths and secrets, and `DRIFT_PATH_PATTERN` refuses both by
 * construction rather than by trusting the producer.
 *
 * @param {unknown} details the thrown error's `details`, from any source.
 * @param {{publisherInstalled?: () => boolean}} [options] whether this host can
 *   run the public-page publisher; decided here, at read time, because the
 *   producer is inlined into the OID capsule and must not locate itself.
 * @returns {{unexpected: object, missing: object, changed: object,
 *   recoveryCommandAvailable: boolean}|null} null when it is not drift detail.
 */
export function normalizeManifestDrift(details, { publisherInstalled = isPublicPagePublisherInstalled } = {}) {
    if (!details || typeof details !== 'object') return null;
    const groups = {};
    for (const group of DRIFT_GROUPS) {
        const normalized = normalizeDriftGroup(details[group]);
        if (!normalized) return null;
        groups[group] = normalized;
    }
    if (!DRIFT_GROUPS.some((group) => groups[group].total > 0)) return null;
    return { ...groups, recoveryCommandAvailable: publisherInstalled() === true };
}

/**
 * Flatten the failure cause the client depends on. The staging worker records
 * error_code/error_message on the job row; activation failures (system.js) do
 * not write to the row — their code lives only in the last rollback/recovery
 * receipt (facts.code / facts.failedPhase). failedPhase is the phase the job
 * was in when it failed: the last rollback/recovery receipt's facts.failedPhase,
 * else that receipt's phase (which the worker sets to the job state at failure).
 * B-1381: the terminal metrics receipt (facts.downtimeMs) is written with the
 * terminal state as its phase ('failed', …); it summarises the others and is
 * skipped, and a bare terminal-state phase never replaces the real one.
 *
 * @param {{ id: string, state: string, error_code?: string, error_message?: string }} job
 * @param {{ listReceipts: (id: string) => Array<Record<string, unknown>> }} jobsDb
 */
export function deriveUpdateJobFailure(job, jobsDb) {
    if (!UPDATE_FAILURE_STATES.has(job.state)) {
        return { failedPhase: null, errorCode: null, message: null, manifestDrift: null };
    }
    let errorCode = (typeof job.error_code === 'string' && job.error_code) ? job.error_code : null;
    let message = sanitizeUpdateJobMessage(job.error_message);
    let failedPhase = null;
    let receiptCode = null;
    let receiptMessage = null;
    let manifestDrift = null;
    let receipts = [];
    try { receipts = jobsDb.listReceipts(job.id) || []; } catch { receipts = []; }
    for (const row of receipts) {
        if (row.kind !== 'rollback' && row.kind !== 'recovery') continue;
        let facts = {};
        try { facts = JSON.parse(row.facts_json) || {}; } catch { facts = {}; }
        if (Object.hasOwn(facts, 'downtimeMs')) continue;
        const phase = (typeof facts.failedPhase === 'string' && facts.failedPhase) ? facts.failedPhase
            : (UPDATE_FAILURE_STATES.has(row.phase) ? null : row.phase);
        if (typeof phase === 'string' && phase) failedPhase = phase;
        if (typeof facts.code === 'string' && facts.code) receiptCode = facts.code;
        if (typeof facts.message === 'string') receiptMessage = facts.message;
        // T-1804: revalidated on the way OUT too — the receipt is durable, so a
        // row written by an older or tampered build is not trusted on read.
        manifestDrift = normalizeManifestDrift(facts.manifestDrift) || manifestDrift;
    }
    errorCode = errorCode || receiptCode;
    // Activation may record a raw error message as its code; never expose it as one.
    if (errorCode && !ERROR_CODE_PATTERN.test(errorCode)) {
        receiptMessage = receiptMessage || errorCode;
        errorCode = 'unknown';
    }
    message = message || sanitizeUpdateJobMessage(receiptMessage);
    return { failedPhase: failedPhase || null, errorCode, message, manifestDrift };
}

const RETURN_REASON_PATTERN = /^[a-z][a-z0-9_]{0,79}$/;
const RETURN_VERSION_PATTERN = /^\d{1,6}(?:\.\d{1,6}){3}$/;

/**
 * ADR-283 §3.6: the `automaticReturn` field, from the maintenance gate's record of
 * the last return and the version of the server now running (the one returned to).
 * Checked field by field, because both sources are durable files or rows.
 *
 * `reasonCode`: `release_did_not_start` (the new release took over, then ended before
 * its migrations), `release_never_took_over` (it never got that far, for example a
 * restart refused for a live session), or the code its takeover was refused with, such
 * as `database_snapshot_unverified`. New codes may appear: render them as the first.
 *
 * @param {{ version?: string|null, reason?: string, at?: string|null } | null} evidence
 * @param {string|null} runtimeVersion
 * @returns {{ failedVersion: string|null, returnedToVersion: string|null, reasonCode: string, at: string|null } | null}
 */
export function deriveAutomaticReturn(evidence, runtimeVersion) {
    if (!evidence || typeof evidence !== 'object') return null;
    const version = (value) => (typeof value === 'string' && RETURN_VERSION_PATTERN.test(value) ? value : null);
    const at = typeof evidence.at === 'string' ? Date.parse(evidence.at) : Number.NaN;
    return {
        failedVersion: version(evidence.version), returnedToVersion: version(runtimeVersion),
        reasonCode: RETURN_REASON_PATTERN.test(evidence.reason || '') ? evidence.reason : 'release_did_not_start',
        at: Number.isFinite(at) ? new Date(at).toISOString() : null,
    };
}

/**
 * The automatic return of ONE job, or null. Its settlement receipt is durable and
 * wins; until that exists (a degraded return waits for the doctor command) the gate's
 * live record answers, when it names this job's transaction.
 *
 * @param {{ id: string, transaction_id?: string|null }} job
 * @param {{ listReceipts: (id: string) => Array<Record<string, unknown>> }} jobsDb
 * @param {{ evidence?: object|null, runtimeVersion?: string|null }} [live]
 */
export function deriveUpdateJobAutomaticReturn(job, jobsDb, { evidence = null, runtimeVersion = null } = {}) {
    let receipts = [];
    try { receipts = jobsDb.listReceipts(job.id) || []; } catch { receipts = []; }
    for (const row of [...receipts].reverse()) {
        if (row.kind !== 'recovery') continue;
        let recorded = null;
        try { recorded = JSON.parse(row.facts_json)?.automaticReturn; } catch { recorded = null; }
        if (recorded) return deriveAutomaticReturn(recorded, recorded.returnedToVersion);
    }
    return job.transaction_id && evidence?.transactionId === job.transaction_id
        ? deriveAutomaticReturn(evidence, runtimeVersion) : null;
}

const PRESTAGE_REASON_PATTERN = /^[a-z0-9_]{1,48}$/;

/**
 * ADR-207 S5 (T-2024): whether this job adopted a prestaged candidate, and
 * why not when adoption was tried and fell back to a build. Read from the
 * job's `staging/done` receipts written by adoptPrestagedCandidate(); the last
 * prestage receipt wins (a retried run writes a new one).
 *
 * `prestageRejectedReason` is the reason's head only (`identity_mismatch`,
 * `tag_moved`, `other_version`, ...), validated on the way out because the
 * receipt is durable; the full field list stays in the receipt and job log.
 * Both are false/null for a job that never met a prestaged slot.
 *
 * @param {{ id: string }} job
 * @param {{ listReceipts: (id: string) => Array<Record<string, unknown>> }} jobsDb
 * @returns {{ prestaged: boolean, prestageRejectedReason: string | null }}
 */
export function deriveUpdateJobPrestage(job, jobsDb) {
    let receipts = [];
    try { receipts = jobsDb.listReceipts(job.id) || []; } catch { receipts = []; }
    let outcome = { prestaged: false, prestageRejectedReason: null };
    for (const row of receipts) {
        if (row.phase !== 'staging' || row.kind !== 'done') continue;
        let facts = {};
        try { facts = JSON.parse(row.facts_json) || {}; } catch { facts = {}; }
        if (facts.prestage === 'adopted') outcome = { prestaged: true, prestageRejectedReason: null };
        else if (facts.prestage === 'rejected') {
            const head = typeof facts.reason === 'string' ? facts.reason.split(':')[0] : '';
            outcome = { prestaged: false, prestageRejectedReason: PRESTAGE_REASON_PATTERN.test(head) ? head : 'unknown' };
        }
    }
    return outcome;
}

/**
 * Build the `deferral` snapshot field (ADR-156 §3.3, M15). deadlineAt and
 * rearmCount come from the durable job row; sessionCount and gateReason are LIVE
 * values the server reads at request time (they are not persisted on the row).
 * Returns null unless the job is parked in awaiting_sessions, so the field only
 * appears while a deferral is actually waiting.
 *
 * @param {{ state?: string, deferral_deadline_at?: number|null, deferral_rearm_count?: number|null }} job
 * @param {{ sessionCount?: number|null, gateReason?: string|null }} [live]
 */
export function deriveUpdateJobDeferral(job, live = {}) {
    if (!job || job.state !== 'awaiting_sessions') return null;
    const deadlineAt = Number.isFinite(Number(job.deferral_deadline_at)) && job.deferral_deadline_at != null
        ? Number(job.deferral_deadline_at) : null;
    const rearmCount = Number.isSafeInteger(Number(job.deferral_rearm_count))
        ? Number(job.deferral_rearm_count) : 0;
    const sessionCount = Number.isSafeInteger(Number(live.sessionCount)) && live.sessionCount != null
        ? Number(live.sessionCount) : null;
    const gateReason = typeof live.gateReason === 'string' && live.gateReason.length > 0
        ? live.gateReason : null;
    return { deadlineAt, sessionCount, gateReason, rearmCount };
}

/**
 * Build the top-level `scheduledDueSoon` snapshot field (T-1912) from the
 * activator's last status: present ONLY while the scheduled condition itself
 * holds this job's restart (`autoActivation.state === 'waiting_scheduled'`).
 * No reader is called here, so a poll adds no query and exposes nothing about
 * other users' rows unless they are what is holding the owner's update — and
 * then only `{ count, earliestAt }`, never content, ids or owners.
 *
 * @param {{ state?: string }} job
 * @param {{ state?: string, scheduledDueSoon?: { count?: number, earliestAt?: string | null } } | null} autoActivation
 */
export function deriveUpdateJobScheduledDueSoon(job, autoActivation) {
    if (job?.state !== 'restart_queued' || autoActivation?.state !== 'waiting_scheduled') return null;
    const reading = autoActivation.scheduledDueSoon;
    const count = Number.isSafeInteger(reading?.count) && reading.count > 0 ? reading.count : 0;
    if (count === 0) return null;
    const parsed = typeof reading.earliestAt === 'string' ? Date.parse(reading.earliestAt) : Number.NaN;
    return { count, earliestAt: Number.isFinite(parsed) ? new Date(parsed).toISOString() : null };
}

/** ADR-252 S6 (M1): how soon the dialog polls again while the update is moving. */
export const UPDATE_JOB_ACTIVE_RETRY_AFTER_MS = 1_000;

// Parked or finished: nothing changes by itself soon, so the client keeps its backoff.
const UPDATE_JOB_SLOW_POLL_STATES = new Set([
    'awaiting_sessions', 'activated', 'failed', 'rolled_back', 'superseded', 'cancelled',
    'manual_recovery_required',
]);

/**
 * Build the `retryAfterMs` snapshot field (ADR-252 S6, M1): present only while
 * the job is moving or its automatic activation can start by itself, so the
 * dialog shows the next state within about 1 s instead of after its 10 s
 * backoff. A terminal job, an `awaiting_sessions` park, and a restart that
 * needs the owner (no auto-activate, expired consent, terminal refusal) get
 * none.
 *
 * @param {{ state?: string, auto_activate?: number } | null} job
 * @param {{ state?: string, terminal?: boolean } | null} autoActivation
 * @returns {{ retryAfterMs?: number }}
 */
export function deriveUpdateJobPollHint(job, autoActivation) {
    if (!job || typeof job.state !== 'string' || UPDATE_JOB_SLOW_POLL_STATES.has(job.state)) return {};
    if (job.state === 'restart_queued') {
        const needsOwner = job.auto_activate !== 1 || autoActivation?.state === 'expired'
            || (autoActivation?.state === 'refused' && autoActivation.terminal === true);
        if (needsOwner) return {};
    }
    return { retryAfterMs: UPDATE_JOB_ACTIVE_RETRY_AFTER_MS };
}

const ACTIVATION_IN_FLIGHT_STATES = new Set(['restart_queued', 'activating', 'runtime_verifying']);

/**
 * Build the `activationIdleAtMs` snapshot field (ADR-252 S6): T0, the
 * activator's debounced idle mark carried into the attempt now in flight, so
 * the dialog's elapsed time counts from idle and not from the click. Null when
 * no such attempt is known (a poll attempt, a manual confirmation, or a new
 * process after the restart).
 *
 * @param {{ state?: string } | null} job
 * @param {unknown} idleAtMs
 * @returns {number | null}
 */
export function deriveUpdateJobActivationIdleAt(job, idleAtMs) {
    if (!ACTIVATION_IN_FLIGHT_STATES.has(job?.state)) return null;
    return Number.isSafeInteger(idleAtMs) && idleAtMs >= 0 ? idleAtMs : null;
}

const SQLITE_UTC_TEXT = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/;

/**
 * A row timestamp as epoch ms. SQLite's CURRENT_TIMESTAMP writes UTC text with
 * no zone ('YYYY-MM-DD HH:MM:SS'), which Date.parse would read as local time;
 * that form is read as UTC. Null for anything unreadable.
 *
 * @param {unknown} value
 * @returns {number | null}
 */
export function sqliteUtcToMs(value) {
    if (typeof value !== 'string' || value.length === 0) return null;
    const ms = Date.parse(SQLITE_UTC_TEXT.test(value) ? `${value.replace(' ', 'T')}Z` : value);
    return Number.isFinite(ms) ? ms : null;
}

/**
 * The update dialog's timing fields: the job's creation and completion times
 * and when it entered each state (`stageTimeline`, from the database state
 * log). Server times only; a job that predates the state log, or a failed
 * read, has `stageTimeline: null` and the dialog shows no stage timers.
 *
 * @param {{ id: string, created_at?: string | null, completed_at?: string | null }} job
 * The snapshot also carries `serverNowMs`, this server's clock when it was
 * built, so the dialog ticks its live timers on the same clock as the
 * timestamps instead of mixing in the browser's clock.
 *
 * @param {{ listStateLog: (id: string) => Array<{ state: string, enteredAtMs: number }> }} jobsDb
 * @param {number} [nowMs] the server's current time
 * @returns {{ serverNowMs: number, createdAtMs: number | null, completedAtMs: number | null,
 *   stageTimeline: Array<{ state: string, enteredAtMs: number }> | null }}
 */
export function deriveUpdateJobTimeline(job, jobsDb, nowMs = Date.now()) {
    let entries = [];
    try { entries = jobsDb.listStateLog(job.id) || []; } catch { entries = []; }
    const stageTimeline = entries
        .filter((entry) => typeof entry?.state === 'string' && Number.isSafeInteger(entry.enteredAtMs))
        .map((entry) => ({ state: entry.state, enteredAtMs: entry.enteredAtMs }));
    return {
        serverNowMs: nowMs,
        createdAtMs: sqliteUtcToMs(job.created_at),
        completedAtMs: sqliteUtcToMs(job.completed_at),
        stageTimeline: stageTimeline.length > 0 ? stageTimeline : null,
    };
}
