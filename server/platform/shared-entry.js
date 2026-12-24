/**
 * Shared Claude directories and files in a member's tree (ADR-276 D3). A Windows symbolic link
 * needs a privilege, so there a directory becomes a junction and a file a refreshed copy.
 */
import fs from 'node:fs';

export const SHARED_COPY_FAILED = 'platform_shared_copy_failed';

function copyWhenDifferent(target, link) {
    const wanted = fs.readFileSync(target);
    const current = fs.lstatSync(link, { throwIfNoEntry: false });
    if (current?.isFile() && fs.readFileSync(link).equals(wanted)) return;
    fs.copyFileSync(target, link);
}

/** Windows only. A share that cannot be made refuses: a member must not run without it unnoticed. */
export function shareEntryOnWindows(target, link) {
    try {
        if (!fs.statSync(target).isDirectory()) copyWhenDifferent(target, link);
        else if (!fs.lstatSync(link, { throwIfNoEntry: false })) fs.symlinkSync(target, link, 'junction');
    } catch (error) {
        throw new Error(SHARED_COPY_FAILED, { cause: error });
    }
}
