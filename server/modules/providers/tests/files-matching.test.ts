import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, mock, test } from 'node:test';

import { filesMatching } from './helpers/files-matching.js';

let root = '';
const file = (name: string) => path.join(root, name);
beforeEach(() => {
  root = fs.mkdtempSync('/var/tmp/files-matching-');
  fs.mkdirSync(file('sub'));
  fs.writeFileSync(file('sub/hit'), 'a secret here');
  fs.writeFileSync(file('clean'), 'nothing');
});
afterEach(() => { mock.restoreAll(); fs.rmSync(root, { recursive: true, force: true }); });

/** Runs `event` just before the first read of `name`. */
function beforeReading(name: string, event: () => void): void {
  const read = fs.readFileSync;
  let done = false;
  mock.method(fs, 'readFileSync', ((target: string, ...rest: never[]) => {
    if (target === file(name) && !done) { done = true; event(); }
    return read(target, ...rest);
  }) as never);
}

test('finds matching files at any depth', () => {
  assert.deepEqual(filesMatching(root, /secret/u), [file('sub/hit')]);
});

test('a file deleted during the scan is skipped; one renamed is still found', () => {
  beforeReading('clean', () => fs.rmSync(file('clean')));
  assert.deepEqual(filesMatching(root, /secret/u), [file('sub/hit')]);
  mock.restoreAll();
  beforeReading('sub/hit', () => fs.renameSync(file('sub/hit'), file('moved')));
  assert.deepEqual(filesMatching(root, /secret/u), [file('moved')]);
});

test('every other failure is fatal: unreadable, ENOENT for a file that is there, a missing root', () => {
  for (const code of ['EACCES', 'EIO', 'ENOENT']) {
    beforeReading('clean', () => { throw Object.assign(new Error(code), { code }); });
    assert.throws(() => filesMatching(root, /secret/u), { code });
    mock.restoreAll();
  }
  assert.throws(() => filesMatching(file('no-such-root'), /secret/u), { code: 'ENOENT' });
});
