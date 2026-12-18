// B-2038 Stage 1, guard G4b: the harness-literal ratchet.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import {
  INVENTORY_PATH,
  compareInventory,
  scanSource,
  scanTree,
} from './harness-literal-inventory.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts/harness-literal-inventory.mjs');
const scratch = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'b2038-g4b-'));
after(() => fs.rmSync(scratch, { recursive: true, force: true }));

function writeTree(files) {
  const root = fs.mkdtempSync(path.join(scratch, 'tree-'));
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  }
  return root;
}

const run = (root, ...args) => spawnSync(process.execPath, [SCRIPT, '--root', root, ...args], { encoding: 'utf8' });

describe('scanSource', () => {
  test('counts equality comparisons and case clauses on harness ids, nothing else', () => {
    const counts = scanSource('a.ts', [
      "if (provider === 'claude' || 'codex' !== p || p == 'glm') {}",
      "switch (p) { case 'opencode': case 'dsh': break; }",
      "const label = 'claude'; ids.includes('codex'); if (p === 'kimi') {}",
      "// provider === 'cursor'",
    ].join('\n'));
    assert.deepEqual(counts, { claude: 1, codex: 1, dsh: 1, glm: 1, opencode: 1 });
  });
});

describe('scanTree', () => {
  test('skips tests, provider folders and dependencies', () => {
    const root = writeTree({
      'server/a.ts': "if (p === 'claude') {}",
      'server/a.test.ts': "if (p === 'claude') {}",
      'server/__tests__/b.ts': "if (p === 'claude') {}",
      'server/modules/providers/list/codex/c.ts': "if (p === 'codex') {}",
      'src/node_modules/x/d.js': "if (p === 'claude') {}",
      'src/e.tsx': "if (p === 'codex' && q === 'codex') {}",
    });
    assert.deepEqual(scanTree(root), { 'server/a.ts': { claude: 1 }, 'src/e.tsx': { codex: 2 } });
  });
});

describe('compareInventory', () => {
  test('reports increases, new files and decreases separately', () => {
    const baseline = { 'a.ts': { claude: 2 }, 'b.ts': { codex: 1 } };
    const current = { 'a.ts': { claude: 3, codex: 1 }, 'c.ts': { dsh: 1 } };
    assert.deepEqual(compareInventory(baseline, current), {
      increases: ['a.ts:claude 2→3', 'a.ts:codex 0→1', 'c.ts:dsh 0→1'],
      decreases: ['b.ts:codex 1→0'],
    });
  });
});

describe('CLI', () => {
  test('check passes on an equal baseline, fails naming a new comparison', () => {
    const root = writeTree({ 'server/a.ts': "if (p === 'claude') {}" });
    assert.equal(run(root, '--update').status, 0);
    assert.equal(run(root).status, 0);
    fs.appendFileSync(path.join(root, 'server/a.ts'), "\nif (p === 'claude' || p === 'codex') {}\n");
    const result = run(root);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /server\/a\.ts:claude 1→2/u);
    assert.match(result.stderr, /server\/a\.ts:codex 0→1/u);
  });

  test('--update refuses any increase and leaves the baseline untouched', () => {
    const root = writeTree({ 'server/a.ts': "if (p === 'claude') {}" });
    assert.equal(run(root, '--update').status, 0);
    const before = fs.readFileSync(path.join(root, INVENTORY_PATH), 'utf8');
    fs.appendFileSync(path.join(root, 'server/a.ts'), "\nif (p === 'codex') {}\n");
    const result = run(root, '--update');
    assert.equal(result.status, 1);
    assert.match(result.stderr, /refus/u);
    assert.equal(fs.readFileSync(path.join(root, INVENTORY_PATH), 'utf8'), before);
  });

  test('a decrease fails the check until --update lowers the baseline', () => {
    const root = writeTree({ 'server/a.ts': "if (p === 'claude') {}\nif (p === 'codex') {}\n" });
    assert.equal(run(root, '--update').status, 0);
    fs.writeFileSync(path.join(root, 'server/a.ts'), "if (p === 'claude') {}\n");
    const stale = run(root);
    assert.equal(stale.status, 1);
    assert.match(stale.stderr, /--update/u);
    assert.equal(run(root, '--update').status, 0);
    assert.equal(run(root).status, 0);
  });

  test('the committed baseline matches this checkout', () => {
    const result = run(ROOT);
    assert.equal(result.status, 0, result.stderr);
  });
});
