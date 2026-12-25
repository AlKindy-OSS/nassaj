import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import settings from './settings.cjs';
import { WINDOW_FILES } from './window-folder.mjs';
import { assertForUsers, assertOnlyServerListens, installerNotice } from './windows-user-build.mjs';

const server = { pid: 7, command: '"C:\\Nassaj\\resources\\runtime\\node.exe" C:\\Nassaj\\resources\\runtime\\dist-server\\server\\bootstrap.js' };
const browser = { pid: 8, command: 'msedgewebview2.exe --type=renderer' };
const own = { pid: 7, address: '127.0.0.1', port: 50123 };

test('only the server may listen, on this computer alone, and nothing runs for debugging', () => {
  assert.match(assertOnlyServerListens([own], { processes: [server, browser], port: 50123 }), /only 127\.0\.0\.1:50123/);
  for (const [listening, processes, message] of [
    [[own, { pid: 8, address: '127.0.0.1', port: 9333 }], [server, browser], /Something else listens/],
    [[{ ...own, address: '0.0.0.0' }], [server], /Something else listens/], [[], [browser], /server does not run/],
    [[own], [server, { ...browser, command: 'msedgewebview2.exe --remote-debugging-port=0' }], /for debugging/],
  ]) assert.throws(() => assertOnlyServerListens(listening, { processes, port: 50123 }), message);
});

test('the check names the installer that it checked', (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'nassaj-user-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  fs.writeFileSync(path.join(folder, 'Nassaj-Setup-x64.exe'), 'abc');
  assert.equal(installerNotice(path.join(folder, 'Nassaj-Setup-x64.exe')),
    '::notice::Nassaj-Setup-x64.exe sha256 ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});

test('a copy of the test build, or with the window of one, is not for users', (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'nassaj-user-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  fs.mkdirSync(path.join(folder, 'resources'));
  for (const name of WINDOW_FILES) fs.writeFileSync(path.join(folder, name), 'MZ');
  settings.writeSettings(path.join(folder, 'resources'), { version: '2.4.0.9', testBuild: false });
  assert.match(assertForUsers(folder), /github\.com\/AlKindy-OSS\/nassaj/);
  fs.writeFileSync(path.join(folder, 'Nassaj.exe'), Buffer.from('--remote-debugging-port=9333', 'utf16le'));
  assert.throws(() => assertForUsers(folder), /must not open the debugging port/);
  settings.writeSettings(path.join(folder, 'resources'), { version: '2.4.0.9', testBuild: true });
  assert.throws(() => assertForUsers(folder), /test build/);
});
