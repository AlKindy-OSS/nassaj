// test-file-pool.mjs — run the files of one node test suite several at a time
// (T-2197 phase 2). Used by scripts/run-isolated-node-tests.mjs (test:server,
// test:src) and scripts/run-script-tests.mjs (test:scripts) when
// NASSAJ_TEST_FILE_CONCURRENCY is above 1; at 1 (the runners' default) they run serially as
// before. The release and the green worker launch their suites at 4 (suiteLaunchEnv).
//
// Isolation: each pool worker owns a scratch root `<run root>/worker-<k>`, holding the
// case root of the one file it runs; after the file that worker root must be empty
// again (residue fails the file, as in a serial run). After the whole pool the run
// root itself must hold nothing but the drained worker roots (the parent-root drain,
// qa C7): anything else was written outside every case root and fails the run as a
// failure outside any file (`other`), so the release gate retries the whole suite.
//
// Report: each file's output is buffered and printed as one block (header, its own
// stdout, the exit line and its residue lines) in file order, so the
// `## test:<scope>:<i>/<n>:<f>` / `## test file … exited` report keeps its exact format
// and order. Files on the serial list (fixed ports, writes into the checkout) run
// alone, after the pool.
import { spawn } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { killProcessTree } from './process-tree.mjs';
import { fileExitLine, fileHeader } from './test-file-report.mjs';
import { checkAfterFile, worktreeStatus } from './test-file-residue.mjs';

export const FILE_CONCURRENCY_ENV = 'NASSAJ_TEST_FILE_CONCURRENCY';
export const SERIAL_FILES_ENV = 'NASSAJ_TEST_SERIAL_FILES';
const MAX_WIDTH = 8;
const MEMORY_CEILING = 0.8;
/** How long after a deadline kill the output pipes may stay open before the file is settled anyway. */
const KILL_GRACE_MS = 5000;

/**
 * Files that must never run beside another file of their suite.
 * Fixed ports: the peer-relay seams boot (39998) and the forward facade composition
 * (3312). Writes into the checkout (database/, .artifacts/, .nassaj-local-preview/,
 * checkout mkdtemp roots), as named by the 2.3.3.18 per-file worktree lines and a
 * source search.
 */
export const SERIAL_TEST_FILES = Object.freeze([
    'server/modules/peer-relay/__tests__/peer-relay.test-seams-boot.test.ts',
    'scripts/release-runtime-forward-facade-composition.test.mjs',
    'server/modules/database/connection.legacy-copy.test.ts',
    'server/middleware/c4-review-auth-composition.test.ts',
    'server/bootstrap.pm2-entry.test.js',
    'server/modules/connectors/connector-substrate-only.production.test.ts',
    'server/modules/connectors/connector-user-grant.gate-integration.test.ts',
    'server/modules/connectors/connector-auth-profile.gate-integration.test.ts',
    'server/modules/providers/agent-review.routes.test.ts',
    'server/modules/providers/tests/response-model-history.test.ts',
    'server/modules/providers/list/codex/codex-actor-provenance.test.ts',
    'server/modules/providers/list/claude/__tests__/claude-review-synchronizer.test.ts',
    'server/modules/providers/services/agent-review-ingestor.test.ts',
    'scripts/b977-terminal-recovery.test.mjs',
    'scripts/client-build-atomic.test.mjs',
    'scripts/oid-update-candidate.test.mjs',
    'scripts/client-publication-integration.test.mjs',
    'scripts/lib/client-publication-runtime-rollback.test.mjs',
    // Timing-sensitive (a ~100 ms lease window) under the load of a width-4 run.
    'scripts/pm2-singleton-require-existing.test.mjs',
    // Each compiles the whole server (about 1.5 GiB) and boots it: several at once went over
    // the green worker's memory cap and froze the run (B-2172).
    'server/platform/__tests__/packaged-default.acceptance.test.js',
    'server/platform/__tests__/packaged-desktop.acceptance.test.js',
    'server/platform/__tests__/packaged-desktop.recovery.acceptance.test.js',
    'server/platform/__tests__/packaged-desktop.updates.acceptance.test.js',
    'server/platform/__tests__/packaged-desktop.versions.acceptance.test.js',
    'server/platform/__tests__/packaged-desktop.windows-terminal.acceptance.test.js',
]);

/**
 * A test file whose source names a checkout-relative directory shares it with every
 * other such file (one creates it, another removes it or expects it to exist; the
 * first width-4 run lost 5 test:scripts files to ENOENT under .artifacts/), so it
 * runs alone too, without having to be listed.
 */
const CHECKOUT_DIRECTORY_MARKER = /\.artifacts\b|\.nassaj-local-preview\b|['"`]database['"`/]/;

/** The file width from NASSAJ_TEST_FILE_CONCURRENCY: an integer 1..8, else 1. */
export function fileConcurrency(env = process.env) {
    const value = env[FILE_CONCURRENCY_ENV];
    if (!/^\d+$/.test(value ?? '')) return 1;
    const width = Number(value);
    return width >= 1 && width <= MAX_WIDTH ? width : 1;
}

/** True when `file` (relative to `cwd`) must run alone: listed, or naming a checkout directory. */
export function mustRunAlone(file, serial, cwd = process.cwd()) {
    if (serial.has(file)) return true;
    try {
        return CHECKOUT_DIRECTORY_MARKER.test(readFileSync(path.resolve(cwd, file), 'utf8'));
    } catch {
        return true;
    }
}

/** The built-in serial list plus NASSAJ_TEST_SERIAL_FILES (comma separated). */
export function serialFileSet(env = process.env) {
    const extra = (env[SERIAL_FILES_ENV] ?? '').split(',').map(file => file.trim()).filter(Boolean);
    return new Set([...SERIAL_TEST_FILES, ...extra]);
}

/**
 * Spawn a child and resolve (never reject) once it is gone, with its buffered output
 * (empty when `stdio` is 'inherit'). Past `timeoutMs` its whole process tree is killed;
 * a pipe that something outside the tree still holds cannot delay the result further.
 * @returns {Promise<{status:number|null, signal:string|null, timedOut:boolean, stdout:string, stderr:string}>}
 */
export function spawnBounded(command, args, { env, timeoutMs, stdio = ['ignore', 'pipe', 'pipe'] }) {
    return new Promise((resolve) => {
        const child = spawn(command, args, { env, stdio });
        const out = [];
        const err = [];
        let timedOut = false;
        let grace = null;
        const settle = (status, signal, error) => {
            clearTimeout(timer);
            clearTimeout(grace);
            const stderr = Buffer.concat(err).toString('utf8') + (error ? `\n${error.message}\n` : '');
            resolve({ status, signal, timedOut, stdout: Buffer.concat(out).toString('utf8'), stderr });
        };
        const expire = () => {
            timedOut = true;
            // Once the child has been reaped its pid may belong to someone else.
            if (child.exitCode === null && child.signalCode === null) killProcessTree(child.pid);
            grace = setTimeout(() => {
                child.stdout?.destroy();
                child.stderr?.destroy();
                settle(null, 'SIGKILL', null);
            }, KILL_GRACE_MS);
        };
        const timer = timeoutMs ? setTimeout(expire, timeoutMs) : null;
        child.stdout?.on('data', chunk => out.push(chunk));
        child.stderr?.on('data', chunk => err.push(chunk));
        child.once('error', error => settle(1, null, error));
        child.once('close', (status, signal) => settle(status, signal, null));
    });
}

/** Fraction of RAM in use from /proc/meminfo (1 when unreadable). */
function memoryUsed() {
    try {
        const text = readFileSync('/proc/meminfo', 'utf8');
        const field = name => Number(new RegExp(`^${name}:\\s+(\\d+) kB`, 'm').exec(text)?.[1]);
        return 1 - field('MemAvailable') / field('MemTotal');
    } catch {
        return 1;
    }
}

/**
 * Run `files` at most `width` at once (serial files alone, afterwards) and print each
 * file's block in file order. `runFile(file, index, workerRoot)` runs one file with
 * its case root inside `workerRoot` and resolves with { failed, out, err }.
 * @returns {Promise<{failed:number, stray:string[]}>} failed files, and what the
 *   parent-root drain found in `runRoot` outside the worker roots
 */
export async function runFilePool({ files, width, isSerial, runRoot, runFile, print,
    memoryHigh = () => memoryUsed() >= MEMORY_CEILING, pollMs = 2000 }) {
    const roots = Array.from({ length: width }, (_, k) => path.join(runRoot, `worker-${k + 1}`));
    for (const root of roots) mkdirSync(root, { mode: 0o700 });
    const blocks = new Map();
    let printed = 0;
    let failed = 0;
    let running = 0;
    const complete = (index, block) => {
        if (block.failed) failed += 1;
        blocks.set(index, block);
        for (; blocks.has(printed); printed += 1) { print(blocks.get(printed)); blocks.delete(printed); }
    };
    const runOne = async (index, root) => {
        running += 1;
        try { complete(index, await runFile(files[index], index, root)); } finally { running -= 1; }
    };
    const pooled = files.map((file, index) => index).filter(index => !isSerial(files[index]));
    let next = 0;
    await Promise.all(roots.map(async (root) => {
        while (next < pooled.length) {
            // Re-check after every wait: another worker may have taken the last file (B-2176).
            if (running > 0 && memoryHigh()) { await sleep(pollMs); continue; }
            const index = pooled[next];
            next += 1;
            await runOne(index, root);
        }
    }));
    for (const [index, file] of files.entries()) if (isSerial(file)) await runOne(index, roots[0]);
    return { failed, stray: strayEntries(runRoot, roots) };
}

/** Everything in `runRoot` but the (empty) worker roots. */
function strayEntries(runRoot, roots) {
    const names = new Set(roots.map(root => path.basename(root)));
    const stray = readdirSync(runRoot).filter(name => !names.has(name));
    for (const root of roots) stray.push(...readdirSync(root).map(name => `${path.basename(root)}/${name}`));
    return stray.sort();
}

/**
 * Run a suite's files through runFilePool and print its per-file report. `prepare(file,
 * workerRoot)` lays out the file's case root inside `workerRoot` and returns
 * { args, env, timeoutMs?, cleanup() }; the child is `process.execPath args`.
 * Returns the counts for the run summary: failed files, and `other` = 1 when the
 * parent-root drain found anything.
 * @returns {Promise<{failed:number, other:number}>}
 */
export async function runSuiteFilesPooled({ scope, files, width, runRoot, cwd, prepare, serial = serialFileSet() }) {
    let worktree = worktreeStatus(cwd);
    const runFile = async (file, index, workerRoot) => {
        const lines = [fileHeader(scope, index + 1, files.length, file)];
        const { args, env, timeoutMs, cleanup } = prepare(file, workerRoot);
        // A runner the file starts itself (a runner test) runs serially unless it asks.
        const childEnv = { ...env };
        delete childEnv[FILE_CONCURRENCY_ENV];
        delete childEnv[SERIAL_FILES_ENV];
        const result = await spawnBounded(process.execPath, args, { env: childEnv, timeoutMs });
        let err = result.stderr;
        if (result.timedOut || result.signal) {
            err += `## test file ${file} exceeded ${timeoutMs}ms or died by ${result.signal ?? 'timeout'}\n`;
        }
        lines.push(result.stdout.replace(/\n?$/, ''), fileExitLine(file, result.status ?? result.signal ?? 'unknown'));
        cleanup();
        const check = checkAfterFile({ file, scratchRoot: workerRoot, cwd, worktreeBefore: worktree,
            log: line => lines.push(line) });
        worktree = check.worktree ?? worktree;
        return { failed: result.status !== 0 || check.residue, out: `${lines.join('\n')}\n`, err };
    };
    const print = (block) => { process.stdout.write(block.out); if (block.err) process.stderr.write(block.err); };
    const { failed, stray } = await runFilePool({ files, width, runRoot, runFile, print,
        isSerial: file => mustRunAlone(file, serial, cwd) });
    if (stray.length) console.log(`## test run left residue outside every case root: ${JSON.stringify(stray.slice(0, 20))}`);
    return { failed, other: stray.length ? 1 : 0 };
}
