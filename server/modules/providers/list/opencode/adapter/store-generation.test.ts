/**
 * ADR-268 §5: the store generation resolver and the gen-2 relations, on the store captured
 * from real binaries (gen 1 wrote a conversation, gen 2 migrated it, resumed it and wrote a
 * new one).
 */
import { removeSandbox, sandboxRoot } from '@/modules/providers/tests/helpers/hermetic-sandbox.js';
import assert from 'node:assert/strict';
import path from 'node:path';
import Database from 'better-sqlite3';
import { after, describe, it } from 'node:test';

import {
  OPENCODE_STORE_AHEAD_CODE,
  openOpenCodeStoreForMajor,
  resolveOpenCodeStoreGeneration,
  type OpenCodeStoreHandle,
} from './store-generation.js';
import { STORE_FIXTURE, writeLegacyStore, writeMigratedStore } from './gen2/__tests__/store-fixture.js';

after(() => removeSandbox());

const LEGACY = new Set(['session', 'message', 'part', 'session_message']);
const MIGRATED = new Set([...LEGACY, 'session_v2', 'session_part']);
const migratedDb = writeMigratedStore(path.join(sandboxRoot, 'migrated', 'opencode.db'));
const legacyDb = writeLegacyStore(path.join(sandboxRoot, 'legacy', 'opencode.db'));

function open(dbPath: string, major: number | null): OpenCodeStoreHandle {
  const opened = openOpenCodeStoreForMajor(dbPath, major);
  assert.ok(opened.ok, 'the store opens');
  return opened.store;
}

describe('resolveOpenCodeStoreGeneration (ADR-268 §5 table)', () => {
  it('installed 1, no session_v2: gen 1', () => {
    assert.equal(resolveOpenCodeStoreGeneration(1, LEGACY).generation, 1);
  });
  it('installed 2, no session_v2 (crossed, no gen-2 turn yet): gen 1', () => {
    assert.equal(resolveOpenCodeStoreGeneration(2, LEGACY).generation, 1);
  });
  it('installed 2, session_v2: gen 2', () => {
    assert.equal(resolveOpenCodeStoreGeneration(2, MIGRATED).generation, 2);
  });
  it('all installed versions use the schema, never frozen tables', () => {
    for (const version of [null, 0, 1, 2, 3, 33]) {
      assert.equal(resolveOpenCodeStoreGeneration(version, LEGACY).generation, 1);
      assert.equal(resolveOpenCodeStoreGeneration(version, MIGRATED).generation, 2);
    }
  });
});

describe('openOpenCodeStoreForMajor on the captured store', () => {
  it('refuses unknown and incomplete schemas without reading the frozen tables', () => {
    const isolated = writeMigratedStore(path.join(sandboxRoot, 'partial', 'opencode.db'));
    const db = new Database(isolated);
    db.exec('ALTER TABLE session_part RENAME COLUMN ordinal TO changed');
    db.close();
    assert.deepEqual(openOpenCodeStoreForMajor(isolated, 2), { ok: false, refusal: OPENCODE_STORE_AHEAD_CODE });
    assert.equal(resolveOpenCodeStoreGeneration(null, new Set(['session_v3', ...MIGRATED])).generation, null);
  });

  it('after migration the old conversation lists with its gen-2 turn; the frozen legacy row does not', () => {
    const store = open(migratedDb, 2);
    try {
      const rows = store.db.prepare(`SELECT id, parent_id, directory, tokens_input FROM ${store.relations.sessions} AS s ORDER BY id`)
        .all() as Array<{ id: string; parent_id: string | null; directory: string; tokens_input: number }>;
      assert.deepEqual(rows.map((row) => row.id).sort(),
        [STORE_FIXTURE.migrated, STORE_FIXTURE.migratedChild, STORE_FIXTURE.fresh, STORE_FIXTURE.freshChild].sort());
      const frozen = store.db.prepare('SELECT tokens_input FROM session WHERE id = ?').get(STORE_FIXTURE.migrated) as { tokens_input: number };
      const current = rows.find((row) => row.id === STORE_FIXTURE.migrated);
      assert.ok(current && current.tokens_input > frozen.tokens_input, 'the gen-2 row counts the turn made after the crossing');
    } finally {
      store.db.close();
    }
  });

  it('messages keep their gen-1 ids and read in the gen-1 shape (role, modelID, providerID)', () => {
    const legacy = open(legacyDb, 1);
    const migrated = open(migratedDb, 2);
    try {
      const sql = (relations: OpenCodeStoreHandle['relations']) =>
        `SELECT id, data FROM ${relations.messages} AS m WHERE session_id = ? ORDER BY time_created, id`;
      const before = legacy.db.prepare(sql(legacy.relations)).all(STORE_FIXTURE.migrated) as Array<{ id: string; data: string }>;
      const after = migrated.db.prepare(sql(migrated.relations)).all(STORE_FIXTURE.migrated) as Array<{ id: string; data: string }>;
      assert.deepEqual(after.slice(0, before.length).map((row) => row.id), before.map((row) => row.id));
      assert.equal(after.length, before.length + 2, 'one user and one assistant message from the gen-2 turn');
      for (const [index, row] of before.entries()) {
        const old = JSON.parse(row.data);
        const now = JSON.parse(after[index].data);
        assert.equal(now.role, old.role);
        if (old.role === 'assistant') {
          // The migration drops only `tokens.total`, which no reader uses.
          const { total: _total, ...oldTokens } = old.tokens;
          assert.deepEqual([now.providerID, now.modelID, now.tokens], [old.providerID, old.modelID, oldTokens]);
        }
      }
    } finally {
      legacy.db.close();
      migrated.db.close();
    }
  });

  it('parts: migrated content, gen-2 rows and the user text, with gen-1 tool fields', () => {
    const store = open(migratedDb, 2);
    try {
      const parts = (sessionId: string) => (store.db.prepare(
        `SELECT p.id AS id, p.data AS data FROM ${store.relations.parts} AS p WHERE p.session_id = ? ORDER BY p.time_created, p.id`,
      ).all(sessionId) as Array<{ id: string; data: string }>).map((row) => ({ id: row.id, ...JSON.parse(row.data) }));
      const old = parts(STORE_FIXTURE.migrated);
      assert.ok(old.some((part) => part.type === 'text' && part.text === '"gen1 first"'), 'migrated user text');
      const bash = old.find((part) => part.type === 'tool' && part.tool === 'bash');
      assert.ok(bash?.callID && bash.state.status === 'completed', 'migrated tool part in the gen-1 shape');
      assert.ok(old.some((part) => part.type === 'text' && part.text === 'resumed on gen2'), 'the gen-2 reply of the resumed turn');
      const fresh = parts(STORE_FIXTURE.fresh);
      const shell = fresh.find((part) => part.type === 'tool' && part.tool === 'shell');
      assert.equal(shell?.callID, 'call_7');
      assert.equal(shell?.state.output, 'from-gen2\n');
      assert.ok(fresh.some((part) => part.type === 'text' && part.text === 'gen2 new'), 'gen-2 user text');
      assert.equal(new Set(fresh.map((part) => part.id)).size, fresh.length, 'part ids are unique');
      assert.deepEqual(parts(STORE_FIXTURE.fresh).map((part) => part.id), fresh.map((part) => part.id), 'stable across reads');
    } finally {
      store.db.close();
    }
  });
});
