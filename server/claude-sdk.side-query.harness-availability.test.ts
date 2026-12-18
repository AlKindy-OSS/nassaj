/**
 * ADR-258 C2/C4 (T-2231): a /btw side question is a launch on the session's
 * harness. It has no check of its own; spawn admission refuses it, and the
 * typed code reaches the /btw client. Only the Agent SDK is mocked, to observe
 * that no query is constructed.
 */

// T-1873: harness CLIs resolve to sandbox stubs, never the host's installs.
import './shared/__tests__/stub-harness-binaries.js';
import assert from 'node:assert/strict';
import test, { afterEach, mock } from 'node:test';

import { HARNESS_AVAILABILITY_KEY } from '../shared/harness-availability.contract.js';

let queries = 0;
mock.module('@anthropic-ai/claude-agent-sdk', {
  namedExports: {
    query: () => {
      queries += 1;
      return { async *[Symbol.asyncIterator]() {}, interrupt: async () => undefined };
    },
    createSdkMcpServer: () => ({}),
    tool: () => ({}),
  },
});

const { getConnection } = await import('@/modules/database/index.js');
const { spawnClaudeSideQuery } = (await import('./claude-sdk.js')) as unknown as {
  spawnClaudeSideQuery: (params: Record<string, unknown>, callbacks: {
    onError?: (code: string, message: string) => void; onComplete?: () => void;
  }) => Promise<void>;
};

function storeAvailability(value: string | null): void {
  const db = getConnection();
  if (value === null) db.prepare('DELETE FROM app_config WHERE key = ?').run(HARNESS_AVAILABILITY_KEY);
  else db.prepare('INSERT INTO app_config (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(HARNESS_AVAILABILITY_KEY, value);
}

async function ask(): Promise<Array<[string, string]>> {
  const errors: Array<[string, string]> = [];
  await spawnClaudeSideQuery({ sessionId: 'live-1', question: 'why?', userId: 7 }, {
    onError: (code, message) => errors.push([code, message]),
    onComplete: () => errors.push(['complete', '']),
  });
  return errors;
}

afterEach(() => storeAvailability(null));

test('A11: a side question on a turned-off claude is refused with harness_disabled and starts nothing', async () => {
  storeAvailability(JSON.stringify({ disabled: ['claude'], defaultHarness: 'opencode', revision: 1 }));
  const errors = await ask();
  assert.deepEqual(errors.map(([code]) => code), ['harness_disabled']);
  assert.equal(queries, 0);
});

test('B2: an unreadable setting refuses the side question retryably', async () => {
  storeAvailability('{corrupt');
  const errors = await ask();
  assert.deepEqual(errors.map(([code]) => code), ['harness_availability_unavailable']);
  assert.equal(queries, 0);
});
