/** T-2255 Z5: a folder or an installer above its limit is refused, with its largest parts. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { assertInstalledSize, assertSize, INSTALLED_LIMIT, INSTALLER_LIMIT, measureParts } from './size-gate.mjs';

test('the limits are those of the ADR', () => {
  assert.deepEqual([INSTALLED_LIMIT, INSTALLER_LIMIT], [200_000_000, 42_000_000]);
});

test('a folder above its limit is refused and its ten largest parts are named', (t) => {
  const runtime = fs.mkdtempSync(path.join(os.tmpdir(), 'nassaj-size-'));
  t.after(() => fs.rmSync(runtime, { recursive: true, force: true }));
  const write = (name, size) => {
    fs.mkdirSync(path.dirname(path.join(runtime, name)), { recursive: true });
    fs.writeFileSync(path.join(runtime, name), Buffer.alloc(size));
  };
  write('node_modules/@scope/heavy/a/deep.js', 400_000);
  write('node_modules/@scope/heavy/b.js', 300_000);
  write('dist/assets/page.js', 200_000);
  for (let index = 0; index < 12; index += 1) write(`node_modules/small-${index}/index.js`, 1000 + index);
  const total = 900_000 + 12 * 1000 + 66;
  assert.equal(assertInstalledSize(runtime, total), total);
  assert.throws(() => assertInstalledSize(runtime, total - 1), (error) => {
    const [first, ...parts] = error.message.split('\n');
    assert.match(first, /The installed folder is 0\.9 MB, the limit is 0\.9 MB/);
    assert.equal(parts.length, 10);
    assert.deepEqual(parts.slice(0, 3), ['  0.7 MB node_modules/@scope/heavy', '  0.2 MB dist/assets', '  0.0 MB node_modules/small-11']);
    return true;
  });
});

test('the runtime inside a staged folder is listed part by part', (t) => {
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'nassaj-size-'));
  t.after(() => fs.rmSync(stage, { recursive: true, force: true }));
  for (const [name, size] of [['Nassaj.exe', 3], ['resources/runtime/node.exe', 2], ['resources/runtime/node_modules/zod/lib/a.js', 1]]) {
    fs.mkdirSync(path.dirname(path.join(stage, name)), { recursive: true });
    fs.writeFileSync(path.join(stage, name), Buffer.alloc(size));
  }
  assert.deepEqual(measureParts(stage), [['Nassaj.exe', 3], ['resources/runtime/node.exe', 2], ['resources/runtime/node_modules/zod', 1]]);
});

test('a file above its limit is refused as well', () => {
  assert.equal(assertSize('The installer', 5, 5, []), 5);
  assert.throws(() => assertSize('The installer', 6, 5, [['Nassaj.exe', 6]]), /The installer.*\n.*Nassaj\.exe/);
});
