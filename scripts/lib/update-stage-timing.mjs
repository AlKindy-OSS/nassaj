/**
 * ADR-252 S0: per-stage wall-clock timing of one update job, click → activated.
 *
 * Marks are Date.now() values (not the monotonic clock): the pipeline crosses a
 * process restart, and only wall-clock time means the same thing on both sides.
 * Marks are facts for measurement only. They never enter an identity digest and
 * never decide anything; a missing mark makes its stages unknown (null).
 */

/** Every boundary the pipeline passes, in order. */
export const STAGE_MARKS = Object.freeze([
    'acceptedAtMs', // the click: the job row was created (second resolution, from SQLite)
    'resolveStartedAtMs', // the worker claimed the job and started resolving
    'resolvedAtMs',
    'sealedAtMs', // prestage adopted (or built) and the candidate sealed
    'restartQueuedAtMs',
    'idleAtMs', // ADR-252 §E T0: the auto-activate idle debounce ended (absent when none ran)
    'activationRequestedAtMs', // the governed safe-restart action began executing
    'gateClosedAtMs', // pre-gate checks done, beginUpdate closed the gate
    'validatedAtMs',
    'sourceAppliedAtMs',
    'dbSnapshotAtMs',
    'exchangedVerifiedAtMs',
    'handoffAtMs',
    'restartTriggeredAtMs', // safe-restart script spawned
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
]);

/** Consecutive stages; `total` rows summarise spans across several stages. */
export const STAGES = Object.freeze([
    { name: 'resolve', from: 'acceptedAtMs', to: 'resolvedAtMs' },
    { name: 'adopt_seal', from: 'resolvedAtMs', to: 'sealedAtMs' },
    { name: 'queue_wait', from: 'sealedAtMs', to: 'activationRequestedAtMs' },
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
]);

/**
 * Keep only known marks holding a non-negative safe integer, and known flags set to `true`.
 * @param {unknown} value candidate marks object (from a receipt or a file)
 * @returns {Record<string, number|true>}
 */
export function sanitizeStageMarks(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
    const marks = {};
    for (const name of STAGE_MARKS) {
        const at = value[name];
        if (Number.isSafeInteger(at) && at >= 0) marks[name] = at;
    }
    for (const name of STAGE_FLAGS) if (value[name] === true) marks[name] = true;
    return marks;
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

/**
 * Per-stage durations. A stage whose marks are absent or run backwards is null.
 * @param {unknown} marks
 * @returns {Array<{stage: string, from: string, to: string, ms: number|null, total: boolean}>}
 */
export function stageDurations(marks) {
    const clean = sanitizeStageMarks(marks);
    return STAGES.map(({ name, from, to, total = false }) => {
        const start = clean[from];
        const end = clean[to];
        const ms = Number.isSafeInteger(start) && Number.isSafeInteger(end) && end >= start ? end - start : null;
        return { stage: name, from, to, ms, total };
    });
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
