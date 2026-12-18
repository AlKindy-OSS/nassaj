/**
 * ADR-258 D6/A5 (T-2231): live turns do not survive a restart. The workflow
 * supervisor's resume after a restart is a new `claude -p --resume` launch, so
 * it is refused by spawn admission when the owner turned claude off: no child
 * starts and the turn reports not-run.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { mock } from 'node:test';

import { getConnection } from '@/modules/database/index.js';

import { HARNESS_AVAILABILITY_KEY } from '../../../../shared/harness-availability.contract.js';

const realBinaries = await import('@/shared/harness-binaries.js');
mock.module('@/shared/harness-binaries.js', {
  namedExports: { ...realBinaries, resolveHarnessBinaryWithOverride: () => '/bin/true' },
});

const { defaultRunResumeTurn } = await import('../resume-turn-runner.js');

function storeAvailability(value: string | null): void {
  const db = getConnection();
  if (value === null) db.prepare('DELETE FROM app_config WHERE key = ?').run(HARNESS_AVAILABILITY_KEY);
  else db.prepare('INSERT INTO app_config (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(HARNESS_AVAILABILITY_KEY, value);
}

async function resume(project: string) {
  return defaultRunResumeTurn({
    userId: 7, conversationId: 'sess-1', projectPath: project, prompt: 'p', systemFraming: 's', model: null,
    permissionMode: 'default', disallowedTools: [],
    env: { PATH: '/usr/bin', HOME: project, CLAUDE_CONFIG_DIR: project },
    maxHoldMs: 1_000,
  });
}

test('A5: recovery after a restart is refused while claude is turned off; it runs again once on', async () => {
  const project = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'ha-resume-'));
  try {
    storeAvailability(JSON.stringify({ disabled: ['claude'], defaultHarness: 'opencode', revision: 1 }));
    const refused = await resume(project);
    assert.equal(refused.ok, false);
    assert.equal(refused.exitCode, null, 'no child was started');
    assert.equal(refused.timedOut, false);

    storeAvailability(null);
    const allowed = await resume(project);
    assert.notEqual(allowed.exitCode, null, 'with the harness on, the child is started');
  } finally {
    storeAvailability(null);
    fs.rmSync(project, { recursive: true, force: true });
  }
});
