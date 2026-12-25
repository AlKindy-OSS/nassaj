/**
 * T-2255 S11, R7 of ADR-276: one chat turn of each harness with a fake model on the staged packages alone.
 * It runs on Linux, in a sandbox, with programs that are installed here; the Windows job runs the same
 * tests of Claude and OpenCode against the staged folder itself (steps W2 and W4).
 *
 *   NASSAJ_WINDOWS_STAGE   the staged win-unpacked folder
 *   CLAUDE_CLI_PATH, CODEX_PATH, OPENCODE_TEST_PROGRAM (version 2)   default: the program in ~/.local/bin
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { copyStagedRuntime, sandboxedCommand, sandboxUnavailable } from '../server/platform/__tests__/packaged-desktop.fixture.mjs';

const DESKTOP = path.dirname(fileURLToPath(import.meta.url));
const MOCK_MODEL = path.join(DESKTOP, '..', 'server', 'assets', 'claude-hooks', '__tests__');
const TURN_TIMEOUT_MS = 180_000;
const stage = process.env.NASSAJ_WINDOWS_STAGE && path.resolve(process.env.NASSAJ_WINDOWS_STAGE);
const skip = stage ? sandboxUnavailable() ?? false : 'set NASSAJ_WINDOWS_STAGE to a staged win-unpacked folder';
let layout;

/** The program that `variable` names, or the one of the same person's terminal; null when there is none. */
function programOf(variable, command) {
  const file = process.env[variable] ?? path.join(os.homedir(), '.local', 'bin', command);
  return fs.existsSync(file) ? fs.realpathSync(file) : null;
}

const oneTest = (file, name) => ['--experimental-test-module-mocks', '--test', '--test-reporter=tap', '--test-force-exit',
  `--test-name-pattern=${name}`, path.join(DESKTOP, file)];
const passedOne = (output) => assert.match(output, /^# pass 1$/m);

/** By harness: its program, the folder that must stay visible for it, the turn, and what shows that it was answered. */
const TURNS = {
  claude: { variable: 'CLAUDE_CLI_PATH', script: () => oneTest('windows-redaction.test.mjs', 'a chat: every tool returns the mask'), assertAnswered: passedOne },
  opencode: { variable: 'OPENCODE_TEST_PROGRAM', script: () => oneTest('windows-opencode.test.mjs', 'a chat: every tool returns the mask'), assertAnswered: passedOne },
  codex: {
    variable: 'CODEX_PATH', levels: 2,
    script: (server, root) => [path.join(DESKTOP, 'codex-turn.mjs'), server, root],
    assertAnswered: (output) => assert.match(output, /the fake model answered/),
  },
};

before(() => {
  if (skip) return;
  const scratch = fs.mkdtempSync('/var/tmp/nassaj-desktop-');
  layout = { scratch, app: path.join(scratch, 'app') };
  copyStagedRuntime(path.join(stage, 'resources', 'runtime'), layout.app);
});
after(() => { if (layout) fs.rmSync(layout.scratch, { recursive: true, force: true }); });

test('every harness that starts on Windows has a turn here', { skip }, async () => {
  const { HARNESS_CAPABILITIES } = await import(pathToFileURL(path.join(layout.app, 'dist-server/shared/harness-capabilities.contract.js')));
  const verified = Object.entries(HARNESS_CAPABILITIES).filter(([, { windows }]) => windows === 'verified').map(([name]) => name);
  assert.ok(verified.includes('claude'));
  assert.deepEqual(verified.filter((name) => !TURNS[name]), []);
});

for (const [harness, { variable, levels = 1, script, assertAnswered }] of Object.entries(TURNS)) {
  const program = programOf(variable, harness);
  test(`${harness} answers a chat on the staged packages`, { skip: skip || (!program && `set ${variable}`) }, () => {
    const home = fs.mkdtempSync(path.join(layout.scratch, `${harness}-`));
    const server = path.join(layout.app, 'dist-server', 'server');
    const folder = path.resolve(program, ...Array(levels).fill('..'));
    const { command, args } = sandboxedCommand(layout, script(server, path.join(home, 'turn')), [DESKTOP, MOCK_MODEL, folder]);
    const env = { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', HOME: home, TMPDIR: home, NASSAJ_TEST_SERVER: server, [variable]: program };
    const { status, stdout, stderr } = spawnSync(command, args, { env, encoding: 'utf8', timeout: TURN_TIMEOUT_MS });
    assert.equal(status, 0, `${stdout}\n${stderr}`.slice(-6000));
    assertAnswered(stdout);
    assert.doesNotMatch(stdout + stderr, /ERR_MODULE_NOT_FOUND/);
  });
}
