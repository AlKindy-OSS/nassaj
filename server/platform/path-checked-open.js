/**
 * Everyday reads on a platform without pinned descriptors (ADR-276 D3, trust mode `path-checked`).
 *
 * Every component of the path is `lstat`ed and links (junctions included) are rejected, the real
 * path must stay inside the root, and the opened file must be the object that was checked, before
 * and after the open. Weaker than a pinned read: a directory swapped and swapped back between two
 * steps is not seen. It is therefore never reported as "no-follow verified".
 */
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

/** A refused path check; `reason` uses the vocabulary of the pinned reader and carries no path. */
export class PathCheckError extends Error {
    constructor(reason) {
        super(`path check refused: ${reason}`);
        this.name = 'PathCheckError';
        this.reason = reason;
    }
}

function refusalOf(error) {
    if (error instanceof PathCheckError) return error;
    if (error?.code === 'ENOENT') return new PathCheckError('missing');
    return new PathCheckError(error?.code === 'EACCES' || error?.code === 'EPERM' ? 'unreadable' : 'io_error');
}

function isInside(root, target) {
    const relative = path.relative(root, target);
    return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

/** The path itself and every directory above it, outermost first. */
function componentsOf(target) {
    const { root } = path.parse(target);
    const names = target.slice(root.length).split(path.sep);
    return names.map((_name, index) => path.join(root, ...names.slice(0, index + 1)));
}

/** Links rejected in every component, containment after resolution; returns the leaf's `lstat`. */
function checkPath(target, kind, root) {
    if (!path.isAbsolute(target) || path.resolve(target) !== target) throw new PathCheckError('not_absolute');
    if (root && !isInside(root, target)) throw new PathCheckError('outside_root');
    let stat;
    for (const component of componentsOf(target)) {
        stat = fsSync.lstatSync(component, { bigint: true });
        if (stat.isSymbolicLink()) throw new PathCheckError('symlink');
    }
    if (root && !isInside(fsSync.realpathSync(root), fsSync.realpathSync(target))) throw new PathCheckError('outside_root');
    if (kind === 'file' ? !stat.isFile() : !stat.isDirectory()) throw new PathCheckError('wrong_kind');
    return stat;
}

/** Check a path without opening it: the only check a directory can get, as Windows opens none. */
export function assertPathChecked(target, kind, { root } = {}) {
    try {
        return checkPath(target, kind, root);
    } catch (error) {
        throw refusalOf(error);
    }
}

/** True while `target` still passes the check and names the object of `stat`. */
export function stillPathChecked(target, stat) {
    try {
        const named = checkPath(target, 'file');
        return named.dev === stat.dev && named.ino === stat.ino;
    } catch {
        return false;
    }
}

function admit(opened, named, target, singleLink) {
    if (!opened.isFile() || opened.dev !== named.dev || opened.ino !== named.ino || !stillPathChecked(target, opened)) {
        throw new PathCheckError('changed_during_open');
    }
    if (singleLink && opened.nlink !== 1n) throw new PathCheckError('multiply_linked');
    return opened;
}

/**
 * Open a regular file for reading. `checkpoint` runs after the check and may throw; `track` owns
 * the handle from its first instant; `release` closes a handle refused after the open.
 */
export async function openPathChecked(target, { root, singleLink = false, checkpoint, track, release } = {}) {
    const named = assertPathChecked(target, 'file', { root });
    checkpoint?.();
    const handle = await fs.open(target, 'r').catch((error) => { throw refusalOf(error); });
    track?.(handle);
    try {
        const stat = admit(await handle.stat({ bigint: true }), named, target, singleLink);
        checkpoint?.();
        return { handle, realpath: target, stat };
    } catch (error) {
        await (release ?? ((owned) => owned.close()))(handle).catch(() => undefined);
        throw error;
    }
}

/** Synchronous single-link open; the caller owns and closes `fd`. */
export function openPathCheckedSync(target) {
    const named = assertPathChecked(target, 'file');
    const fd = fsSync.openSync(target, 'r');
    try {
        return { fd, realpath: target, stat: admit(fsSync.fstatSync(fd, { bigint: true }), named, target, true) };
    } catch (error) {
        fsSync.closeSync(fd);
        throw error;
    }
}
