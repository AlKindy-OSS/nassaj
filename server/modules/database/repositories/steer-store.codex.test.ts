/**
 * B-2038 stage 4: the steer store keeps Codex rows (matrix lookup, no harness
 * list of its own), on a fresh schema.ts database and on a migrated one.
 *
 * - I-6: a row whose provider does not own the receipt-identity column writes
 *   NULL there; its native id rides the `verdict_json` carrier instead.
 * - A CHECK breach throws (ON CONFLICT(client_msg_id) DO NOTHING), it is never
 *   reported as a duplicate the way INSERT OR IGNORE did.
 * - P-1: boot reconcile turns every queued steer row (any provider) into
 *   `unconfirmed`, and touches nothing else.
 */
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import Database from 'better-sqlite3';

import { closeConnection, getConnection } from '../connection.js';
import { initializeDatabase } from '../init-db.js';

import { messageCoordinationDb } from './message-coordination.db.js';

const HASH = 'a'.repeat(64);
const uuidOf = (n: number) => `${String(n).padStart(8, '0')}-2222-4333-8444-555555555555`;

const steer = (n: number, provider: string, extra: Record<string, unknown> = {}) => ({
  clientMsgId: `steer-${n}`, userId: 1, provider, sessionId: 'session-1', turnId: 'turn-1',
  text: `note ${n}`, uuid: uuidOf(n), payloadSha256: HASH, ...extra,
});

/** A database built by schema.ts (fresh) or from the pre-B-1025 table, then migrated. */
async function openDatabase(kind: 'fresh' | 'migrated'): Promise<{ dir: string }> {
  const dir = await mkdtemp(path.join(process.env.NASSAJ_TEST_TMP || tmpdir(), `steer-store-${kind}-`));
  const file = path.join(dir, 'db.sqlite');
  if (kind === 'migrated') {
    const legacy = new Database(file);
    legacy.exec(`CREATE TABLE message_coordination_ingress (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT,
      client_msg_id TEXT NOT NULL UNIQUE, user_id INTEGER NOT NULL, provider TEXT NOT NULL, canonical_content TEXT NOT NULL,
      content_hash TEXT NOT NULL, request_fingerprint TEXT NOT NULL, coordination_level TEXT NOT NULL,
      lifecycle_status TEXT NOT NULL DEFAULT 'claimed', verdict_json TEXT, accepted_at TEXT, created_at TEXT NOT NULL)`);
    legacy.close();
  }
  closeConnection();
  process.env.DATABASE_PATH = file;
  await initializeDatabase();
  getConnection().prepare("INSERT INTO users (id, username, password_hash, role) VALUES (1, 'alice', 'h', 'user')").run();
  return { dir };
}

const column = (clientMsgId: string, name: string) => (getConnection()
  .prepare(`SELECT ${name} AS value FROM message_coordination_ingress WHERE client_msg_id = ?`).get(clientMsgId) as { value: unknown }).value;

for (const kind of ['fresh', 'migrated'] as const) {
  describe(`steer store on a ${kind} database`, () => {
    it('keeps a Codex steer: NULL receipt-identity column, native id in the carrier, listed with its uuid', async () => {
      const { dir } = await openDatabase(kind);
      try {
        const images = [{ bucket: 'b'.repeat(32), name: 'image_0001.png' }];
        assert.equal(messageCoordinationDb.insertSteer(steer(1, 'codex', { images })), 'inserted');
        assert.equal(column('steer-1', 'claude_user_uuid'), null, 'I-6');
        assert.deepEqual(JSON.parse(column('steer-1', 'verdict_json') as string), { steerImages: images, steerUuid: uuidOf(1) });
        const [row] = messageCoordinationDb.listSteerBySession('session-1');
        assert.deepEqual([row.uuid, row.deliveryStatus, row.images], [uuidOf(1), 'queued', images]);
        assert.equal(messageCoordinationDb.insertSteer(steer(1, 'codex')), 'duplicate', 'a real duplicate is still one');
      } finally { closeConnection(); await rm(dir, { recursive: true, force: true }); }
    });

    it('a Claude steer keeps its receipt-identity column; a harness without mid-turn input is refused', async () => {
      const { dir } = await openDatabase(kind);
      try {
        assert.equal(messageCoordinationDb.insertSteer(steer(2, 'claude', { receiptIdentity: true })), 'inserted');
        assert.equal(column('steer-2', 'claude_user_uuid'), uuidOf(2));
        assert.equal(column('steer-2', 'verdict_json'), null);
        assert.equal(messageCoordinationDb.listSteerBySession('session-1')[0].uuid, uuidOf(2));
        for (const provider of ['opencode', 'antigravity', 'cursor', 'unknown']) {
          assert.equal(messageCoordinationDb.insertSteer(steer(3, provider)), 'provider_unsupported', provider);
        }
      } finally { closeConnection(); await rm(dir, { recursive: true, force: true }); }
    });

    it('boot reconcile: queued steer rows of every provider become unconfirmed; nothing else moves', async () => {
      const { dir } = await openDatabase(kind);
      try {
        messageCoordinationDb.insertSteer(steer(4, 'codex'));
        messageCoordinationDb.insertSteer(steer(5, 'claude', { receiptIdentity: true }));
        messageCoordinationDb.insertSteer(steer(6, 'codex'));
        messageCoordinationDb.updateSteerStatus('steer-6', 1, 'delivered');
        messageCoordinationDb.claim({ userId: 1, clientMsgId: 'message-1', provider: 'codex', sessionId: 'session-1',
          canonicalContent: 'hello', coordinationLevel: 'direct' });
        const messageBefore = column('message-1', 'lifecycle_status');
        assert.equal(messageCoordinationDb.reconcileQueuedSteersAtBoot(), 2);
        assert.deepEqual(['steer-4', 'steer-5', 'steer-6'].map(id => column(id, 'delivery_status')),
          ['unconfirmed', 'unconfirmed', 'delivered']);
        assert.equal(column('message-1', 'lifecycle_status'), messageBefore);
        assert.equal(messageCoordinationDb.reconcileQueuedSteersAtBoot(), 0, 'idempotent');
      } finally { closeConnection(); await rm(dir, { recursive: true, force: true }); }
    });
  });
}

describe('steer store: a CHECK breach throws instead of reading as a duplicate', () => {
  it('fresh schema: a Codex row asking for the Claude identity column is refused by its CHECK', async () => {
    const { dir } = await openDatabase('fresh');
    try {
      assert.throws(() => messageCoordinationDb.insertSteer(steer(7, 'codex', { receiptIdentity: true })), /CHECK constraint failed/u);
      assert.equal((getConnection().prepare('SELECT count(*) AS n FROM message_coordination_ingress').get() as { n: number }).n, 0);
    } finally { closeConnection(); await rm(dir, { recursive: true, force: true }); }
  });
});
