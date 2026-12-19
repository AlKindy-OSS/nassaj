/**
 * The shared-resume proof's sweep check must age its seeded files past the retention the CLI
 * actually applies. A managed policy outranks the scratch home's `cleanupPeriodDays: 1`; since
 * ADR-259 D1 it pins 3650 days, so 40-day-old files were never swept and `cleanup_safe`
 * stayed `unproven` on every version (measured live on CLI 2.1.353, 2026-12-19).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

import { managedCleanupPeriodDays, sweepAgeDays } from './prove-claude-shared-resume-lib.mjs';

const root = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'prove-shared-resume-lib-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));

function policyFile(name, body) {
  const file = path.join(root, name);
  fs.writeFileSync(file, body);
  return file;
}

test('the managed cleanupPeriodDays is read from the policy file', () => {
  assert.equal(managedCleanupPeriodDays(policyFile('pinned.json', '{"cleanupPeriodDays":3650}')), 3650);
});

test('no managed retention when the policy is absent, unreadable, or carries no valid days', () => {
  assert.equal(managedCleanupPeriodDays(path.join(root, 'missing.json')), null);
  assert.equal(managedCleanupPeriodDays(policyFile('corrupt.json', '{not json')), null);
  assert.equal(managedCleanupPeriodDays(policyFile('none.json', '{"hooks":{}}')), null);
  assert.equal(managedCleanupPeriodDays(policyFile('zero.json', '{"cleanupPeriodDays":0}')), null);
  assert.equal(managedCleanupPeriodDays(policyFile('text.json', '{"cleanupPeriodDays":"14"}')), null);
});

test('seeded files are aged past the retention the CLI applies, never inside it', () => {
  assert.equal(sweepAgeDays(null), 40, 'scratch cleanupPeriodDays 1 governs: the original 40 days');
  assert.ok(sweepAgeDays(3650) > 3650, 'the ADR-259 pin of 3650 days');
  assert.ok(sweepAgeDays(14) > 14);
  assert.equal(sweepAgeDays(1), 40, 'a one-day policy keeps the original 40 days');
});
