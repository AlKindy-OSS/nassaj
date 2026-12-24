/** findJsonlProof: "absent" only after the whole record was read, from wherever the claim's offset points. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

import { findJsonlProof, scanJsonlAfterProof } from '../handoff.js';

const LIMIT = 64 * 1024 * 1024;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsonl-proof-'));
const file = path.join(dir, 'record.jsonl');
after(() => fs.rmSync(dir, { recursive: true, force: true }));

const line = (value: object) => `${JSON.stringify(value)}\n`;
const isProof = (row: unknown) => (row as { proof?: string }).proof === 'ref-1';
const find = (offset: number | null) => findJsonlProof(file, offset, 'ref-1', isProof);

test('a proof before the offset, or cut by it, is found', () => {
  fs.writeFileSync(file, line({ old: 1 }) + line({ proof: 'ref-1' }) + line({ later: 1 }));
  const { size } = fs.statSync(file);
  for (const offset of [0, 9, 12, size - 3, size, size + 50, null]) assert.equal(find(offset), 'proven', String(offset));
});

test('read whole and not there is absent; the ref in another line proves nothing', () => {
  fs.writeFileSync(file, line({ quoted: 'ref-1' }) + line({ proof: 'ref-2' }));
  for (const offset of [0, 5, fs.statSync(file).size, null]) assert.equal(find(offset), 'absent', String(offset));
});

test('anything left unread is unknown, also when all that follows the offset was read', () => {
  fs.writeFileSync(file, line({ proof: 'ref-1' }));
  fs.truncateSync(file, LIMIT + 100);
  fs.appendFileSync(file, `\n${line({ later: 1 })}`);
  const { size } = fs.statSync(file);
  assert.equal(find(size - 5), 'unknown');
  assert.equal(find(null), 'unknown');
  assert.equal(find(0), 'proven');
  fs.rmSync(file);
  assert.equal(find(0), 'unknown', 'missing');
});

test('what follows the proof is read from the proof, wherever the offset points', () => {
  fs.writeFileSync(file, line({ old: 1 }) + line({ proof: 'ref-1' }) + line({ n: 1 }) + line({ n: 2 }) + line({ n: 3 }));
  for (const offset of [0, 12, fs.statSync(file).size, null]) {
    const seen: unknown[] = [];
    scanJsonlAfterProof(file, offset, isProof, (row) => { seen.push((row as { n: number }).n); return seen.length === 2; });
    assert.deepEqual(seen, [1, 2], String(offset));
  }
});
