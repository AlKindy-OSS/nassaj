/**
 * hook-node (T-2273, ADR-236): which Node the rendered Claude redaction entries run.
 *
 * `SYSTEM_NODE` whenever it really runs a supported Node: its path outlives nvm versions and the
 * server's own copy. Otherwise the Node this server runs on (the public installer keeps Node in its
 * own folder, so there the fixed path is missing and the hook would do nothing).
 *
 * The check starts one process per file, not per spawn: a definite answer is kept until the file at
 * that path changes; an unfinished one (timeout, no memory) is asked again after a minute.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';

import { SYSTEM_NODE } from './redaction-entries.js';

/** package.json `engines.node` (a test keeps them equal). */
export const SUPPORTED_NODE_RANGE = '>=22 <25';
const [MIN_MAJOR, END_MAJOR] = SUPPORTED_NODE_RANGE.match(/\d+/g).map(Number);
const CHECK_TIMEOUT_MS = 3000;
const RETRY_MS = 60_000;
/** Spawn errors that say something about the file itself; any other says nothing. */
const DEFINITE_ERRORS = new Set(['ENOENT', 'EACCES', 'ENOEXEC']);

/** @type {Map<string, {identity: string, state: 'ok'|'bad'|'unknown', atMs: number}>} */
const checked = new Map();

/** What changes when the file at `file` is replaced, or null when it is not an executable file. */
function identityOf(file) {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    const stat = fs.statSync(file);
    return stat.isFile() ? [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':') : null;
  } catch {
    return null;
  }
}

/** Runs `file` as the hook wrapper would (no inherited environment) and reads its version. */
function runCheck(file) {
  const run = spawnSync(file, ['-p', 'process.versions.node'], { encoding: 'utf8', cwd: '/', env: { PATH: '/usr/bin:/bin' },
    stdio: ['ignore', 'pipe', 'ignore'], timeout: CHECK_TIMEOUT_MS, killSignal: 'SIGKILL' });
  if (run.error) return DEFINITE_ERRORS.has(run.error.code) ? 'bad' : 'unknown';
  if (run.status === null) return 'unknown';
  const major = Number(/^(\d+)\.\d+\.\d+\s*$/.exec(run.stdout)?.[1]);
  return run.status === 0 && major >= MIN_MAJOR && major < END_MAJOR ? 'ok' : 'bad';
}

/**
 * Whether `file` runs a supported Node: `ok`, `bad` (absent, not executable, broken or another
 * version) or `unknown` (the check did not finish).
 * @param {string} [file]
 * @returns {'ok'|'bad'|'unknown'}
 */
export function systemNodeState(file = SYSTEM_NODE) {
  const identity = identityOf(file);
  if (!identity) return 'bad';
  const known = checked.get(file);
  if (known?.identity === identity && (known.state !== 'unknown' || Date.now() - known.atMs < RETRY_MS)) return known.state;
  const state = runCheck(file);
  checked.set(file, { identity, state, atMs: Date.now() });
  return state;
}

/**
 * The Node path to render into the entries.
 * @param {{systemNode?: string, execPath?: string}} [options] `systemNode` is a test seam for the path checked
 * @returns {string} SYSTEM_NODE or `execPath`
 */
export function chooseHookNode({ systemNode = SYSTEM_NODE, execPath = process.execPath } = {}) {
  return execPath === systemNode || systemNodeState(systemNode) === 'ok' ? SYSTEM_NODE : execPath;
}
