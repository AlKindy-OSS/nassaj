// B-1420: the isolated runner must give every case its own HOME/CLAUDE_CONFIG_DIR
// and drop inherited live-root variables, so fixtures cannot write into trees the
// live server watches.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { mustRunAlone, serialFileSet } from './lib/test-file-pool.mjs';

const tempParent = mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'runner-env-'));

test.after(() => rmSync(tempParent, { recursive: true, force: true }));

test('a case sees a run-root HOME and CLAUDE_CONFIG_DIR and no live-root variables', () => {
  const result = spawnSync(process.execPath, [
    'scripts/run-isolated-node-tests.mjs', 'server', 'scripts/fixtures/runner-env-probe.mjs',
  ], {
    encoding: 'utf8',
    env: {
      ...process.env,
      NASSAJ_TEST_TEMP_ROOT: tempParent,
      HOME: '/home/operator',
      CLAUDE_CONFIG_DIR: '/home/operator/.nassaj-users/1/.claude',
      NASSAJ_COORDINATOR_REPO_ROOT: '/home/operator/repo',
      WORKSPACES_ROOT: '/home/operator/workspaces',
      CODEX_HOME: '/home/operator/.codex',
      NASSAJ_TEST_PROBE_KNOB: 'kept',
    },
  });
  assert.equal(result.status, 0, result.stderr);
  // The TAP reporter (the release gate sets --test-reporter=tap) prints the
  // probe's console line as a `# ` diagnostic; spec prints it bare.
  const line = result.stdout.split('\n').map(row => row.replace(/^\s*#\s*/u, ''))
    .find(row => row.startsWith('RUNNER_ENV_PROBE '));
  assert.ok(line, result.stdout);
  const seen = JSON.parse(line.slice('RUNNER_ENV_PROBE '.length));
  const runRootPrefix = path.join(tempParent, 'nassaj-server-tests-');
  assert.ok(seen.homedir.startsWith(runRootPrefix), seen.homedir);
  assert.equal(seen.claudeConfigDir, path.join(seen.homedir, '.claude'));
  const caseRoot = path.dirname(seen.homedir);
  assert.equal(seen.databasePath, path.join(caseRoot, 'auth.db'));
  assert.equal(seen.harnessDataHome, caseRoot);
  assert.notEqual(seen.tmpdir, seen.homedir);
  assert.equal(seen.coordinatorRoot, null);
  assert.equal(seen.workspacesRoot, process.cwd());
  assert.equal(seen.codexHome, null);
  assert.equal(seen.testKnob, 'kept');
});

/** A test file whose grandchild compiles or serves forever: it holds the output and left the file's group. */
function writeHangingFile() {
  const pidFile = path.join(tempParent, 'grandchild.pid');
  const file = path.join(tempParent, 'hangs.test.mjs');
  writeFileSync(file, `
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import test from 'node:test';
test('hangs', async () => {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'inherit', detached: true });
  writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
  await new Promise((resolve) => setTimeout(resolve, 600_000));
});
`);
  return { file, pidFile };
}

const running = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

for (const width of ['1', '2']) {
  test(`a file past its deadline ends with everything it started and the run goes on (width ${width}, B-2172)`, () => {
    const { file, pidFile } = writeHangingFile();
    const result = spawnSync(process.execPath, ['scripts/run-isolated-node-tests.mjs', 'server', file, 'scripts/fixtures/runner-env-probe.mjs'], {
      encoding: 'utf8', timeout: 60_000, killSignal: 'SIGKILL',
      env: { ...process.env, NASSAJ_TEST_TEMP_ROOT: tempParent, NASSAJ_TEST_FILE_TIMEOUT_MS: '8000', NASSAJ_TEST_FILE_CONCURRENCY: width },
    });
    const output = `${result.stdout}${result.stderr}`;
    assert.ok(existsSync(pidFile), output);
    const grandchild = Number(readFileSync(pidFile, 'utf8'));
    const survived = running(grandchild);
    if (survived) process.kill(grandchild, 'SIGKILL');
    assert.equal(result.signal, null, `the runner itself must not hang:\n${output}`);
    assert.match(output, /hangs\.test\.mjs exceeded 8000ms/);
    assert.match(output, /runner-env-probe\.mjs exited 0/, 'the next file still runs');
    assert.match(output, /## test run summary: files=2 failed=1 other=0/);
    assert.equal(survived, false, 'the grandchild died with its file');
  });
}

test('every test that compiles and boots the packaged server runs alone (B-2172)', () => {
  const folder = 'server/platform/__tests__';
  const packaged = readdirSync(folder).filter(name => /\.test\.[jt]s$/.test(name)
    && readFileSync(path.join(folder, name), 'utf8').includes('buildPackagedLayout')).map(name => `${folder}/${name}`);
  assert.equal(packaged.length, 5);
  assert.deepEqual(packaged.filter(file => !mustRunAlone(file, serialFileSet({}))), []);
});
