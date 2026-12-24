/**
 * Ends a harness with all its children on Windows (T-2255, ADR-276 D7), where no process group exists. Linux keeps
 * its own code at each call site.
 *
 * `taskkill /T` follows the parent of each running process from `pid` down. It cannot reach a child whose own
 * parent has already ended, so call it while the harness still runs.
 */
import { execFile, spawnSync } from 'node:child_process';
import path from 'node:path';

const OPTIONS = { windowsHide: true, timeout: 10_000, shell: false };
/** Windows uses 0 and 4 for itself. */
const LAST_SYSTEM_PID = 4;

const taskkill = () => path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
const isTarget = (pid) => Number.isInteger(pid) && pid > LAST_SYSTEM_PID && pid !== process.pid;
const argumentsFor = (pid) => ['/PID', String(pid), '/T', '/F'];

/** Resolves once taskkill is done: true when it ended every process it found. */
export function killWindowsTree(pid) {
    if (!isTarget(pid)) return Promise.resolve(false);
    return new Promise((resolve) => {
        execFile(taskkill(), argumentsFor(pid), OPTIONS, (error) => {
            if (error) console.warn('[kill-tree] taskkill failed', { pid, code: error.code ?? error.signal });
            resolve(!error);
        });
    });
}

/** The same without returning to the event loop, for a server that is already exiting. */
export function killWindowsTreeNow(pid) {
    return isTarget(pid) && spawnSync(taskkill(), argumentsFor(pid), { ...OPTIONS, stdio: 'ignore' }).status === 0;
}

const isRunning = (child) => child.exitCode === null && child.signalCode === null;

/** Without its tree: all that is left to do when taskkill failed. */
function killAlone(child) {
    if (!isRunning(child)) return;
    child.once('error', (error) => console.warn('[kill-tree] child not ended', { pid: child.pid, code: error.code }));
    child.kill('SIGKILL');
}

/** Ends a child that still runs, with its tree; the child alone when taskkill fails. Its exit is not awaited. */
export async function killWindowsChild(child) {
    if (isRunning(child) && !(await killWindowsTree(child.pid))) killAlone(child);
}

/** The same without returning to the event loop. */
export function killWindowsChildNow(child) {
    if (isRunning(child) && !killWindowsTreeNow(child.pid)) killAlone(child);
}
