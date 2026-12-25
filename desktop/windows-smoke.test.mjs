import assert from 'node:assert/strict';
import test from 'node:test';

import { runWindowsSmoke } from './windows-smoke.mjs';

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

test('missing Windows build never counts as a successful desktop launch', async () => {
  await assert.rejects(runWindowsSmoke(undefined), /NASSAJ_WINDOWS_STAGE/);
});
