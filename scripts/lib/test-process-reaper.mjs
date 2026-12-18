// test-process-reaper.mjs — find and kill the processes a test run left in its own
// temp root (B-2060 follow-up: two "PM2 v7.0.1: God" daemons of a green round, PM2_HOME
// under /var/tmp/nassaj-test-home-*/case-home-*, outlived their tests and helped exhaust
// fedora's memory).
//
// A process belongs to the root when its working directory lies in it (a deleted
// directory too), or when it is a PM2 God daemon whose PM2_HOME, which PM2 writes into
// its process title, lies in it. Nothing else is matched: the live server's PM2 daemon
// (PM2_HOME under the operator's home, cwd elsewhere) is never a candidate. Other
// processes' environments are never read.
import { readdirSync, readFileSync, readlinkSync, realpathSync } from 'node:fs';
import path from 'node:path';

const PM2_GOD_TITLE = /^PM2 v[\d.]+: God Daemon \((.+)\)$/;
const DELETED_SUFFIX = ' (deleted)';
const KILL_WAIT_MS = 2000;
const KILL_PASSES = 3;

/** Refuse a root the reaper could over-match: it must be absolute and at least two levels deep. */
function checkedRoot(root) {
    if (typeof root !== 'string' || !path.isAbsolute(root)) throw new Error(`reaper: root must be absolute: ${root}`);
    const resolved = path.resolve(root);
    if (resolved.split('/').filter(Boolean).length < 2) throw new Error(`reaper: root is too shallow: ${root}`);
    let real = resolved;
    try { real = realpathSync(resolved); } catch { /* removed already: match the literal path */ }
    return [...new Set([resolved, real])];
}

const within = (candidate, roots) => roots.some(root => candidate === root || candidate.startsWith(`${root}/`));

/** The working directory of `pid`, without a " (deleted)" suffix; null when unreadable (another user, gone). */
function processCwd(procRoot, pid) {
    try {
        const target = readlinkSync(path.join(procRoot, pid, 'cwd'));
        return target.endsWith(DELETED_SUFFIX) ? target.slice(0, -DELETED_SUFFIX.length) : target;
    } catch {
        return null;
    }
}

/** The PM2_HOME in a God daemon's title, or null for any other process. */
function pm2HomeOf(procRoot, pid) {
    try {
        const title = readFileSync(path.join(procRoot, pid, 'cmdline'), 'utf8').split('\0')[0].trim();
        return PM2_GOD_TITLE.exec(title)?.[1] ?? null;
    } catch {
        return null;
    }
}

/**
 * Processes left under `root`: `{pid, reason}` with reason 'cwd' or 'pm2-home'.
 * @param {string} root absolute directory, at least two levels deep
 * @param {{procRoot?:string, exclude?:number[]}} [options] `exclude`: pids never matched
 *   (default: this process and its parent)
 * @returns {{pid:number, reason:string}[]}
 */
export function findProcessesUnder(root, { procRoot = '/proc', exclude = [process.pid, process.ppid] } = {}) {
    const roots = checkedRoot(root);
    const found = [];
    for (const name of readdirSync(procRoot)) {
        if (!/^\d+$/.test(name) || exclude.includes(Number(name))) continue;
        const home = pm2HomeOf(procRoot, name);
        if (home && within(home, roots)) { found.push({ pid: Number(name), reason: 'pm2-home' }); continue; }
        const cwd = processCwd(procRoot, name);
        if (cwd && within(cwd, roots)) found.push({ pid: Number(name), reason: 'cwd' });
    }
    return found;
}

/** Block for `ms` (the reaper runs between suites and in signal cleanup, so it stays synchronous). */
function pause(ms) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * SIGKILL every process under `root` (see findProcessesUnder) and wait briefly for them
 * to go; repeats while new ones appear (a dying daemon's children), a few passes at most.
 * @param {string} root absolute directory, at least two levels deep
 * @param {{procRoot?:string, exclude?:number[], kill?:Function}} [options]
 * @returns {{pid:number, reason:string}[]} every process it signalled
 */
export function reapProcessesUnder(root, { kill = process.kill.bind(process), ...find } = {}) {
    checkedRoot(root);
    const reaped = [];
    for (let pass = 0; pass < KILL_PASSES; pass += 1) {
        const seen = new Set(reaped.map(entry => entry.pid));
        const fresh = findProcessesUnder(root, find).filter(entry => !seen.has(entry.pid));
        if (!fresh.length) break;
        for (const entry of fresh) {
            try { kill(entry.pid, 'SIGKILL'); reaped.push(entry); } catch { /* gone, or not ours */ }
        }
        for (let waited = 0; waited < KILL_WAIT_MS && findProcessesUnder(root, find).length; waited += 50) pause(50);
    }
    return reaped;
}
