/**
 * T-2159 qa T3 — the credential_grant_used audit: the dedupe key is kept only
 * once the row is written (a failed write is retried at the next turn), and
 * the session id stored is bounded. Runner: node:test.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, test } from 'node:test';

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'grant-use-audit-'));
const ORIGINAL_DB = process.env.DATABASE_PATH;
process.env.DATABASE_PATH = path.join(sandbox, 'test-db.sqlite');

const { initializeDatabase, closeConnection, getConnection, auditLogDb, userDb } = await import('@/modules/database/index.js');
await initializeDatabase();
const { recordCredentialGrantUse, resetCredentialGrantUseForTests } = await import('./credential-grant-use.js');

const grantee = userDb.createUser('use-grantee', 'hash', 'user');
const owner = userDb.createUser('use-owner', 'hash', 'user');

after(() => {
  try { closeConnection(); } catch { /* already closed */ }
  if (ORIGINAL_DB === undefined) delete process.env.DATABASE_PATH;
  else process.env.DATABASE_PATH = ORIGINAL_DB;
  fs.rmSync(sandbox, { recursive: true, force: true });
});

beforeEach(() => {
  resetCredentialGrantUseForTests();
  getConnection().prepare("DELETE FROM audit_log WHERE action = 'credential_grant_used'").run();
});

const usedRows = () => getConnection().prepare(
  "SELECT metadata FROM audit_log WHERE action = 'credential_grant_used' ORDER BY id",
).all() as Array<{ metadata: string }>;

test('a failed audit write is not remembered: the next turn of that session records it', () => {
  const use = { granteeUserId: grantee.id, ownerUserId: owner.id, unit: 'claude', sessionId: 'sess-retry' };
  const original = auditLogDb.recordStrict;
  auditLogDb.recordStrict = () => { throw new Error('disk full'); };
  try {
    recordCredentialGrantUse(use);
  } finally {
    auditLogDb.recordStrict = original;
  }
  assert.equal(usedRows().length, 0);
  recordCredentialGrantUse(use);
  recordCredentialGrantUse(use);
  assert.equal(usedRows().length, 1, 'recorded once the write succeeds, and only once');
});

test('the stored session id is capped', () => {
  recordCredentialGrantUse({ granteeUserId: grantee.id, ownerUserId: owner.id, unit: 'claude', sessionId: 'x'.repeat(5000) });
  const [row] = usedRows();
  assert.ok(JSON.parse(row.metadata).sessionId.length <= 128);
});
