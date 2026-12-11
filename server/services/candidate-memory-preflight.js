/**
 * B-1948: the free-memory pre-flight of a node's release-candidate build.
 *
 * The candidate build runs Vite with a VITE_HEAP_LIMIT_MB heap plus about
 * VITE_NON_HEAP_OVERHEAD_MB of non-heap memory. On a host whose MemAvailable is
 * below that sum the kernel OOM killer may pick the live server instead of the
 * build, so the build is refused up front with a named, owner-readable reason.
 */
import fs from 'fs';

import { VITE_HEAP_LIMIT_MB, VITE_NON_HEAP_OVERHEAD_MB } from '../../scripts/lib/vite-build-memory.mjs';

const MIB = 1024 * 1024;
const MEM_AVAILABLE = /^MemAvailable:\s+(\d+)\s*kB\s*$/m;

/** Bytes a candidate build needs free before it starts: the Vite heap limit plus its non-heap overhead. */
export const CANDIDATE_BUILD_MEMORY_NEED_BYTES = (VITE_HEAP_LIMIT_MB + VITE_NON_HEAP_OVERHEAD_MB) * MIB;

/**
 * MemAvailable from /proc/meminfo in bytes, or null when it cannot be read.
 * Null (not 0) keeps "unmeasurable" distinct from "no memory".
 * @param {(file: string, encoding: string) => string} [readFile]
 * @returns {number|null}
 */
export function readMemAvailableBytes(readFile = fs.readFileSync) {
    try {
        const match = MEM_AVAILABLE.exec(readFile('/proc/meminfo', 'utf8'));
        return match ? Number(match[1]) * 1024 : null;
    } catch {
        return null;
    }
}

function defaultError(code, message, status, details) {
    return Object.assign(new Error(message), { code, status, details });
}

function safeRead(readMemAvailable) {
    try {
        const value = readMemAvailable();
        return Number.isSafeInteger(value) && value >= 0 ? value : null;
    } catch {
        return null;
    }
}

/**
 * Refuse a candidate build when free memory is below CANDIDATE_BUILD_MEMORY_NEED_BYTES.
 *
 * Fails OPEN on an unmeasurable host: the skip is reported through `onOutput`
 * and the build proceeds (its heap stays capped by VITE_HEAP_LIMIT_MB).
 * @param {() => number|null} readMemAvailable bytes, or null when unknown
 * @param {(line: string) => void} [onOutput] the job's live log
 * @param {(code: string, message: string, status: number, details: object) => Error} [createError]
 * @returns {{checked: boolean, availableBytes: number|null, requiredBytes: number}}
 * @throws {Error} code `candidate_memory_insufficient`, status 507, details with both byte counts
 */
export function assertCandidateBuildMemory(readMemAvailable, onOutput = undefined, createError = defaultError) {
    const requiredBytes = CANDIDATE_BUILD_MEMORY_NEED_BYTES;
    const availableBytes = safeRead(readMemAvailable);
    if (availableBytes === null) {
        onOutput?.('memory pre-flight skipped: MemAvailable could not be read; building without the check\n');
        return { checked: false, availableBytes: null, requiredBytes };
    }
    if (availableBytes >= requiredBytes) return { checked: true, availableBytes, requiredBytes };
    const free = Math.floor(availableBytes / MIB);
    const needed = Math.ceil(requiredBytes / MIB);
    throw createError('candidate_memory_insufficient',
        `Not enough free memory to build the update: ${free} MiB free, ${needed} MiB needed. `
        + 'Free memory on the server (close idle sessions or programs) or retry later. '
        + 'The running version was not changed.',
        507, { availableBytes: free * MIB, requiredBytes });
}
