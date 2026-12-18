/** B-2028 A10: a settings read failure must never cost the user their attachment. */
import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

let stored: Record<string, string | null> = {};
let failRead = false;
mock.module('../modules/database/index.js', {
  namedExports: {
    appConfigDb: {
      get: (key: string) => {
        if (failRead) throw Object.assign(new Error('database is locked at /home/example/db.sqlite'), { code: 'SQLITE_BUSY' });
        return stored[key] ?? null;
      },
    },
  },
});
const { readImageLimits, IMAGE_MB_KEY, IMAGE_COUNT_KEY, BYTES_PER_MB } = await import('./image-limits.js');

const DEFAULTS = { imageMaxMb: 5, imageMaxCount: 15, imageMaxTotalBytes: 75 * 1024 * 1024 };

test('stored owner limits are read and the total stays inside one chat frame', () => {
  stored = { [IMAGE_MB_KEY]: '25', [IMAGE_COUNT_KEY]: '50' };
  assert.deepEqual(readImageLimits(), { imageMaxMb: 25, imageMaxCount: 50, imageMaxTotalBytes: 75 * BYTES_PER_MB });
  stored = { [IMAGE_MB_KEY]: '2', [IMAGE_COUNT_KEY]: '3' };
  assert.deepEqual(readImageLimits(), { imageMaxMb: 2, imageMaxCount: 3, imageMaxTotalBytes: 6 * BYTES_PER_MB });
});

test('missing or out-of-range values fall back to the defaults', () => {
  stored = { [IMAGE_MB_KEY]: '26', [IMAGE_COUNT_KEY]: '0' };
  assert.deepEqual(readImageLimits(), DEFAULTS);
  stored = {};
  assert.deepEqual(readImageLimits(), DEFAULTS);
});

test('a database read error returns the defaults instead of throwing', () => {
  stored = { [IMAGE_MB_KEY]: '2', [IMAGE_COUNT_KEY]: '3' };
  failRead = true;
  const warn = mock.method(console, 'warn', () => {});
  try {
    assert.deepEqual(readImageLimits(), DEFAULTS);
    assert.ok(warn.mock.callCount() >= 1);
    const logged = JSON.stringify(warn.mock.calls.map(call => call.arguments.map(String)));
    assert.ok(logged.includes('SQLITE_BUSY'));
    assert.ok(!logged.includes('/home/example'), 'the log carries the error code only, never the message');
  } finally {
    warn.mock.restore();
    failRead = false;
  }
});
