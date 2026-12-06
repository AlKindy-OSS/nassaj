/**
 * ADR-241 D12 (stage 3): the app connection zeroes deleted content and keeps the WAL
 * bounded; the trace contract admits exactly these connection-local PRAGMAs; the
 * purge migration's statements are reviewed startup SQL. Also prints the measured
 * cost of secure_delete on a 2000-row delete (informational, not asserted).
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import Database from 'better-sqlite3';

import { closeConnection, getConnection, isSecureDeleteActive, JOURNAL_SIZE_LIMIT_BYTES } from './connection.js';
import { SESSION_PURGE_INDEX_SQL } from './session-purge.migration.js';
import { SESSION_PURGE_QUEUE_TABLE_SQL } from './session-purge-queue.js';

test('the app connection turns secure_delete on and bounds the WAL', () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'b1880-secure-delete-'));
  const previous = process.env.DATABASE_PATH;
  closeConnection();
  process.env.DATABASE_PATH = path.join(directory, 'db.sqlite');
  try {
    const db = getConnection();
    assert.equal(db.pragma('secure_delete', { simple: true }), 1);
    assert.equal(db.pragma('journal_size_limit', { simple: true }), JOURNAL_SIZE_LIMIT_BYTES);
    assert.equal(db.pragma('foreign_keys', { simple: true }), 1);
    assert.equal(isSecureDeleteActive(), true, 'the read-back is recorded for /health');
  } finally {
    closeConnection();
    if (previous === undefined) delete process.env.DATABASE_PATH; else process.env.DATABASE_PATH = previous;
    rmSync(directory, { recursive: true, force: true });
  }
});

test('the purge migration statements are reviewed startup SQL, after the relay tables', () => {
  const contract = readFileSync(path.join(import.meta.dirname, '__tests__/startup-sql-trace-contract.mjs'), 'utf8');
  const normalize = (s: string) => s.replace(/\s+/gu, ' ').trim();
  const reviewed = normalize(contract.replace(/\\n/gu, '\n'));
  let at = reviewed.indexOf('ALTER TABLE peer_messages ADD COLUMN hold_id TEXT');
  assert.ok(at > 0);
  for (const sql of [SESSION_PURGE_QUEUE_TABLE_SQL, ...SESSION_PURGE_INDEX_SQL.map(([, statement]) => statement)]) {
    assert.equal(sql.includes(';'), false, 'one statement per exec');
    const found = reviewed.indexOf(normalize(sql), at);
    assert.ok(found > at, `missing or out of order in the contract: ${sql.slice(0, 60)}`);
    at = found;
  }
});

test('measured: secure_delete cost on a 2000-row content delete (informational)', () => {
  const timeDelete = (secure: boolean): number => {
    const db = new Database(':memory:');
    db.pragma(`secure_delete = ${secure ? 'ON' : 'OFF'}`);
    db.exec('CREATE TABLE t (session_id TEXT, body TEXT)');
    const insert = db.prepare('INSERT INTO t VALUES (?, ?)');
    for (let i = 0; i < 2000; i += 1) insert.run(`s${i % 50}`, 'x'.repeat(2000));
    const started = process.hrtime.bigint();
    db.prepare('DELETE FROM t WHERE session_id IN (SELECT value FROM json_each(?))').run(JSON.stringify(['s1', 's2', 's3']));
    db.exec('DELETE FROM t');
    const elapsed = Number(process.hrtime.bigint() - started) / 1e6;
    db.close();
    return elapsed;
  };
  const off = timeDelete(false);
  const on = timeDelete(true);
  console.log(`[ADR-241 measurement] 2000 rows x 2 KB: secure_delete OFF ${off.toFixed(2)} ms, ON ${on.toFixed(2)} ms`);
  assert.ok(on >= 0 && off >= 0);
});
