/**
 * T-2255 C1: the project terminal starts an agent in PowerShell, which prints a line that begins with a
 * quoted path instead of running it. Windows is simulated; a Windows path is a plain file name on this host.
 */
// FIRST import: HOME becomes a sandbox before anything reads it.
import '@/shared/__tests__/sandbox-home.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

// eslint-disable-next-line boundaries/no-unknown -- shared Windows simulation of the platform tests.
import { onSimulatedWindows } from '@/platform/__tests__/simulated-windows.js';
import { codexShellCommand } from '@/shared/codex-executable.js';
import { shellQuoteBinary } from '@/shared/harness-binaries.js';

import { buildShellCommand } from './shell-websocket.service.js';

const FOLDER = "C:\\Users\\سالم O'Neil\\.opencode\\bin";
const PROGRAM = "& 'C:\\Users\\سالم O''Neil\\.opencode\\bin\\opencode.exe'";
const cwd = process.cwd();
const savedPath = process.env.PATH;
let folder = '';

before(() => {
  folder = fs.mkdtempSync(path.join(os.tmpdir(), 'nassaj-shell-command-'));
  process.chdir(folder);
  fs.writeFileSync(`${FOLDER}\\opencode.exe`, 'MZ');
  process.env.PATH = FOLDER;
});
after(() => {
  process.chdir(cwd);
  process.env.PATH = savedPath;
  fs.rmSync(folder, { recursive: true });
});

const build = (message: Record<string, unknown>) =>
  onSimulatedWindows(() => buildShellCommand(message as never, {} as never)) as Promise<string>;

test('sign-in, a new terminal and resume run OpenCode instead of printing its path', async () => {
  assert.equal(await build({ provider: 'opencode', initialCommand: 'opencode auth login' }), `${PROGRAM} auth login --standalone`);
  assert.equal(await build({ provider: 'plain-shell', initialCommand: 'opencode auth login' }), `${PROGRAM} auth login --standalone`);
  assert.equal(await build({ provider: 'opencode' }), `${PROGRAM} --standalone`);
  assert.equal(await build({ provider: 'opencode', hasSession: true, sessionId: 'ses_1' }), `${PROGRAM} --standalone --session "ses_1"`);
});

test('Claude is started by its name, which PowerShell runs', async () => {
  assert.equal(await build({ provider: 'claude', initialCommand: 'claude auth login' }), 'claude auth login');
  assert.equal(await build({ provider: 'claude', hasSession: true, sessionId: 'a-1' }),
    'claude --resume "a-1"; if ($LASTEXITCODE -ne 0) { claude }');
});

test('Codex uses the same form', () => onSimulatedWindows(() => {
  const line = codexShellCommand({ executablePath: "C:\\O'Neil\\codex.exe" }, ['login']);
  assert.match(line, /^& 'C:\\O''Neil\\codex\.exe' .*'login'$/u);
}));

test('PowerShell ends a quoted text at a typographic apostrophe too', () => onSimulatedWindows(() => {
  assert.equal(shellQuoteBinary('C:\\O’Neil\\a.exe'), "& 'C:\\O’’Neil\\a.exe'");
}));

test('on Linux the lines stay as they are', () => {
  assert.equal(shellQuoteBinary("/opt/o'neil/opencode"), "'/opt/o'\\''neil/opencode'");
});
