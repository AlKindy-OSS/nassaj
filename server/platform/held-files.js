/**
 * Renaming and deleting on Windows, where an antivirus may hold a new file for some seconds and a
 * running program holds its own (ADR-276 D10 point 5). Elsewhere the work runs once, as it always did.
 */
import fs from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

const HELD = new Set(['EBUSY', 'EPERM', 'EACCES']);
const GIVE_UP_AFTER_MS = 30_000;
const PAUSE_MS = 250;
/** The synchronous form stops the whole server while it waits, so it waits a moment only. */
const SYNC_TRIES = 10;
const SYNC_PAUSE_MS = 50;

/** True when `error` means that another program holds the file, on Windows. */
export function isHeldFile(error) {
    return process.platform === 'win32' && HELD.has(String(error?.code));
}

/**
 * Repeats `work` while a file is held; after `giveUpAfterMs` its last error stands.
 * @template T
 * @param {() => T} work
 * @param {number} [giveUpAfterMs]
 * @returns {Promise<T>}
 */
export async function whileHeld(work, giveUpAfterMs = GIVE_UP_AFTER_MS) {
    const deadline = Date.now() + giveUpAfterMs;
    for (;;) {
        try {
            return work();
        } catch (error) {
            if (!isHeldFile(error) || Date.now() >= deadline) throw error;
        }
        await delay(PAUSE_MS);
    }
}

/**
 * `whileHeld` for synchronous writers: half a second at most.
 * @template T
 * @param {() => T} work
 * @returns {T}
 */
export function whileHeldSync(work) {
    for (let left = SYNC_TRIES; ; left -= 1) {
        try {
            return work();
        } catch (error) {
            if (!isHeldFile(error) || left === 0) throw error;
        }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, SYNC_PAUSE_MS);
    }
}

/**
 * Removes a folder with everything in it, waiting for held files.
 * @param {string} dir
 * @param {number} [giveUpAfterMs]
 * @returns {Promise<void>}
 */
export function removeTree(dir, giveUpAfterMs) {
    return whileHeld(() => fs.rmSync(dir, { recursive: true, force: true }), giveUpAfterMs);
}
