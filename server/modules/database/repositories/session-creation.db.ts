import { randomUUID } from 'node:crypto';

import type { Database } from 'better-sqlite3';

import { getConnection } from '@/modules/database/connection.js';

export type CreationKey = { userId: number; sourceId: string; requestHash: string };
export type CreationRow = {
  index: number; batchHash: string; clientMsgId: string; sessionId: string | null;
  accepted: number; status: 'pending' | 'created' | 'accepted' | 'completed' | 'failed'; code: string | null;
};

function readBatch(db: Database, key: CreationKey): CreationRow[] {
  return db.prepare(`SELECT item_index AS "index", batch_hash AS batchHash, client_msg_id AS clientMsgId,
    session_id AS sessionId, accepted, status, code FROM session_creation_ledger
    WHERE user_id=@userId AND source_session_id=@sourceId AND request_hash=@requestHash
    ORDER BY item_index`).all(key) as CreationRow[];
}

/** Per actor: 12 new items/minute, at most six unconfirmed starts in that window. */
function capacity(db: Database, userId: number, count: number, now: number): boolean {
  const recent = db.prepare(`SELECT count(*) AS total,
    count(*) FILTER (WHERE status IN ('pending','created')) AS starting
    FROM session_creation_ledger WHERE user_id=? AND created_at>?`)
    .get(userId, now - 60_000) as { total: number; starting: number };
  return recent.total + count <= 12 && recent.starting + count <= 6;
}

function reserve(db: Database, key: CreationKey, batchHash: string, count: number) {
  return db.transaction(() => {
    const rows = readBatch(db, key);
    if (rows.length) {
      if (rows.length !== count || rows.some((row, i) => row.index !== i || row.batchHash !== batchHash)) {
        return { error: 'request_conflict' } as const;
      }
      return { fresh: false, rows } as const;
    }
    const now = Date.now();
    if (!capacity(db, key.userId, count, now)) return { error: 'rate_limited' } as const;
    const insert = db.prepare(`INSERT INTO session_creation_ledger
      (user_id, source_session_id, request_hash, batch_hash, item_index, client_msg_id, created_at)
      VALUES (@userId, @sourceId, @requestHash, @batchHash, @index, @clientMsgId, @now)`);
    for (let index = 0; index < count; index++) {
      insert.run({ ...key, batchHash, index, clientMsgId: randomUUID(), now });
    }
    return { fresh: true, rows: readBatch(db, key) } as const;
  }).immediate();
}

/** One immediate transaction claims the entire batch. Callbacks only advance their own random id. */
export function createSessionCreationLedger(connection: () => Database) {
  return {
    /** A retry of an existing key only reads current status, even after a restart. */
    reserve: (key: CreationKey, hash: string, count: number) => reserve(connection(), key, hash, count),
    /** Project only the actor's source and request. */
    read: (key: CreationKey) => readBatch(connection(), key),
    /** A child id is bound once, independently of acceptance. */
    created: (id: string, sessionId: string) => connection().prepare(`UPDATE session_creation_ledger
      SET session_id=?, status='created' WHERE client_msg_id=? AND status='pending'`).run(sessionId, id).changes,
    /** A matching receipt may arrive after the caller's timeout. */
    accepted: (id: string, sessionId: string) => connection().prepare(`UPDATE session_creation_ledger
      SET status='accepted', accepted=1 WHERE client_msg_id=? AND session_id=? AND status='created'`).run(id, sessionId).changes,
    /** Completion is only meaningful after acceptance. */
    completed: (id: string) => connection().prepare(`UPDATE session_creation_ledger
      SET status='completed' WHERE client_msg_id=? AND status='accepted'`).run(id).changes,
    /** Terminal failure preserves prior acceptance and the allocated address. */
    failed: (id: string, code: string) => connection().prepare(`UPDATE session_creation_ledger
      SET status='failed', code=? WHERE client_msg_id=? AND status IN ('pending','created','accepted')`).run(code, id).changes,
  };
}

export const sessionCreationDb = createSessionCreationLedger(getConnection);
