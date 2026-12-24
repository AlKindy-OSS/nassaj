// process-tree.mjs — end a test file's whole process tree at its deadline (B-2172).
// `node --test` runs the file in a child of its own, and that child starts compilers and
// servers: killing only the process the runner spawned left them running, and the open
// output pipe they had inherited kept the runner waiting.
import { readdirSync, readFileSync } from 'node:fs';

/** Parent pid of every process, from /proc; empty where there is no /proc. */
function parentsByPid() {
    const parents = new Map();
    let names = [];
    try { names = readdirSync('/proc'); } catch { return parents; }
    for (const name of names) {
        if (!/^\d+$/.test(name)) continue;
        try {
            // The command name may hold spaces and ")": the parent is the 2nd field after the last ")".
            const stat = readFileSync(`/proc/${name}/stat`, 'utf8');
            parents.set(Number(name), Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]));
        } catch { /* gone since the listing */ }
    }
    return parents;
}

/** `rootPid` and all its live descendants, whatever process group or session they moved to. */
export function processTree(rootPid) {
    const parents = parentsByPid();
    const tree = new Set([rootPid]);
    for (let size = 0; size !== tree.size;) {
        size = tree.size;
        for (const [pid, parent] of parents) if (tree.has(parent)) tree.add(pid);
    }
    return [...tree];
}

function signalPid(pid, signal) {
    try { process.kill(pid, signal); } catch { /* already gone */ }
}

/**
 * SIGKILL `rootPid` and every descendant. The tree is stopped first, until a pass finds
 * nobody new, so no member can start a child that would escape as an orphan. A process
 * whose parent had already ended is not in the tree; the green worker reaps its scope.
 */
export function killProcessTree(rootPid) {
    const stopped = new Set();
    for (;;) {
        const fresh = processTree(rootPid).filter(pid => !stopped.has(pid));
        if (fresh.length === 0) break;
        for (const pid of fresh) { stopped.add(pid); signalPid(pid, 'SIGSTOP'); }
    }
    for (const pid of stopped) signalPid(pid, 'SIGKILL');
}
