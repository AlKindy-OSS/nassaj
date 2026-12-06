/**
 * B-1838 — the standalone supervisor (workflow-supervisor.service) must load the
 * same environment the app loads (server/load-env.js) and must refuse to run
 * when its database cannot be resolved, instead of failing every ownership check.
 *
 * The live unit sets only WORKFLOW_SUPERVISOR; DATABASE_PATH lives in the app
 * root `.env`, which only load-env.js reads. Before the fix the supervisor never
 * imported load-env, so every sessionsDb/projectsDb call threw
 * "DATABASE_PATH is not configured" and each delivery was refused.
 *
 * The real supervisor entry runs in child processes (load-env is an import side
 * effect and ESM modules evaluate once per process).
 */

import assert from 'node:assert/strict';
import { spawn, spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import test, { after, describe } from 'node:test';

// eslint-disable-next-line boundaries/no-unknown -- the shared .env grammar the app loader uses.
import { applyEnvContent } from '../../../utils/env-file.js';
// eslint-disable-next-line boundaries/no-unknown -- the server's own .env loader under test.
import { loadAppEnv } from '../../../app-env.js';
// eslint-disable-next-line boundaries/dependencies -- the app's DB path resolver leaf, compared against.
import { resolveDatabaseFilePath } from '../../database/database-path.js';
import { resolveSupervisorDatabase } from '../supervisor-env.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..', '..', '..');
const SUPERVISOR = path.join(import.meta.dirname, '..', 'supervisor.ts');
const APP_ENV = path.join(REPO_ROOT, 'server', 'app-env.js');
const scratch = mkdtempSync(path.join(process.env.TMPDIR || '/var/tmp', 'b1838-'));
after(() => rmSync(scratch, { recursive: true, force: true }));

/** A child env with no DATABASE_PATH, no test-runtime marker, HOME in scratch. */
function childEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: scratch };
  delete env.DATABASE_PATH;
  delete env.NODE_TEST_CONTEXT;
  delete env.NODE_ENV;
  delete env.WORKFLOW_SUPERVISOR;
  env.WORKFLOW_SUPERVISOR_STATE_DIR = path.join(scratch, 'state');
  return { ...env, ...extra };
}

function runNode(
  args: string[], env: NodeJS.ProcessEnv, timeout = 30_000,
): SpawnSyncReturns<string> {
  return spawnSync(process.execPath, ['--import', 'tsx', ...args], {
    cwd: REPO_ROOT, env, encoding: 'utf8', timeout, killSignal: 'SIGKILL',
  });
}

/**
 * Run runSupervisor() with the app env loader replaced by one that exits 9, the
 * stand-in for a fatal .env read error (load-env exits 1 on EACCES/EISDIR).
 */
function runWithFatalEnvLoader(env: NodeJS.ProcessEnv): SpawnSyncReturns<string> {
  const appEnv = JSON.stringify(pathToFileURL(APP_ENV).href);
  const sup = JSON.stringify(pathToFileURL(SUPERVISOR).href);
  const script =
    `import { mock } from 'node:test';` +
    `mock.module(${appEnv}, { namedExports: { loadAppEnv() {` +
    `  console.error('ENV_LOADER_CALLED'); process.exit(9);` +
    `} } });` +
    `const { runSupervisor } = await import(${sup});` +
    `await runSupervisor();`;
  return runNode(
    ['--experimental-test-module-mocks', '--input-type=module', '--eval', script], env);
}

/**
 * B-1843: run a supervisor child until a stdout line matches `pattern`, then
 * SIGKILL it (the enabled loop never exits on its own). Bounded by `timeoutMs`.
 */
function runUntilLine(
  args: string[], env: NodeJS.ProcessEnv, pattern: RegExp, timeoutMs = 30_000,
): Promise<{ stdout: string; stderr: string; line: string | null }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--import', 'tsx', ...args], { cwd: REPO_ROOT, env });
    let stdout = '';
    let stderr = '';
    let line: string | null = null;
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      stdout += chunk;
      line ??= stdout.split('\n').find((l) => pattern.test(l)) ?? null;
      if (line) child.kill('SIGKILL');
    });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
    child.on('close', () => { clearTimeout(timer); resolve({ stdout, stderr, line }); });
  });
}

/**
 * Env keys a module of the supervisor graph reads at import time (B-1843 probe set).
 * A sample taken from a one-off Proxy probe, not an exhaustive list: the dynamic
 * import in supervisor.ts is what defers every such read, this only spot-checks it.
 */
const IMPORT_TIME_KEYS = [
  'WORKFLOW_SUPERVISOR_POLL_MS', 'WORKFLOW_SUPERVISOR_HANDOFF_WIDEN_MS', 'WORKFLOW_SUPERVISOR_CHAT_LOCK',
  'VITE_IS_PLATFORM', 'WEBAUTHN_RP_ID', 'WORKSPACES_ROOT', 'PORT', 'NASSAJ_PERMISSION_PROFILE',
];

/**
 * runSupervisor() with process.env wrapped to record reads, and a loadAppEnv
 * stand-in that prints the probe-set keys read so far ("PRELOAD_READS"), then
 * applies `values` the way the app .env would.
 */
function runWithRecordingEnvLoader(env: NodeJS.ProcessEnv, values: Record<string, string>) {
  const appEnv = JSON.stringify(pathToFileURL(APP_ENV).href);
  const sup = JSON.stringify(pathToFileURL(SUPERVISOR).href);
  const script =
    `import { mock } from 'node:test';` +
    `const watched = new Set(${JSON.stringify(IMPORT_TIME_KEYS)}); const reads = new Set();` +
    `const real = process.env; process.env = new Proxy(real, {` +
    `  get(t, k) { if (watched.has(k)) reads.add(k); return Reflect.get(t, k); },` +
    `  set(t, k, v) { t[k] = v; return true; },` +
    `  deleteProperty(t, k) { delete t[k]; return true; } });` +
    `mock.module(${appEnv}, { namedExports: { loadAppEnv() {` +
    `  console.log(JSON.stringify({ msg: 'PRELOAD_READS', keys: [...reads] }));` +
    `  Object.assign(process.env, ${JSON.stringify(values)});` +
    `} } });` +
    `const { runSupervisor } = await import(${sup});` +
    `await runSupervisor();`;
  return runUntilLine(
    ['--experimental-test-module-mocks', '--input-type=module', '--eval', script], env,
    /workflow supervisor started/);
}

/** The DATABASE_PATH the app itself would resolve from REPO_ROOT with HOME=scratch. */
function appResolvedDatabasePath(): string {
  const env: NodeJS.ProcessEnv = {};
  try {
    applyEnvContent(readFileSync(path.join(REPO_ROOT, '.env'), 'utf8'), env);
  } catch {
    // no .env in this checkout: the app falls back to the home default
  }
  return env.DATABASE_PATH ?? path.join(scratch, '.cloudcli', 'auth.db');
}

describe('workflow supervisor environment (B-1838)', () => {
  test('enabled supervisor with no DATABASE_PATH resolves the same DB path as the app', async (t) => {
    const expected = appResolvedDatabasePath();
    if (!expected.startsWith(scratch)) {
      t.skip('this checkout has its own .env DATABASE_PATH; not creating a DB outside scratch');
      return;
    }
    mkdirSync(path.dirname(expected), { recursive: true });
    writeFileSync(expected, '');
    const r = await runUntilLine([SUPERVISOR], childEnv({ WORKFLOW_SUPERVISOR: '1' }), /database resolved/);
    rmSync(expected, { force: true });
    assert.ok(r.line, `no "database resolved" line\n${r.stdout}\n${r.stderr}`);
    assert.equal(JSON.parse(r.line).path, expected);
  });

  test('B-1843: settings and import-time env reads see the values the app .env supplies', async () => {
    const dbFile = path.join(scratch, 'b1843.sqlite');
    writeFileSync(dbFile, '');
    const r = await runWithRecordingEnvLoader(childEnv({ WORKFLOW_SUPERVISOR: '1' }), {
      DATABASE_PATH: dbFile, WORKFLOW_SUPERVISOR_POLL_MS: '1234',
    });
    rmSync(dbFile, { force: true });
    assert.ok(r.line, `supervisor never started\n${r.stdout}\n${r.stderr}`);
    assert.equal(JSON.parse(r.line).pollMs, 1234, 'the .env poll interval applies');
    const preload = r.stdout.split('\n').find((l) => l.includes('PRELOAD_READS')) ?? '';
    assert.deepEqual(JSON.parse(preload).keys, [], 'nothing reads these keys before loadAppEnv');
  });

  for (const flag of [undefined, '0']) {
    const label = flag === undefined ? 'unset' : `=${flag}`;
    test(`dormant (WORKFLOW_SUPERVISOR ${label}) with a missing DB exits 0, no DB assert`, () => {
      const extra: Record<string, string> = {
        DATABASE_PATH: path.join(scratch, 'missing', 'db.sqlite'),
      };
      if (flag !== undefined) extra.WORKFLOW_SUPERVISOR = flag;
      const r = runNode([SUPERVISOR], childEnv(extra));
      assert.equal(r.status, 0, `expected exit 0, got ${r.status}/${r.signal}\n${r.stderr}`);
      assert.match(r.stdout, /no-op/);
      assert.doesNotMatch(r.stderr, /B-1838/);
    });

    test(`dormant (WORKFLOW_SUPERVISOR ${label}) never runs the env loader`, () => {
      const extra: Record<string, string> = flag === undefined ? {} : { WORKFLOW_SUPERVISOR: flag };
      const r = runWithFatalEnvLoader(childEnv(extra));
      assert.equal(r.status, 0, `expected exit 0, got ${r.status}/${r.signal}\n${r.stderr}`);
      assert.doesNotMatch(r.stderr, /ENV_LOADER_CALLED/);
    });
  }

  test('enabled supervisor loads the app env before anything else at boot', () => {
    const r = runWithFatalEnvLoader(childEnv({ WORKFLOW_SUPERVISOR: '1' }));
    assert.equal(r.status, 9, `expected the loader to run, got ${r.status}\n${r.stderr}`);
    assert.match(r.stderr, /ENV_LOADER_CALLED/);
  });

  test('loadAppEnv reads DATABASE_PATH from the app-root .env without overriding a set value', () => {
    const appRoot = mkdtempSync(path.join(scratch, 'app-'));
    const dbFile = path.join(appRoot, 'db.sqlite');
    writeFileSync(path.join(appRoot, '.env'), `DATABASE_PATH=${dbFile}\n`);
    const env: NodeJS.ProcessEnv = {};
    loadAppEnv({ appRoot, env });
    assert.equal(env.DATABASE_PATH, dbFile);
    const preset: NodeJS.ProcessEnv = { DATABASE_PATH: '/preset/db.sqlite' };
    loadAppEnv({ appRoot, env: preset });
    assert.equal(preset.DATABASE_PATH, '/preset/db.sqlite');
  });

  test('resolveSupervisorDatabase accepts an existing file at the app-resolved path', () => {
    const dbFile = path.join(scratch, 'exists.sqlite');
    writeFileSync(dbFile, '');
    const env: NodeJS.ProcessEnv = { DATABASE_PATH: dbFile };
    assert.deepEqual(resolveSupervisorDatabase(env), { ok: true, path: resolveDatabaseFilePath(env) });
  });

  test('resolveSupervisorDatabase refuses a missing DATABASE_PATH and a missing file', () => {
    assert.equal(resolveSupervisorDatabase({}).ok, false);
    const missing = resolveSupervisorDatabase({ DATABASE_PATH: path.join(scratch, 'nope.sqlite') });
    assert.equal(missing.ok, false);
  });

  test('supervisor started with an unresolvable database exits 1 with a clear error', () => {
    const env = childEnv({
      WORKFLOW_SUPERVISOR: '1',
      DATABASE_PATH: path.join(scratch, 'missing', 'db.sqlite'),
    });
    const r = runNode([SUPERVISOR], env);
    assert.equal(r.status, 1, `expected exit 1, got ${r.status}/${r.signal}\n${r.stderr}`);
    assert.match(r.stderr, /B-1838/);
    assert.match(r.stderr, /DATABASE_PATH/);
  });
});
