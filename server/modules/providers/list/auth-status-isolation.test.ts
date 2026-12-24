/**
 * auth-status-isolation.test.ts — B-580, B-1346.
 *
 * What a member's account card or catalog reads must belong to the member who
 * asks, never to the operator. The guard passes two member ids and asserts that
 * the resolved trees differ. (The B-587 login-probe cases left with the Cursor
 * body, their only subject.)
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'auth-isolation-b580-'));
const ORIGINAL_DB = process.env.DATABASE_PATH;
process.env.DATABASE_PATH = path.join(sandbox, 'test-db.sqlite');

const { initializeDatabase, closeConnection } = await import('@/modules/database/index.js');
initializeDatabase();

after(() => {
  try { closeConnection(); } catch { /* already closed */ }
  if (ORIGINAL_DB === undefined) delete process.env.DATABASE_PATH;
  else process.env.DATABASE_PATH = ORIGINAL_DB;
  fs.rmSync(sandbox, { recursive: true, force: true });
});

/*
 * B-580 — the agy token reader had no userId parameter at all, so every
 * member's catalog fetch spent the OPERATOR's token: their catalog, their quota.
 * The parameter is positionally required now, which is what stops the next
 * reader from quietly inheriting the operator's tree again.
 */
const { getAntigravityTokenPath } = await import('./antigravity/antigravity-token-reader.js');

test('B-580: the agy token path is per member', () => {
  const first = getAntigravityTokenPath(1);
  const second = getAntigravityTokenPath(2);

  assert.notEqual(first, second, 'two members must not share one agy token');
  assert.match(first, /nassaj-users[/\\]1[/\\]/, 'member 1 resolves under their own root');
  assert.match(second, /nassaj-users[/\\]2[/\\]/, 'member 2 resolves under their own root');
  assert.match(first, /antigravity-oauth-token$/, 'the file itself must not move');
});

test('B-1346 / ADR-152 A1: nothing collapses members onto the operator agy token', () => {
  assert.notEqual(getAntigravityTokenPath(1), getAntigravityTokenPath(2));
  assert.match(getAntigravityTokenPath(1), /nassaj-users[/\\]1[/\\]/, 'member 1 never reads the operator token');
});

test('B-580 / ADR-152 A1: a null userId is refused — there is no operator token answer', () => {
  assert.throws(() => getAntigravityTokenPath(null), { code: 'CREDENTIAL_ACTOR_REQUIRED' });
});
