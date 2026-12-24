/** T-2255 / B-2119: the one Windows terminal launch both terminal services share. */
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

import { windowsTerminalLaunch } from './windows-terminal.js';

const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
const saved = { SystemRoot: process.env.SystemRoot, CLAUDE_CLI_PATH: process.env.CLAUDE_CLI_PATH };
const restore = (name: keyof typeof saved, value: string | undefined) => {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
};

before(() => {
  process.env.SystemRoot = 'D:\\Windows';
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
});
after(() => {
  Object.defineProperty(process, 'platform', platform);
  restore('SystemRoot', saved.SystemRoot);
  restore('CLAUDE_CLI_PATH', saved.CLAUDE_CLI_PATH);
});

test('the system PowerShell starts by its full path, without a profile', () => {
  const { cmd, args } = windowsTerminalLaunch({}, null);
  assert.equal(cmd, 'D:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  assert.deepEqual(args, ['-NoLogo', '-NoProfile']);
});

test('an initial command is one argument, whatever it contains', () => {
  const command = 'echo "a b"; exit 3 # -NoExit';
  assert.deepEqual(windowsTerminalLaunch({}, command).args, ['-NoLogo', '-NoProfile', '-Command', command]);
});

test('claude means the installed executable, not a script the default policy blocks', () => {
  process.env.CLAUDE_CLI_PATH = 'C:\\Tools\\claude\\claude.exe';
  assert.deepEqual(windowsTerminalLaunch({ Path: 'C:\\npm', KEEP: '1' }, null).env, { Path: 'C:\\Tools\\claude;C:\\npm', KEEP: '1' });
});

test('a terminal opens before Claude Code is installed', () => {
  delete process.env.CLAUDE_CLI_PATH;
  assert.deepEqual(windowsTerminalLaunch({ Path: 'C:\\npm' }, null).env, { Path: 'C:\\npm' });
});
