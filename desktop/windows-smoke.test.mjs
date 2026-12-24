import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';

import { runWindowsSmoke, settleWindowsBeforeNavigation } from './windows-smoke.mjs';

test('Windows user opens the staged app three times with the same private project and local database', {
  skip: !process.env.NASSAJ_WINDOWS_STAGE && process.platform !== 'win32' && 'Requires a Windows x64 test machine and staged app',
}, async () => {
  const result = await runWindowsSmoke(process.env.NASSAJ_WINDOWS_STAGE);
  assert.equal(result.launches, 3);
  assert.equal(result.projectPersisted, true);
  assert.equal(result.databasePersisted, true);
  assert.equal(result.fileSaved, true);
  assert.equal(result.terminal, true);
});

test('each window answers the debugger once before it goes to the application', async () => {
  const app = new EventEmitter();
  const visited = [];
  const contents = { loadURL: async (url) => { visited.push(url); } };
  settleWindowsBeforeNavigation({ app });
  app.emit('web-contents-created', {}, contents);
  await contents.loadURL('http://127.0.0.1:1/');
  assert.deepEqual(visited, ['about:blank', 'http://127.0.0.1:1/']);
});

test('missing Windows build never counts as a successful desktop launch', async () => {
  await assert.rejects(runWindowsSmoke(undefined), /NASSAJ_WINDOWS_STAGE/);
});
