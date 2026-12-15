/**
 * ADR-252 S0: per-stage wall-clock timing of one update job, click → activated.
 *
 * Marks are Date.now() values (not the monotonic clock): the pipeline crosses a
 * process restart, and only wall-clock time means the same thing on both sides.
 * Marks are facts for measurement only. They never enter an identity digest and
 * never decide anything; a missing mark makes its stages unknown (null).
 *
 * ADR-257 S0 adds the activator and drain marks, the millisecond click mark
 * (from the job's state log), the session-hold span and the `actual_update`
 * total: click → activated without the waits a person or a session causes.
 */

/** Every boundary the pipeline passes, in order. */
export const STAGE_MARKS = Object.freeze([
    'acceptedAtMs', // the click: the job row was created (state log, ms; else created_at, seconds)
    'resolveStartedAtMs', // the worker claimed the job and started resolving
    'resolvedAtMs',
    'sealedAtMs', // prestage adopted (or built) and the candidate sealed
    'restartQueuedAtMs',
    'activatorFirstTickAtMs', // ADR-257: the first auto-activate tick that considered the job
    'idleWaitStartedAtMs', // ADR-257: the first waiting verdict (absent when nothing waited)
    'idleAtMs', // ADR-252 §E T0: the auto-activate idle debounce ended (absent when none ran)
    'idleWaitEndedAtMs', // ADR-257: the attempt that followed a wait (T0 when a debounce ran)
    'activationRequestedAtMs', // the governed safe-restart action began executing
    'gateClosedAtMs', // pre-gate checks done, beginUpdate closed the gate
    'validatedAtMs',
    'sourceAppliedAtMs',
    'dbSnapshotAtMs',
    'exchangedVerifiedAtMs',
    'handoffAtMs',
    'restartTriggeredAtMs', // safe-restart script spawned
    'drainStartedAtMs', // ADR-257: the old process received its stop signal
    'drainEndedAtMs', // ADR-257: the old process finished its drain and is exiting
    'processUpAtMs', // the replacement process started
    'bootVerifyStartedAtMs', // database ready; post-boot runtime verification began
    'runtimeVerifiedAtMs',
    'gateOpenedAtMs',
    'activatedAtMs',
]);

/**
 * Boolean facts that ride with the marks (ADR-252 S1, qa-critic L1). Only `true`
 * is kept; like the marks they are measurement only and never enter a digest.
 */
export const STAGE_FLAGS = Object.freeze([
    'hashFallback', // a tree hash child failed and the trees were hashed on the calling thread
    'drainedSessions', // ADR-257: the drain waited for at least one live session
]);

/** ADR-257 S0: durations (non-negative integer ms) that no pair of marks can express. */
export const STAGE_SPANS = Object.freeze([
    'awaitingSessionsMs', // total time the job spent in awaiting_sessions (state log)
]);

/** Consecutive stages; `total` rows summarise spans across several stages. */
export const STAGES = Object.freeze([
    { name: 'resolve', from: 'acceptedAtMs', to: 'resolvedAtMs' },
    { name: 'adopt_seal', from: 'resolvedAtMs', to: 'sealedAtMs' },
    { name: 'activator_wake', from: 'sealedAtMs', to: 'activatorFirstTickAtMs' },
    // No waiting verdict after a tick is a zero wait, and the attempt then starts at that tick.
    { name: 'idle_wait', from: 'idleWaitStartedAtMs', to: 'idleWaitEndedAtMs', noneIsZeroAfter: 'activatorFirstTickAtMs' },
    { name: 'attempt_start', from: 'idleWaitEndedAtMs', fallbackFrom: 'activatorFirstTickAtMs', to: 'activationRequestedAtMs' },
    { name: 'pre_gate', from: 'activationRequestedAtMs', to: 'gateClosedAtMs' },
    { name: 'validate', from: 'gateClosedAtMs', to: 'validatedAtMs' },
    { name: 'source_apply', from: 'validatedAtMs', to: 'sourceAppliedAtMs' },
    { name: 'db_snapshot', from: 'sourceAppliedAtMs', to: 'dbSnapshotAtMs' },
    { name: 'exchange_verify', from: 'dbSnapshotAtMs', to: 'exchangedVerifiedAtMs' },
    { name: 'handoff', from: 'exchangedVerifiedAtMs', to: 'handoffAtMs' },
    { name: 'restart_trigger', from: 'handoffAtMs', to: 'restartTriggeredAtMs' },
    { name: 'process_swap', from: 'restartTriggeredAtMs', to: 'processUpAtMs' },
    { name: 'boot_init', from: 'processUpAtMs', to: 'bootVerifyStartedAtMs' },
    { name: 'runtime_verify', from: 'bootVerifyStartedAtMs', to: 'runtimeVerifiedAtMs' },
    { name: 'activate', from: 'runtimeVerifiedAtMs', to: 'activatedAtMs' },
    { name: 'gate_closed_window', from: 'gateClosedAtMs', to: 'gateOpenedAtMs', total: true },
    { name: 'click_to_activated', from: 'acceptedAtMs', to: 'activatedAtMs', total: true },
    { name: 'idle_to_activated', from: 'idleAtMs', to: 'activatedAtMs', total: true },
    { name: 'drain', from: 'drainStartedAtMs', to: 'drainEndedAtMs', total: true },
]);

const isInstant = (value) => Number.isSafeInteger(value) && value >= 0;

/**
 * Keep only known marks and spans holding a non-negative safe integer, and known flags set to `true`.
 * @param {unknown} value candidate marks object (from a receipt or a file)
 * @returns {Record<string, number|true>}
 */
export function sanitizeStageMarks(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
    const marks = {};
    for (const name of [...STAGE_MARKS, ...STAGE_SPANS]) if (isInstant(value[name])) marks[name] = value[name];
    for (const name of STAGE_FLAGS) if (value[name] === true) marks[name] = true;
    return marks;
}

/** ADR-257 S0: the marks the auto-activator owns and hands to the activation. */
const ACTIVATOR_MARKS = Object.freeze(['activatorFirstTickAtMs', 'idleWaitStartedAtMs', 'idleWaitEndedAtMs']);

/**
 * The activator's marks that are well formed and not later than the request
 * they precede; anything else the caller passes is ignored.
 * @param {unknown} value marks from the activator
 * @param {number} notAfterMs the activation request time
 * @returns {Record<string, number>}
 */
export function pickActivatorMarks(value, notAfterMs) {
    const clean = sanitizeStageMarks(value);
    return Object.fromEntries(ACTIVATOR_MARKS.filter((name) => Object.hasOwn(clean, name) && clean[name] <= notAfterMs)
        .map((name) => [name, clean[name]]));
}

/**
 * Combine marks from several sources; the first source to record a mark wins,
 * so a later re-read can never rewrite when a stage happened.
 * @param {...unknown} sources marks objects, earliest owner first
 * @returns {Record<string, number>}
 */
export function mergeStageMarks(...sources) {
    const merged = {};
    for (const source of sources) {
        for (const [name, at] of Object.entries(sanitizeStageMarks(source))) {
            if (!Object.hasOwn(merged, name)) merged[name] = at;
        }
    }
    return merged;
}

/** One stage's span, or null when its marks are absent or run backwards. */
function spanOf(clean, { from, fallbackFrom, to, noneIsZeroAfter }) {
    if (noneIsZeroAfter && !Object.hasOwn(clean, from) && !Object.hasOwn(clean, to)) {
        return Object.hasOwn(clean, noneIsZeroAfter) ? 0 : null;
    }
    const start = Object.hasOwn(clean, from) ? clean[from] : clean[fallbackFrom];
    const end = clean[to];
    return isInstant(start) && isInstant(end) && end >= start ? end - start : null;
}

/**
 * ADR-257 §5: the owner's figure. Click → activated minus the session hold
 * (awaiting_sessions), the idle wait and, only when it waited for a session,
 * the drain. A missing wait mark subtracts nothing, so the figure never
 * under-reports.
 */
function actualUpdateMs(clean, rows) {
    const total = rows.click_to_activated;
    if (total === null) return null;
    const drain = clean.drainedSessions === true ? rows.drain ?? 0 : 0;
    return Math.max(0, total - (clean.awaitingSessionsMs ?? 0) - (rows.idle_wait ?? 0) - drain);
}

/**
 * Per-stage durations, then the `actual_update` total.
 * @param {unknown} marks
 * @returns {Array<{stage: string, from: string, to: string, ms: number|null, total: boolean}>}
 */
export function stageDurations(marks) {
    const clean = sanitizeStageMarks(marks);
    const rows = STAGES.map((stage) => ({
        stage: stage.name, from: stage.from, to: stage.to, ms: spanOf(clean, stage), total: stage.total === true,
    }));
    const byName = Object.fromEntries(rows.map((row) => [row.stage, row.ms]));
    rows.push({ stage: 'actual_update', from: 'acceptedAtMs', to: 'activatedAtMs', ms: actualUpdateMs(clean, byName), total: true });
    return rows;
}

/**
 * ADR-257 S0: the click mark at millisecond resolution and the session-hold
 * span, from the job's state log (`listStateLog`, oldest first). The first
 * entry is the click only when it falls inside the `created_at` second; else
 * the second-resolution `created_at` stands. A hold still open has no span.
 * @param {Array<{state: string, enteredAtMs: number}>|null} log
 * @param {string|null} createdAt SQLite `created_at` (UTC, seconds)
 * @returns {{acceptedAtMs?: number, awaitingSessionsMs?: number}}
 */
export function marksFromStateLog(log, createdAt) {
    const created = typeof createdAt === 'string' ? Date.parse(`${createdAt.replace(' ', 'T')}Z`) : Number.NaN;
    const entries = Array.isArray(log) ? log.filter((entry) => isInstant(entry?.enteredAtMs)) : [];
    const first = entries[0]?.enteredAtMs;
    const marks = {};
    if (isInstant(first) && Number.isFinite(created) && first >= created && first < created + 1000) marks.acceptedAtMs = first;
    else if (isInstant(created)) marks.acceptedAtMs = created;
    let held = 0;
    for (const [index, entry] of entries.entries()) {
        if (entry.state !== 'awaiting_sessions') continue;
        const next = entries[index + 1];
        if (!next) return marks;
        held += Math.max(0, next.enteredAtMs - entry.enteredAtMs);
    }
    if (Object.hasOwn(marks, 'acceptedAtMs')) marks.awaitingSessionsMs = held;
    return marks;
}

/**
 * Durations keyed by stage name, for a receipt fact.
 * @param {unknown} marks
 * @returns {Record<string, number|null>}
 */
export function stageDurationMap(marks) {
    return Object.fromEntries(stageDurations(marks).map((row) => [row.stage, row.ms]));
}

/**
 * Plain-text table, one row per stage; unknown stages print an em dash.
 * @param {Array<{stage: string, ms: number|null, total?: boolean, source?: string}>} rows
 * @returns {string}
 */
export function formatStageTable(rows) {
    const width = Math.max(...rows.map((row) => row.stage.length), 'stage'.length);
    const lines = [`${'stage'.padEnd(width)} | seconds  | source`, `${'-'.repeat(width)}-|----------|-------`];
    for (const row of rows) {
        const seconds = row.ms === null || row.ms === undefined ? '—' : `${(row.ms / 1000).toFixed(1)} s`;
        lines.push(`${row.stage.padEnd(width)} | ${seconds.padEnd(8)} | ${row.source || ''}`.trimEnd());
    }
    return lines.join('\n');
}
