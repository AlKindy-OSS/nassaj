/**
 * ADR-242 C-2 / S5(d): with each catch-up group failed in turn, timers that hit
 * a guarded repository (sync throw, async rejection, wrapped tick) never end
 * the process; other uncaught errors still exit as before.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SERVER = fileURLToPath(new URL('..', import.meta.url));
const url = relative => pathToFileURL(path.join(SERVER, relative)).href;
/** Keep-alive window per group run, configurable for a longer soak. */
const ALIVE_MS = Number(process.env.SCHEMA_GROUP_SOAK_MS || 1500);

/** Child script: real handlers, real registry and guard, three timer shapes for `group`. */
const childScript = (group, mode) => `
const { installProcessFatalHandlers } = await import(${JSON.stringify(url('services/process-fatal-handlers.js'))});
const registry = await import(${JSON.stringify(url('modules/database/schema-catchup-registry.ts'))});
installProcessFatalHandlers({ closeUniversalConversationShadowRuntime: () => {}, closeConnection: () => {} });
if (${JSON.stringify(mode)} !== 'forged-healthy') registry.markSchemaGroupFailed(${JSON.stringify(group)});
// M-1: an error that only carries the code (e.g. a rethrown remote 503 body) is never a local refusal.
if (${JSON.stringify(mode)}.startsWith('forged')) setTimeout(() => {
  throw Object.assign(new Error('remote 503'), { code: 'SCHEMA_GROUP_UNAVAILABLE', group: ${JSON.stringify(group)} });
}, 10);
const repository = registry.guardSchemaGroup(${JSON.stringify(group)}, { read() { return 'row'; } });
let ticks = 0;
if (${JSON.stringify(mode)} === 'other') setTimeout(() => { throw new Error('unrelated failure'); }, 10);
const sync = setInterval(() => { ticks += 1; repository.read(); }, 5);
const asyncTick = setInterval(async () => { ticks += 1; repository.read(); }, 5);
const wrapped = setInterval(() => registry.runSchemaGuardedTick('wrapped-timer', () => repository.read()), 5);
setTimeout(() => {
  clearInterval(sync); clearInterval(asyncTick); clearInterval(wrapped);
  process.stdout.write('ALIVE ticks=' + (ticks > 20) + '\\n');
}, ${ALIVE_MS});
`;

function runChild(group, mode = 'refusal') {
  const directory = mkdtempSync('/var/tmp/nassaj-fatal-handlers-');
  try {
    const script = path.join(directory, 'child.mjs');
    writeFileSync(script, childScript(group, mode));
    return spawnSync(process.execPath, ['--import', 'tsx', script], {
      cwd: path.dirname(SERVER), encoding: 'utf8', timeout: ALIVE_MS + 30_000, env: { ...process.env, TMPDIR: '/var/tmp' },
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

const GROUPS = ['update_jobs', 'update_jobs_deferral', 'command_board', 'ingress_receipt', 'ingress_delivery',
  'permission_device', 'webauthn_step_up', 'user_identities', 'projects_link', 'credential_grants', 'local_models',
  'connector_provisioning', 'usage_v3'];

for (const group of GROUPS) {
  test(`C-2: timers hitting failed ${group} keep the process alive, one code-only line per source`, () => {
    const result = runChild(group);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), 'ALIVE ticks=true');
    const lines = result.stderr.trim().split('\n').filter(Boolean).sort();
    assert.deepEqual(lines, [
      `SCHEMA_GROUP_UNAVAILABLE_SKIPPED source=rejection group=${group}`,
      `SCHEMA_GROUP_UNAVAILABLE_SKIPPED source=uncaught group=${group}`,
      `SCHEMA_GROUP_UNAVAILABLE_SKIPPED source=wrapped-timer group=${group}`,
    ]);
  });
}

test('M-1: a code-only error on a healthy node exits 1 (never swallowed)', () => {
  const result = runChild('local_models', 'forged-healthy');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /\[FATAL\] uncaughtException/);
});

test('M-1: a code-only error that is not the typed refusal exits 1 even while its group is failed', () => {
  const result = runChild('local_models', 'forged');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /\[FATAL\] uncaughtException/);
});

test('C-2: any other uncaught error still logs and exits 1', () => {
  const result = runChild('local_models', 'other');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /\[FATAL\] uncaughtException/);
});
