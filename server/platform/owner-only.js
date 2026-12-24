/**
 * Owner-only files (ADR-276 D3). POSIX: owner uid and exact mode. Windows has neither, so the path
 * must really lie inside the user's profile, whose ACL Windows restricts to that user: trust mode
 * `profile-acl`, never reported as a verified mode. Callers keep their own link and type checks.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const PERMISSION_BITS = 0o777;

/** The uid that must own private files; Windows reports 0 for every file. Undefined when unknown. */
export function ownerUid() {
    return process.platform === 'win32' ? 0 : process.geteuid?.() ?? process.getuid?.();
}

function isInProfile(target) {
    try {
        const relative = path.relative(fs.realpathSync(os.homedir()), fs.realpathSync(target));
        return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
    } catch {
        return false;
    }
}

/** True when only `uid` can reach `target`, whose `stat` the caller already took. */
export function isOwnerOnly(target, stat, { uid, mode }) {
    if (process.platform === 'win32') return isInProfile(target);
    return stat.uid === uid && (stat.mode & PERMISSION_BITS) === mode;
}

/** fsync a file or directory by path. Windows flushes no directory, and a file only through a writable handle. */
export function fsyncPath(target) {
    const isWindows = process.platform === 'win32';
    if (isWindows && fs.statSync(target).isDirectory()) return;
    const descriptor = fs.openSync(target, isWindows ? 'r+' : 'r');
    try {
        fs.fsyncSync(descriptor);
    } finally {
        fs.closeSync(descriptor);
    }
}
