/**
 * B-1837: the source-update worker and the update prestager write update
 * candidates, `update-pre-*` slots and worktree registrations under
 * `<common-git-dir>/nassaj-source-update`, which every linked worktree of the
 * repository shares. A process booted from a linked worktree (a session overlay
 * or any `git worktree`) must not start them: it would create or mutate the real
 * checkout's update state with its own, unrelated job rows. Same rule as the
 * candidate retention sweep (B-1832), through the same main-worktree check.
 *
 * - An artifact (release-layout) install has no git common dir: writers start.
 * - `not_main_worktree` is final. An unreadable git dir or a throwing gate is
 *   retried a bounded number of times (a transient spawn failure must not stall
 *   updates for the process lifetime), then fails closed. The retries are
 *   awaited on purpose: the worker's `stop()` is terminal and `processOne()` is
 *   reachable before `start()` (deferral wake), so the verdict must be final
 *   before boot moves on to the deferral scheduler.
 * - When the gate throws, `<root>/.git` decides alone: a file (linked worktree)
 *   refuses at once, no `.git` at all (artifact shape) keeps starting.
 * - B-1841: the verdict is kept for the process. The update auto activator and
 *   job creation read it through `readUpdateWriters()`, so git runs once.
 */
import fs from 'node:fs';
import path from 'node:path';

import { mainWorktreeRefusal, readGitDir } from './source-update-candidate-retention.js';

export const WRITER_GUARD_DEFAULTS = Object.freeze({ attempts: 3, retryDelayMs: 1000, gitTimeoutMs: 5000 });
const RETRYABLE = new Set(['git_dir_unavailable', 'gate_unavailable']);
const shortReadGitDir = (root) => readGitDir(root, WRITER_GUARD_DEFAULTS.gitTimeoutMs);
// Not unref'd: boot awaits this sleep, so it must hold the event loop (B-1842).
const delay = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const verdict = { evaluated: false, reason: null };

/**
 * B-1841: this process's update writer verdict, decided once at boot. Before the
 * boot guard runs (or on a boot path that skips it) `evaluated` is false and the
 * writers are not refused. `reason` is a fixed code, never a path.
 * @returns {{ evaluated: boolean, enabled: boolean, reason: string|null }}
 */
export function readUpdateWriters() {
    return { evaluated: verdict.evaluated, enabled: verdict.reason === null, reason: verdict.reason };
}

/**
 * B-1843: the verdict for the unauthenticated /health. State only: the reason
 * code rides owner-only surfaces (the update preflight and the job refusal).
 * @returns {{ evaluated: boolean, enabled: boolean }}
 */
export function publicUpdateWriters() {
    const { evaluated, enabled } = readUpdateWriters();
    return { evaluated, enabled };
}

/**
 * B-1841: job creation refuses where no worker would ever pick the job up.
 * @returns {{ status: 409, body: { success: false, code: 'update_writers_disabled', reason: string } }|null}
 */
export function updateWritersRefusal() {
    const writers = readUpdateWriters();
    if (writers.enabled) return null;
    return { status: 409, body: { success: false, code: 'update_writers_disabled', reason: writers.reason } };
}

/**
 * B-1841: start an update writer (the auto activator) only where the verdict allows.
 * @param {{ start(): void }|null|undefined} service
 * @returns {boolean} true when it was started
 */
export function startWhenUpdateWritersEnabled(service) {
    if (!service || !readUpdateWriters().enabled) return false;
    service.start();
    return true;
}

/** Verdict from `<root>/.git` alone, for when the gate cannot be built. */
function gitEntryRefusal(root) {
    let entry;
    try {
        entry = fs.lstatSync(path.join(root, '.git'));
    } catch (error) {
        return error?.code === 'ENOENT' ? null : 'gate_unavailable';
    }
    return entry.isFile() ? 'not_main_worktree' : 'gate_unavailable';
}

/** One evaluation: why this process must not run update writers, or null when it may. */
async function writerRefusal({ root, createGate, resolveGitDir }) {
    let paths;
    try {
        paths = createGate().paths;
    } catch {
        return gitEntryRefusal(root);
    }
    if (paths.artifact || !paths.commonGitDir) return null;
    return mainWorktreeRefusal(paths.root, paths.commonGitDir, resolveGitDir);
}

/**
 * Boot step: start the worker and the prestager only from the main worktree.
 * When refused, the worker is stopped so an on-demand `processOne()` (the
 * deferral scheduler's wake) stays inert too; a never-started prestager already
 * ignores `wake()` and `noteRelease()`. One log line names the reason.
 * @param {{ root: string, createGate: Function, worker?: { start(): void, stop(): void }|null,
 *   prestager?: { start(): void }|null, logger?: { warn: Function },
 *   resolveGitDir?: (root: string) => Promise<string|null>|string|null,
 *   sleep?: (ms: number) => Promise<void>, attempts?: number }} deps
 * @returns {Promise<string|null>} the refusal reason, or null when started
 */
export async function startSourceUpdateWriters({
    root, createGate, worker, prestager, logger = console, resolveGitDir = shortReadGitDir,
    sleep = delay, attempts = WRITER_GUARD_DEFAULTS.attempts,
}) {
    let refusal = await writerRefusal({ root, createGate, resolveGitDir });
    for (let attempt = 1; attempt < attempts && RETRYABLE.has(refusal); attempt += 1) {
        await sleep(WRITER_GUARD_DEFAULTS.retryDelayMs);
        refusal = await writerRefusal({ root, createGate, resolveGitDir });
    }
    verdict.evaluated = true;
    verdict.reason = refusal;
    if (refusal) {
        worker?.stop();
        logger.warn(`[source-update] update writers (worker, prestager, auto activator) not started: ${refusal}`);
        return refusal;
    }
    worker?.start();
    prestager?.start();
    return null;
}
