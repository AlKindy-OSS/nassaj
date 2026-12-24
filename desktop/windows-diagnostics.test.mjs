import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createChecks, printable, redact, watchApplication } from './windows-diagnostics.mjs';

test('tokens and passwords never reach the printed report', () => {
  const token = 'eyJhbGciOi.eyJ1c2VyIjoxfQ.c2lnbmF0dXJl';
  const shown = redact(`ws://127.0.0.1:1/terminal?token=${token}&x=1 Bearer abc.def password-1 ?token=plain`, ['password-1']);
  for (const secret of [token, 'abc.def', 'password-1', 'plain']) assert.ok(!shown.includes(secret), shown);
  assert.ok(shown.includes('/terminal?token=') && shown.includes('&x=1'));
});

test('a secret that crosses the cut is removed before the text is shortened', async () => {
  const token = 'eyJhbGciOi.eyJ1c2VyIjoxfQ.c2lnbmF0dXJl';
  for (let kept = 1; kept < token.length; kept += 1) {
    const shown = printable(`start ${token}${'.'.repeat(12_000 - kept)}`);
    assert.ok(!shown.includes(token.slice(-kept) + '..'), `kept ${kept}`);
  }
  const page = { url: () => 'http://127.0.0.1/', evaluate: async () => ({ title: 'Nassaj', text: `${'.'.repeat(495)}password-1` }) };
  const quiet = { on() {} };
  const watched = watchApplication({ evaluate: async () => [], windows: () => [page], context: () => ({ ...quiet, pages: () => [] }), process: () => ({}) }, ['password-1']);
  assert.ok(!(await watched.pages()).includes('passw'));
});

test('a window that the browser tools cannot see is still reported', async () => {
  const app = {
    windows: () => [], context: () => ({ on() {}, pages: () => [] }), process: () => ({}),
    evaluate: async () => [{ url: '', loading: true, visible: false }],
  };
  assert.match(await watchApplication(app, []).pages(), /"loading":true/);
});

test('later checks run after a failed one, and the end names every failure', async () => {
  const printed = [];
  const checks = createChecks({ secrets: ['password-1'], print: (text) => printed.push(text) });
  assert.equal(await checks.check('first', () => { throw new Error('no page for password-1'); }, async () => 'window http://127.0.0.1/'), undefined);
  assert.equal(await checks.check('second', async () => 'done'), 'done');
  await checks.check('third', async () => { throw new Error('no file'); });
  assert.throws(() => checks.finish(), /first: no page for \[hidden\]\nthird: no file/);
  assert.ok(printed.join('\n').includes('window http://127.0.0.1/'));
  assert.ok(!printed.join('\n').includes('password-1'));
});
