/**
 * B-1954: per-step timing for the update path (pre-restart activation and the
 * pre-listen bootstrap), so a slow update names its slow step. Each step emits
 * one `start` and one `end` structured line. Records carry only the fixed step
 * name, timestamps, duration and a bounded error code: never a path, message
 * or secret.
 */
const STEP_NAME = /^[a-z][a-z0-9_]{0,63}$/;
const ERROR_CODE = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
const FIELD_NAME = /^[a-z][A-Za-z0-9_]{0,63}$/;

function writeRecord(record) {
    process.stdout.write(`${JSON.stringify(record)}\n`);
}

/** The error's code, or its message when that message is itself a bare code; else `error`. */
function boundedErrorCode(error) {
    if (typeof error?.code === 'string' && ERROR_CODE.test(error.code)) return error.code;
    return typeof error?.message === 'string' && STEP_NAME.test(error.message) ? error.message : 'error';
}

/** ADR-257 S0: only codes, safe integers and booleans may ride on a note. */
function boundedFields(fields) {
    const kept = {};
    for (const [key, value] of Object.entries(fields ?? {})) {
        if (!FIELD_NAME.test(key)) continue;
        if (typeof value === 'boolean' || Number.isSafeInteger(value)
            || (typeof value === 'string' && ERROR_CODE.test(value))) kept[key] = value;
    }
    return kept;
}

/** A diagnostic side effect must never change the outcome of the step it observes. */
function quietly(effect) {
    try { effect(); } catch { /* timing is diagnostic only */ }
}

/**
 * @param {string} scope fixed label of the path being timed
 * @param {{log?: Function, now?: () => number, onStep?: (name: string) => void}} [options]
 * @returns {{step: <T>(name: string, fn: () => T) => T, note: (name: string, fields?: object) => void}}
 */
export function createStepTimer(scope, { log = writeRecord, now = () => performance.now(), onStep = null } = {}) {
    const emit = (step, event, extra) => quietly(() => log({
        component: 'update-timing', scope, step, event, at: new Date().toISOString(), ...extra,
    }));
    const finish = (name, startedAt, error) => emit(name, 'end', {
        durationMs: Math.round(now() - startedAt),
        ok: !error,
        ...(error ? { error: boundedErrorCode(error) } : {}),
    });
    /** Run `fn` (sync or async), timing it until it returns or settles; rethrows its error. */
    const step = (name, fn) => {
        if (!STEP_NAME.test(name)) throw new Error('update_step_name_invalid');
        if (onStep) quietly(() => onStep(name));
        emit(name, 'start', {});
        const startedAt = now();
        let result;
        try { result = fn(); } catch (error) { finish(name, startedAt, error); throw error; }
        if (typeof result?.then !== 'function') { finish(name, startedAt, null); return result; }
        return result.then(
            (value) => { finish(name, startedAt, null); return value; },
            (error) => { finish(name, startedAt, error); throw error; },
        );
    };
    /** ADR-257 S0: one instantaneous line (e.g. a verdict change) with bounded fields only. */
    const note = (name, fields = {}) => {
        if (!STEP_NAME.test(name)) throw new Error('update_step_name_invalid');
        emit(name, 'note', boundedFields(fields));
    };
    return Object.freeze({ step, note });
}
