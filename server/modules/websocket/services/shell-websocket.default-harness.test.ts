/**
 * ADR-258 M2 (T-2231): a shell payload that names no harness runs the node
 * default from the one server resolver, not a fixed harness.
 */
import '@/shared/__tests__/stub-harness-binaries.js';
import assert from 'node:assert/strict';
import test, { afterEach } from 'node:test';

import { getConnection } from '@/modules/database/index.js';

import { HARNESS_AVAILABILITY_KEY } from '../../../../shared/harness-availability.contract.js';

import { buildShellCommand } from './shell-websocket.service.js';

function storeAvailability(value: string | null): void {
  const db = getConnection();
  if (value === null) db.prepare('DELETE FROM app_config WHERE key = ?').run(HARNESS_AVAILABILITY_KEY);
  else db.prepare('INSERT INTO app_config (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(HARNESS_AVAILABILITY_KEY, value);
}

const unnamed = () => buildShellCommand({ type: 'init' } as never, {} as never);
const named = (provider: string) => buildShellCommand({ type: 'init', provider } as never, {} as never);

afterEach(() => storeAvailability(null));

test('an unnamed shell harness follows the stored node default', () => {
  storeAvailability(JSON.stringify({ disabled: [], defaultHarness: 'opencode', revision: 1 }));
  assert.equal(unnamed(), named('opencode'));
  storeAvailability(JSON.stringify({ disabled: [], defaultHarness: 'antigravity', revision: 2 }));
  assert.equal(unnamed(), named('antigravity'));
});

test('an unnamed shell harness skips a disabled default to the first enabled harness', () => {
  storeAvailability(JSON.stringify({ disabled: ['claude'], defaultHarness: null, revision: 1 }));
  assert.equal(unnamed(), named('opencode'));
});
