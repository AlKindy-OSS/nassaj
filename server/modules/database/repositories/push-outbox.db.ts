/**
 * Durable web-push outbox repository (T-2202).
 *
 * One row per (notification, device). `next_attempt_at` doubles as the claim
 * lease: a sender moves it forward before sending, so two processes on the same
 * database (a draining old server and its successor) never send one row twice
 * within a lease, and a row whose sender died becomes due again afterwards.
 */

import { getConnection } from '@/modules/database/connection.js';

import { decryptCredentialValue, encryptCredentialValue } from '@/modules/database/database-credential-crypto.js';

import { pushSubscriptionsDb } from './push-subscriptions.js';

export type PushOutboxRow = {
  id: number;
  user_id: number;
  endpoint: string;
  keys_p256dh: string;
  keys_auth: string;
  payload_json: string;
  attempts: number;
  next_attempt_at: number;
};

type Device = Pick<PushOutboxRow, 'endpoint' | 'keys_p256dh' | 'keys_auth'>;

function payloadContext(id: number, userId: number, device: Device) {
  const binding = pushSubscriptionsDb.deviceBinding(userId, device.endpoint, device.keys_p256dh);
  return { id, userId, credentialType: 'push_outbox:' + binding };
}

export const pushOutboxDb = {
  /** Queues one payload for one device, due immediately. */
  enqueue(userId: number, device: Device, payloadJson: string, now: number, ttlMs: number): void {
    const db = getConnection();
    db.transaction(() => {
      // Reserve the id for authenticated encryption. A failure rolls back the placeholder.
      const result = db.prepare(
        `INSERT INTO push_outbox (endpoint, payload_json, attempts, next_attempt_at, expires_at, created_at)
         SELECT endpoint, '', 0, ?, ?, ? FROM push_subscriptions
         WHERE user_id = ? AND endpoint = ? AND keys_p256dh = ? AND keys_auth = ? AND event_level <> 'none'`
      ).run(now, now + ttlMs, now, userId, device.endpoint, device.keys_p256dh, device.keys_auth);
      if (!result.changes) return;
      const id = Number(result.lastInsertRowid);
      const encrypted = encryptCredentialValue(payloadJson, payloadContext(id, userId, device));
      db.prepare('UPDATE push_outbox SET payload_json = ? WHERE id = ?').run(encrypted, id);
    })();
  },

  /** Authenticate a claimed payload against its row, account and current device. */
  readPayload(row: PushOutboxRow): string {
    return decryptCredentialValue(row.payload_json, payloadContext(row.id, row.user_id, row));
  },

  /** Due, unexpired rows joined with their device keys, oldest first. */
  listDue(now: number, limit: number): PushOutboxRow[] {
    return getConnection().prepare(
      `SELECT o.id, o.endpoint, s.user_id, s.keys_p256dh, s.keys_auth, o.payload_json, o.attempts, o.next_attempt_at
         FROM push_outbox o JOIN push_subscriptions s ON s.endpoint = o.endpoint
        WHERE o.next_attempt_at <= ? AND o.expires_at > ?
        ORDER BY o.next_attempt_at, o.id LIMIT ?`
    ).all(now, now, limit) as PushOutboxRow[];
  },

  /** Claims a listed row until `leaseUntil`; false when another sender took it first. */
  claim(row: PushOutboxRow, leaseUntil: number): boolean {
    return getConnection().prepare(
      'UPDATE push_outbox SET next_attempt_at = ? WHERE id = ? AND next_attempt_at = ?'
    ).run(leaseUntil, row.id, row.next_attempt_at).changes === 1;
  },

  /** Records a failed attempt and when to try again. */
  reschedule(id: number, attempts: number, nextAttemptAt: number): void {
    getConnection().prepare('UPDATE push_outbox SET attempts = ?, next_attempt_at = ? WHERE id = ?')
      .run(attempts, nextAttemptAt, id);
  },

  /** Removes a delivered, exhausted or undeliverable row. */
  remove(id: number): void {
    getConnection().prepare('DELETE FROM push_outbox WHERE id = ?').run(id);
  },

  /** Deletes expired rows; returns how many. */
  purgeExpired(now: number): number {
    return getConnection().prepare('DELETE FROM push_outbox WHERE expires_at <= ?').run(now).changes;
  },

  /** The earliest pending attempt time, or null when the outbox is empty. */
  nextDueAt(): number | null {
    const row = getConnection().prepare('SELECT MIN(next_attempt_at) AS at FROM push_outbox')
      .get() as { at: number | null };
    return row.at;
  },
};
