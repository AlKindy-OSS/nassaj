/**
 * B-1954: a pid-keyed marker that says "this server process is still activating
 * an update before it listens". scripts/safe-restart.sh reads it so a long but
 * legitimate pre-listen activation is reported as still starting, not failed.
 * The record holds only the pid, a fixed step name and timestamps. Writing it is
 * diagnostic: it never throws into the activation it describes.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * The marker directory. The default derives from the service user's passwd home
 * (os.userInfo, never $HOME), which safe-restart.sh resolves the same way (getent),
 * so a process started with a different HOME still finds the marker.
 */
export function activationProgressDirectory(env = process.env, home = os.userInfo().homedir) {
    const override = env.NASSAJ_ACTIVATION_PROGRESS_DIR;
    return typeof override === 'string' && override
        ? override
        : path.join(home, '.local', 'state', 'nassaj', 'activation-progress');
}

function processIsAlive(pid) {
    try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
}

/** An owner-only real directory, created when absent; null when unsafe. */
function ownedDirectory(dir) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const metadata = fs.lstatSync(dir);
    if (!metadata.isDirectory() || metadata.isSymbolicLink()) return null;
    if (typeof process.getuid === 'function' && metadata.uid !== process.getuid()) return null;
    if ((metadata.mode & 0o077) !== 0) fs.chmodSync(dir, 0o700);
    return dir;
}

function pruneDeadRecords(dir, pid, isAlive) {
    for (const name of fs.readdirSync(dir)) {
        const match = /^(\d+)\.json$/.exec(name);
        if (match && Number(match[1]) !== pid && !isAlive(Number(match[1]))) fs.rmSync(path.join(dir, name), { force: true });
    }
}

function readStartedAt(file) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')).startedAt || null; } catch { return null; }
}

/**
 * Record that `pid` is at `step` of its pre-listen activation.
 * @returns {boolean} whether the marker was written
 */
export function markActivationProgress(step, {
    dir = activationProgressDirectory(), pid = process.pid, now = Date.now, isAlive = processIsAlive,
} = {}) {
    try {
        if (!ownedDirectory(dir)) return false;
        pruneDeadRecords(dir, pid, isAlive);
        const file = path.join(dir, `${pid}.json`);
        const at = new Date(now()).toISOString();
        const record = { schema: 'nassaj-activation-progress/v1', pid, step, startedAt: readStartedAt(file) || at, updatedAt: at };
        const temporary = `${file}.tmp`;
        fs.writeFileSync(temporary, `${JSON.stringify(record)}\n`, { mode: 0o600 });
        fs.renameSync(temporary, file);
        return true;
    } catch {
        return false;
    }
}

/** Remove this process's marker once it listens (or gives up); never throws. */
export function clearActivationProgress({ dir = activationProgressDirectory(), pid = process.pid } = {}) {
    try { fs.rmSync(path.join(dir, `${pid}.json`), { force: true }); } catch { /* diagnostic only */ }
}
