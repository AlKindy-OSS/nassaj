// script-test-discovery.mjs — which files the test:scripts runner (scripts/run-script-tests.mjs)
// runs by default (T-2182). Shared with the tests so a contract such as "test:scripts runs
// scripts/server-build-atomic.test.mjs" is checked against the runner's real discovery.
import { readdirSync } from 'node:fs';

/** Every regular `*.test.mjs` below `directory`, symlinks not followed (find -type f). */
function findScriptTests(directory) {
    const found = [];
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const target = `${directory}/${entry.name}`;
        if (entry.isDirectory()) found.push(...findScriptTests(target));
        else if (entry.isFile() && entry.name.endsWith('.test.mjs')) found.push(target);
    }
    return found;
}

/** Byte order, as LC_ALL=C sort (the paths are ASCII). */
function byteOrder(left, right) {
    return Buffer.compare(Buffer.from(left), Buffer.from(right));
}

/**
 * The default test:scripts file list below `directory`, in `find -type f | LC_ALL=C sort` order.
 * @param {string} directory the scripts directory, as the paths should be printed
 * @returns {string[]} every `*.test.mjs` path below it
 */
export function discoverScriptTests(directory) {
    return findScriptTests(directory).sort(byteOrder);
}
