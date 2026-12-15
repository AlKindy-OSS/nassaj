/**
 * ADR-257 §6 (S2′): boot work that activation does not need runs after listen.
 * The queue starts `delayMs` after `start()` (called once normal admission is
 * ready), runs one task per event-loop turn in the order added, times each
 * under `scope: server-post-listen`, and never lets a task's error escape: the
 * step record names the failure and the queue goes on.
 */
import { createStepTimer } from '../utils/update-step-timing.js';

export const POST_LISTEN_DELAY_MS = 3_000;

const unrefTimeout = (fn, ms) => setTimeout(fn, ms).unref();
const nextTurn = (fn) => { setImmediate(fn); };

/** Run one task under its timed step; a throw or rejection is swallowed after the step recorded it. */
async function runTask(timer, { name, fn }) {
    try { await timer.step(name, fn); } catch { /* recorded by the step timer; the queue goes on */ }
}

/**
 * @param {{delayMs?: number, timer?: {step: Function}, schedule?: (fn: Function, ms: number) => void,
 *   yieldTurn?: (fn: Function) => void}} [options] injected clock and timer (tests)
 * @returns {{add: (name: string, fn: () => unknown) => void, start: () => void}}
 */
export function createPostListenTasks({
    delayMs = POST_LISTEN_DELAY_MS, timer = createStepTimer('server-post-listen'),
    schedule = unrefTimeout, yieldTurn = nextTurn,
} = {}) {
    const pending = [];
    let scheduled = false;
    let started = false;
    let running = false;
    const runNext = () => {
        const task = pending.shift();
        if (!task) { running = false; return; }
        void runTask(timer, task).then(() => yieldTurn(runNext));
    };
    const kick = () => {
        if (!started || running || !pending.length) return;
        running = true;
        yieldTurn(runNext);
    };
    return Object.freeze({
        /** Queue `fn` under the step `name`; it runs after start, in order. */
        add(name, fn) { pending.push({ name, fn }); kick(); },
        /** Begin draining `delayMs` from now; later calls are ignored. */
        start() {
            if (scheduled) return;
            scheduled = true;
            schedule(() => { started = true; kick(); }, delayMs);
        },
    });
}
