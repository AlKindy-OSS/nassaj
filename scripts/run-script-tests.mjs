#!/usr/bin/env node
// run-script-tests.mjs — the test:scripts runner (T-2182; it was an inline shell loop
// in package.json). Usage:
//
//   run-script-tests.mjs <scratch-root> [extra-file...] [-- file...]
//
// <scratch-root> is the empty directory package.json's test:scripts owns (and removes).
// With no file after `--`, it runs every scripts/**/*.test.mjs (find -type f order under
// LC_ALL=C) and then the extra files; with files after `--` (the release gate's per-file
// retry), only those. Each file runs alone with a fresh HOME (and CLAUDE_CONFIG_DIR) and a
// fresh TMPDIR = NASSAJ_TEST_TMP, both removed afterwards, so no file sees another file's
// state (qa I1). The TMPDIR is a case root inside the scratch root; anything else left in
// the scratch root FAILS the file. The HOME is made under NASSAJ_TEST_HOME_ROOT (set by
// run-without-core, beside its throwaway home), so it stays outside the checkout as before:
// a checkout under /home/* must not turn the test HOME into a /home/* path, which tests
// such as update-lab/bridge-rehearsal.test.mjs read as a real host home. Without that
// variable (a direct run) the HOME goes into the case root. The per-file report
// (scripts/lib/test-file-report.mjs) ends with a summary line. Each file has a deadline,
// NASSAJ_TEST_FILE_TIMEOUT_MS (default 10 minutes, as run-isolated-node-tests.mjs): a file
// past it is killed with its whole process tree and counted failed (B-1440).
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildIsolatedTestEnv } from './lib/isolated-test-env.mjs';
import { discoverScriptTests } from './lib/script-test-discovery.mjs';
import { fileExitLine, fileHeader, runSummaryLine } from './lib/test-file-report.mjs';
import { killProcessTree } from './lib/process-tree.mjs';
import { printGuardLimits, reportGuard } from './lib/test-report-guard.mjs';
import { checkAfterFile, removeOwnedTree, worktreeStatus } from './lib/test-file-residue.mjs';
import { fileConcurrency, runSuiteFilesPooled } from './lib/test-file-pool.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
// Present in every checkout that has script tests; its absence means a wrong cwd.
const SENTINEL = 'scripts/server-build-atomic.test.mjs';
const DEFAULT_FILE_TIMEOUT_MS = 10 * 60 * 1000;

/** The per-file deadline from NASSAJ_TEST_FILE_TIMEOUT_MS (a positive integer), else the default. */
function fileTimeoutMs(env = process.env) {
    const value = env.NASSAJ_TEST_FILE_TIMEOUT_MS;
    return /^[1-9]\d*$/.test(value ?? '') ? Number(value) : DEFAULT_FILE_TIMEOUT_MS;
}

/** Split argv into the scratch root, the default-run extras and the requested files. */
function parseArguments(argv) {
    const [scratchRoot, ...rest] = argv;
    const marker = rest.indexOf('--');
    return {
        scratchRoot,
        extras: marker === -1 ? rest : rest.slice(0, marker),
        requested: marker === -1 ? [] : rest.slice(marker + 1),
    };
}

/** Exit 2 unless the scratch root is an existing, empty directory. */
function assertEmptyScratch(scratchRoot) {
    if (!scratchRoot || !statSync(scratchRoot, { throwIfNoEntry: false })?.isDirectory()
        || readdirSync(scratchRoot).length > 0) {
        console.error('run-script-tests: the scratch root must be an existing, empty directory');
        process.exit(2);
    }
}

/**
 * Lay out one file's case: a fresh HOME and a fresh TMPDIR (disjoint, as in
 * run-isolated-node-tests.mjs), the TMPDIR inside `root`. Returns its node arguments
 * (with the report guard, B-2146), env and cleanup.
 */
function prepareCase(file, root) {
    const caseRoot = mkdtempSync(path.join(root, 'case-'));
    const homeRoot = process.env.NASSAJ_TEST_HOME_ROOT
        ? mkdtempSync(path.join(process.env.NASSAJ_TEST_HOME_ROOT, 'case-home-')) : caseRoot;
    const caseHome = path.join(homeRoot, 'home');
    const caseTmp = path.join(caseRoot, 'tmp');
    mkdirSync(caseHome, { mode: 0o700 });
    mkdirSync(caseTmp, { mode: 0o700 });
    const guard = reportGuard(file);
    const env = { ...buildIsolatedTestEnv(process.env, caseHome), TMPDIR: caseTmp, NASSAJ_TEST_TMP: caseTmp, ...guard.env };
    const cleanup = () => {
        removeOwnedTree(caseRoot);
        if (homeRoot !== caseRoot) removeOwnedTree(homeRoot);
    };
    return { args: [...guard.args, file], env, cleanup, timeoutMs: fileTimeoutMs() };
}

/** Kill a detached child's whole process group (the file and anything it started). */
function killGroup(child) {
    try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ }
}

/**
 * Run node with `args` in its own process group; past `timeoutMs` its process tree is killed.
 * Resolves with { status, signal, timedOut }. A runner interrupt takes the group down too.
 */
function spawnBounded(args, env, timeoutMs) {
    return new Promise((resolve) => {
        const child = spawn(process.execPath, args, { env, stdio: 'inherit', detached: true });
        let timedOut = false;
        const timer = setTimeout(() => { timedOut = true; killProcessTree(child.pid); }, timeoutMs);
        const onInterrupt = (signal) => { killGroup(child); process.exit(signal === 'SIGINT' ? 130 : 143); };
        process.once('SIGINT', onInterrupt).once('SIGTERM', onInterrupt);
        const settle = (status, signal) => {
            clearTimeout(timer);
            process.off('SIGINT', onInterrupt).off('SIGTERM', onInterrupt);
            resolve({ status, signal, timedOut });
        };
        child.once('error', () => settle(1, null));
        child.once('exit', settle);
    });
}

/** Run one file in its own case; returns its exit status (null when killed). */
async function runFile(file, index, total, scratchRoot) {
    const { args, env, cleanup, timeoutMs } = prepareCase(file, scratchRoot);
    console.log(fileHeader('scripts', index + 1, total, file));
    const result = await spawnBounded(args, env, timeoutMs);
    if (result.timedOut) console.error(`## test file ${file} exceeded ${timeoutMs}ms; its process tree was killed`);
    console.log(fileExitLine(file, result.status ?? result.signal ?? 'unknown'));
    cleanup();
    return result.status;
}

/** Run every file one at a time; returns the number of failed files. */
async function runSerially(files, scratchRoot) {
    let failed = 0;
    let worktree = worktreeStatus(process.cwd());
    for (const [index, file] of files.entries()) {
        const status = await runFile(file, index, files.length, scratchRoot);
        const check = checkAfterFile({ file, scratchRoot, cwd: process.cwd(), worktreeBefore: worktree,
            log: line => console.log(line) });
        worktree = check.worktree;
        if (status !== 0 || check.residue) failed += 1;
    }
    return { failed, other: 0 };
}

/**
 * Run every file (NASSAJ_TEST_FILE_CONCURRENCY at once, T-2197), then the crash-artifact
 * check; print the summary and return the exit code.
 */
async function runAll(files, scratchRoot) {
    const width = fileConcurrency();
    printGuardLimits();
    const run = width > 1
        ? await runSuiteFilesPooled({ scope: 'scripts', files, width, runRoot: scratchRoot, cwd: process.cwd(),
            prepare: prepareCase })
        : await runSerially(files, scratchRoot);
    // Its output goes through this process: written straight to a shared pipe, it would land
    // inside a report line that is still queued (B-2146).
    const crash = spawnSync(process.execPath, [path.join(HERE, 'check-crash-artifacts.mjs')],
        { stdio: ['ignore', 'pipe', 'inherit'] });
    process.stdout.write(crash.stdout ?? '');
    const other = crash.status === 0 && run.other === 0 ? 0 : 1;
    console.log(runSummaryLine({ files: files.length, failed: run.failed, other }));
    return run.failed || other ? 1 : 0;
}

const { scratchRoot, extras, requested } = parseArguments(process.argv.slice(2));
assertEmptyScratch(scratchRoot);
let files = requested;
if (files.length === 0) {
    if (!existsSync(SENTINEL)) {
        console.error(`run-script-tests: ${SENTINEL} is missing; run from the repository root`);
        process.exit(1);
    }
    files = [...discoverScriptTests('scripts'), ...extras];
}
// Not process.exit(): it would drop the part of a pooled report still queued for a pipe (B-2146).
process.exitCode = await runAll(files, scratchRoot);
