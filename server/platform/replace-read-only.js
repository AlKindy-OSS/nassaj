/**
 * Replacing a read-only file (T-2255). On Linux only the folder's permission counts for a rename. Windows
 * refuses a rename over a file that carries the read-only mark, which is what mode 0444 becomes there.
 */
import fs from 'node:fs';

import { whileHeldSync } from './held-files.js';

/**
 * Renames `source` over `target`; on Windows the read-only mark of the old file is taken off first, and
 * put back when the rename is refused: the mark tells our own copies from a file of the user.
 */
export function renameOverReadOnly(source, target) {
    const old = process.platform === 'win32' ? fs.lstatSync(target, { throwIfNoEntry: false }) : undefined;
    if (!old?.isFile()) {
        whileHeldSync(() => fs.renameSync(source, target));
        return;
    }
    fs.chmodSync(target, 0o600);
    try {
        whileHeldSync(() => fs.renameSync(source, target));
    } catch (error) {
        fs.chmodSync(target, old.mode);
        throw error;
    }
}
