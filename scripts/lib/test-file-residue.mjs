// test-file-residue.mjs — the after-each-file residue check both node test runners
// share (T-2182). Each file runs in its own case directory inside the run's shared
// scratch root; once that case directory is removed, anything still in the shared
// root was written outside the file's own space, and the file FAILS. New
// `git status --porcelain --ignored=matching` entries in the checkout are reported per file as a
// diagnostic; the release gate decides on them after every suite has ended.
import { spawnSync } from 'node:child_process';
import { chmodSync, lstatSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';

import { fileResidueLine, worktreeChangeLine } from './test-file-report.mjs';

/**
 * The checkout's `git status --porcelain --ignored=matching` entries (each trimmed),
 * or null when `cwd` is not a git checkout. Ignored paths are listed (a directory once,
 * not expanded), so a file writing into an ignored path is named too. Inherited GIT_*
 * variables are dropped so a hook context cannot point the query at another
 * repository, and `--no-optional-locks` keeps the read from taking the index lock.
 * @param {string} cwd checkout to inspect
 * @returns {string[]|null}
 */
export function worktreeStatus(cwd) {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
    const result = spawnSync('git', ['--no-optional-locks', 'status', '--porcelain', '--ignored=matching'],
        { cwd, env, encoding: 'utf8' });
    if (result.status !== 0) return null;
    return result.stdout.split('\n').map(line => line.trim()).filter(Boolean);
}

/** Give the owner rwx back on every real directory below `entry`, so a read-only fixture can be removed. */
function restoreOwnerPermissions(entry) {
    const metadata = lstatSync(entry, { throwIfNoEntry: false });
    if (!metadata?.isDirectory()) return;
    chmodSync(entry, metadata.mode | 0o700);
    for (const child of readdirSync(entry)) restoreOwnerPermissions(path.join(entry, child));
}

/**
 * Remove a directory tree the runner owns, read-only fixtures included. Symlinks are
 * removed, never followed.
 * @param {string} directory tree to remove
 */
export function removeOwnedTree(directory) {
    restoreOwnerPermissions(directory);
    rmSync(directory, { recursive: true, force: true });
}

/**
 * Empty `root` and return the names it held, so one file's residue is not blamed
 * on the next.
 * @param {string} root shared scratch root
 * @returns {string[]} sorted names that were left in it
 */
export function drainScratch(root) {
    const names = readdirSync(root).sort();
    for (const name of names) removeOwnedTree(path.join(root, name));
    return names;
}

/**
 * Check the shared scratch root and the checkout after one file. Call it AFTER the
 * file's own case directory has been removed.
 * @param {{file:string, scratchRoot:string, cwd:string, worktreeBefore:string[]|null,
 *   log:(line:string) => void}} options
 * @returns {{residue:boolean, worktree:string[]|null}} whether the file left residue,
 *   and the worktree entries to compare the next file against
 */
export function checkAfterFile({ file, scratchRoot, cwd, worktreeBefore, log }) {
    const leftovers = drainScratch(scratchRoot);
    if (leftovers.length) log(fileResidueLine(file, leftovers));
    const worktree = worktreeStatus(cwd);
    if (worktreeBefore && worktree) {
        const known = new Set(worktreeBefore);
        const changed = worktree.filter(entry => !known.has(entry));
        if (changed.length) log(worktreeChangeLine(file, changed));
    }
    return { residue: leftovers.length > 0, worktree };
}
