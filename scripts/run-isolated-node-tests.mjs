#!/usr/bin/env node

import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { buildIsolatedTestEnv } from './lib/isolated-test-env.mjs';
import { fileExitLine, fileHeader, runSummaryLine } from './lib/test-file-report.mjs';
import { checkAfterFile, removeOwnedTree, worktreeStatus } from './lib/test-file-residue.mjs';
import { discoverNodeSuiteFiles, selectNodeSuiteFiles } from './lib/suite-test-files.mjs';
import { fileConcurrency, runSuiteFilesPooled } from './lib/test-file-pool.mjs';

const scope = process.argv[2];
// One hung test file must fail fast instead of holding a release run open for hours.
const FILE_TIMEOUT_MS = Number(process.env.NASSAJ_TEST_FILE_TIMEOUT_MS || 10 * 60 * 1000);
if (!['server', 'src'].includes(scope)) {
  console.error('usage: run-isolated-node-tests.mjs <server|src>');
  process.exit(2);
}

const requestedFiles = process.argv.slice(3);
// The discovery is shared with the release gate's green-record check (T-2197).
const files = requestedFiles.length > 0
  ? selectNodeSuiteFiles(scope, requestedFiles)
  : discoverNodeSuiteFiles(scope);

if (files.length === 0) {
  console.log(`test:${scope}: no node:test files`);
  process.exit(0);
}

// Non-provider roots that point at real operator state. Provider credentials and
// credential roots are dropped by buildIsolatedTestEnv (B-1420, B-1771).
const INHERITED_STATE_ROOT_KEYS = ['WORKSPACES_ROOT', 'WORKFLOW_SUPERVISOR_STATE_DIR'];

/**
 * Every inherited NASSAJ_* variable may name a live root (repo, deploy, governance,
 * connector keys...), so all are dropped except test knobs (NASSAJ_TEST_*); the
 * runner re-adds the ones it owns per case.
 */
function stripInheritedStateRoots(env) {
  for (const key of INHERITED_STATE_ROOT_KEYS) delete env[key];
  for (const key of Object.keys(env)) {
    if (key.startsWith('NASSAJ_') && !key.startsWith('NASSAJ_TEST_')) delete env[key];
  }
  return env;
}

/**
 * Lay out one test file's case root (HOME, TMPDIR, database) inside `root` and return
 * the child's arguments, environment, deadline and cleanup.
 */
function prepareCase(file, root) {
  const caseRoot = mkdtempSync(path.join(root, 'case-'));
  // HOME and TMPDIR are disjoint siblings, as on a real host: tests assert that
  // home-derived paths stay out of os.tmpdir() and that tmp paths are not in HOME.
  const caseHome = path.join(caseRoot, 'home');
  const caseTmp = path.join(caseRoot, 'tmp');
  mkdirSync(caseHome, { mode: 0o700 });
  mkdirSync(caseTmp, { mode: 0o700 });
  const env = {
    // B-1420/B-1771: HOME, CLAUDE_CONFIG_DIR and every provider root derive from
    // the case home; no provider credential is inherited. Inheriting the
    // operator's values let fixtures write into live trees (a member's Claude
    // login was overwritten on 2026-11-09).
    ...buildIsolatedTestEnv(stripInheritedStateRoots({ ...process.env }), caseHome),
    DATABASE_PATH: path.join(caseRoot, 'auth.db'),
    TMPDIR: caseTmp,
    // T-1871: harness snapshots, spawn ledger and ack key stay inside the case.
    NASSAJ_HARNESS_DATA_HOME: caseRoot,
    // The workspace validator defaults to HOME; fixtures create project dirs under
    // the repo checkout, so the checkout (not the operator home) is the root.
    WORKSPACES_ROOT: process.cwd(),
  };
  if (scope === 'server') env.TSX_TSCONFIG_PATH = path.resolve('server/tsconfig.json');

  // This fixture owns a stricter HOME/JWT/disk setup and its existing 45-second child deadline.
  const args = file === 'server/modules/providers/tests/memory-budget-full-router.test.ts'
    ? [path.resolve('tests/helpers/memory-c0-full-router-runner.mjs')]
    : ['--import', 'tsx', '--experimental-test-module-mocks', '--test-force-exit', '--test', file];
  return { args, env, timeoutMs: FILE_TIMEOUT_MS, cleanup: () => removeOwnedTree(caseRoot) };
}

/**
 * Run one test file in its own case root and print its header and exit line.
 * Returns the child's exit status (null when it was killed).
 */
function runFile(file, index, runRoot) {
  const { args, env, cleanup } = prepareCase(file, runRoot);
  console.log(fileHeader(scope, index + 1, files.length, file));
  const result = spawnSync(process.execPath, args, { env, stdio: 'inherit', timeout: FILE_TIMEOUT_MS, killSignal: 'SIGKILL' });
  if (result.error?.code === 'ETIMEDOUT' || result.signal) {
    console.error(`## test file ${file} exceeded ${FILE_TIMEOUT_MS}ms or died by ${result.signal ?? 'timeout'}`);
  }
  // B-1436: one exit line per file, at line start on stdout, so the release gate
  // names a file that failed without any `not ok` (a crash on import, a hook).
  console.log(fileExitLine(file, result.status ?? result.signal ?? 'unknown'));
  cleanup();
  return result.status;
}

/** Run every file one at a time; returns the summary counts. */
function runSerially(runRoot) {
  let failedFiles = 0;
  // T-2182: after each file the shared run root must be empty again (residue FAILS
  // the file), and new checkout entries are reported for the release gate.
  let worktree = worktreeStatus(process.cwd());
  for (const [index, file] of files.entries()) {
    const status = runFile(file, index, runRoot);
    const check = checkAfterFile({ file, scratchRoot: runRoot, cwd: process.cwd(), worktreeBefore: worktree,
      log: line => console.log(line) });
    worktree = check.worktree;
    if (status !== 0 || check.residue) failedFiles += 1;
  }
  return { failed: failedFiles, other: 0 };
}

const temporaryParent = process.env.NASSAJ_TEST_TEMP_ROOT || process.env.RUNNER_TEMP || os.tmpdir();
const runRoot = mkdtempSync(path.join(temporaryParent, `nassaj-${scope}-tests-`));
const width = fileConcurrency();
let run;

try {
  // T-2197: NASSAJ_TEST_FILE_CONCURRENCY > 1 runs files at once in per-worker roots.
  run = width > 1
    ? await runSuiteFilesPooled({ scope, files, width, runRoot, cwd: process.cwd(), prepare: prepareCase })
    : runSerially(runRoot);
} finally {
  rmSync(runRoot, { recursive: true, force: true });
}

console.log(runSummaryLine({ files: files.length, failed: run.failed, other: run.other }));
process.exit(run.failed || run.other ? 1 : 0);
