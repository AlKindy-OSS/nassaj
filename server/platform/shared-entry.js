/**
 * Shared Claude directories and files in a member's tree (ADR-276 D3). A Windows symbolic link needs a
 * privilege that an ordinary user lacks, so there a directory becomes a junction and a file a refreshed
 * copy. Never a hard link: Claude replaces files by rename, which would leave it on the old content.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';

import { whileHeldSync } from './held-files.js';
import { renameOverReadOnly } from './replace-read-only.js';

export const SHARED_COPY_FAILED = 'platform_shared_copy_failed';

/** Our copies are read-only; a file that is not is somebody's own. */
const isOurCopy = (stat) => Boolean(stat?.isFile() && !(stat.mode & 0o222));

/** Puts `bytes` at `file` in one step; a link there is replaced, never written through. */
function putReadOnlyFile(file, bytes) {
    const staged = `${file}.${process.pid}-${crypto.randomBytes(4).toString('hex')}.tmp`;
    try {
        fs.writeFileSync(staged, bytes, { flag: 'wx', mode: 0o600 });
        fs.chmodSync(staged, 0o444);
        renameOverReadOnly(staged, file);
    } finally {
        fs.rmSync(staged, { force: true });
    }
}

/** Renames a file that the user wrote to the first free name beside it. */
function setAside(file) {
    let spare = `${file}.own`;
    for (let number = 2; fs.lstatSync(spare, { throwIfNoEntry: false }); number += 1) spare = `${file}.own-${number}`;
    whileHeldSync(() => fs.renameSync(file, spare));
    console.warn('[shared-entry] a file of the user gave way to the shared one and was kept', { spare });
}

function copyWhenDifferent(source, copy) {
    const wanted = fs.readFileSync(source);
    const current = fs.lstatSync(copy, { throwIfNoEntry: false });
    const isSame = Boolean(current?.isFile()) && fs.readFileSync(copy).equals(wanted);
    if (isSame && isOurCopy(current)) return;
    if (current?.isFile() && !isSame && !isOurCopy(current)) setAside(copy);
    putReadOnlyFile(copy, wanted);
}

function removeOurCopy(copy) {
    if (isOurCopy(fs.lstatSync(copy, { throwIfNoEntry: false }))) fs.unlinkSync(copy);
}

/**
 * Windows only: makes `link` show `target`, and takes our copy of a file back when `target` is gone.
 * A share that cannot be made refuses: a member must not run without it unnoticed.
 */
export function shareEntryOnWindows(target, link) {
    try {
        const shared = fs.statSync(target, { throwIfNoEntry: false });
        if (!shared) removeOurCopy(link);
        else if (!shared.isDirectory()) copyWhenDifferent(target, link);
        else if (!fs.lstatSync(link, { throwIfNoEntry: false })) fs.symlinkSync(target, link, 'junction');
    } catch (error) {
        throw new Error(SHARED_COPY_FAILED, { cause: error });
    }
}

/** True when `link` leads to `target`. Windows may spell the path of a junction differently, so there the folders are compared. */
export function linkLeadsTo(link, target) {
    if (process.platform !== 'win32') return fs.readlinkSync(link) === target;
    try {
        return fs.realpathSync(link) === fs.realpathSync(target);
    } catch {
        return false; // the link leads nowhere
    }
}

/**
 * Windows only: keeps `copy` equal to `source`, and removes it when the source is gone. The copy is
 * read-only, so an edit fails where it is made instead of being lost at the next refresh, and a file
 * that is not read-only is somebody's own: it is left alone.
 */
export function refreshReadOnlyCopy(source, copy) {
    const current = fs.lstatSync(copy, { throwIfNoEntry: false });
    if (current && !current.isSymbolicLink() && !isOurCopy(current)) return;
    if (fs.existsSync(source)) copyWhenDifferent(source, copy);
    else removeOurCopy(copy);
}
