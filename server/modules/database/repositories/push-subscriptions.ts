/**
 * Push subscriptions repository.
 *
 * Persists browser push subscription endpoints and keys per user.
 */

import { createHash } from 'node:crypto';

import { getConnection } from '@/modules/database/connection.js';

import { notificationPreferencesDb } from './notification-preferences.js';

type DeviceState = { subscribed: boolean; webPush: boolean; binding?: string };
type DeviceKeys = { p256dh: string; auth: string };
/** Which events one device receives (T-2202). 'all' is the column default. */
export const PUSH_EVENT_LEVELS = ['all', 'important', 'none'] as const;
export type PushEventLevel = (typeof PUSH_EVENT_LEVELS)[number];

/** True when `value` is a stored event level. */
export const isPushEventLevel = (value: unknown): value is PushEventLevel =>
  typeof value === 'string' && (PUSH_EVENT_LEVELS as readonly string[]).includes(value);

type PushSubscriptionLookupRow = {
  endpoint: string;
  keys_p256dh: string;
  keys_auth: string;
  event_level: PushEventLevel;
};

/** Opaque account/browser label for delivery matching, never a login credential. */
function deviceBinding(userId: number, endpoint: string, p256dh: string): string {
  return createHash('sha256').update(JSON.stringify([userId, endpoint, p256dh])).digest('hex');
}

function deviceState(userId: number, endpoint: string, keys?: DeviceKeys): DeviceState {
  const row = getConnection().prepare(
    'SELECT keys_p256dh, keys_auth FROM push_subscriptions WHERE user_id = ? AND endpoint = ?'
  ).get(userId, endpoint) as Omit<PushSubscriptionLookupRow, 'endpoint'> | undefined;
  const subscribed = Boolean(row && (!keys || (row.keys_p256dh === keys.p256dh && row.keys_auth === keys.auth)));
  const webPush = notificationPreferencesDb.getPreferences(userId).channels.webPush;
  return subscribed && keys
    ? { subscribed, webPush, binding: deviceBinding(userId, endpoint, keys.p256dh) }
    : { subscribed, webPush };
}

function updatePushChannel(userId: number, webPush: boolean): void {
  const prefs = notificationPreferencesDb.getPreferences(userId);
  if (prefs.channels.webPush !== webPush) {
    notificationPreferencesDb.updatePreferences(userId, { ...prefs, channels: { ...prefs.channels, webPush } });
  }
}

export const pushSubscriptionsDb = {
  deviceBinding,

  /** Forget just the departing browser without changing the account's preference. */
  detachDevice(userId: number, binding: string): void {
    if (typeof binding !== 'string' || !/^[a-f0-9]{64}$/.test(binding)) return;
    const db = getConnection();
    db.transaction(() => {
      const device = pushSubscriptionsDb.getSubscriptions(userId)
        .find(row => deviceBinding(userId, row.endpoint, row.keys_p256dh) === binding);
      if (!device) return;
      db.prepare('DELETE FROM push_subscriptions WHERE user_id = ? AND endpoint = ? AND keys_p256dh = ? AND keys_auth = ?')
        .run(userId, device.endpoint, device.keys_p256dh, device.keys_auth);
    })();
  },

  /** Read only the caller's registration, never the keys or another user's identity. */
  getDeviceState(userId: number, endpoint: string, keys?: DeviceKeys): DeviceState {
    return getConnection().transaction(() => deviceState(userId, endpoint, keys))();
  },

  /** Persist device registration and account preference together, or neither. */
  enableDevice(userId: number, endpoint: string, keys: DeviceKeys): DeviceState {
    return getConnection().transaction(() => {
      pushSubscriptionsDb.saveSubscription(userId, endpoint, keys.p256dh, keys.auth);
      updatePushChannel(userId, true);
      return deviceState(userId, endpoint, keys);
    })();
  },

  /** Ignore absent endpoints and stale delivery failures for a rotated subscription. */
  disableDevice(userId: number, endpoint: string, expired?: Omit<PushSubscriptionLookupRow, 'event_level'>): DeviceState {
    const db = getConnection();
    return db.transaction(() => {
      const result = expired
        ? db.prepare('DELETE FROM push_subscriptions WHERE user_id = ? AND endpoint = ? AND keys_p256dh = ? AND keys_auth = ?')
          .run(userId, endpoint, expired.keys_p256dh, expired.keys_auth)
        : db.prepare('DELETE FROM push_subscriptions WHERE user_id = ? AND endpoint = ?').run(userId, endpoint);
      if (result.changes && !db.prepare('SELECT 1 FROM push_subscriptions WHERE user_id = ? LIMIT 1').get(userId)) {
        updatePushChannel(userId, false);
      }
      return deviceState(userId, endpoint);
    })();
  },

  /** Upserts a push subscription endpoint for a user. */
  createPushSubscription(
    userId: number,
    endpoint: string,
    keysP256dh: string,
    keysAuth: string
  ): void {
    const db = getConnection();
    db.transaction(() => {
      db.prepare(
        `DELETE FROM push_outbox WHERE endpoint = ? AND EXISTS (
           SELECT 1 FROM push_subscriptions s WHERE s.endpoint = push_outbox.endpoint
           AND s.user_id = ? AND (s.keys_p256dh <> ? OR s.keys_auth <> ?)
         )`
      ).run(endpoint, userId, keysP256dh, keysAuth);
      const result = db.prepare(
        `INSERT INTO push_subscriptions (user_id, endpoint, keys_p256dh, keys_auth)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(endpoint) DO UPDATE SET
           keys_p256dh = excluded.keys_p256dh,
           keys_auth = excluded.keys_auth
         WHERE push_subscriptions.user_id = excluded.user_id`
      ).run(userId, endpoint, keysP256dh, keysAuth);
      if (!result.changes) throw new Error('Subscription unavailable');
    })();
  },

  /** Returns all subscriptions for a user. */
  getPushSubscriptions(userId: number): PushSubscriptionLookupRow[] {
    const db = getConnection();
    return db
      .prepare(
        'SELECT endpoint, keys_p256dh, keys_auth, event_level FROM push_subscriptions WHERE user_id = ?'
      )
      .all(userId) as PushSubscriptionLookupRow[];
  },

  /** The event level of a device the user owns, or null when it is not theirs. */
  getEventLevel(userId: number, endpoint: string): PushEventLevel | null {
    const row = getConnection()
      .prepare('SELECT event_level FROM push_subscriptions WHERE user_id = ? AND endpoint = ?')
      .get(userId, endpoint) as { event_level: PushEventLevel } | undefined;
    return row?.event_level ?? null;
  },

  /** Sets the event level of a device the user owns; false when it is not theirs. */
  setEventLevel(userId: number, endpoint: string, level: PushEventLevel): boolean {
    const db = getConnection();
    return db.transaction(() => {
      const result = db.prepare(
        'UPDATE push_subscriptions SET event_level = ? WHERE user_id = ? AND endpoint = ?'
      ).run(level, userId, endpoint);
      if (result.changes && level === 'none') db.prepare('DELETE FROM push_outbox WHERE endpoint = ?').run(endpoint);
      return result.changes === 1;
    })();
  },

  /** Deletes one subscription by endpoint. */
  deletePushSubscription(endpoint: string): void {
    const db = getConnection();
    db.prepare('DELETE FROM push_subscriptions WHERE endpoint = ?').run(endpoint);
  },

  /** Deletes all subscriptions for a user. */
  deletePushSubscriptionsForUser(userId: number): void {
    const db = getConnection();
    db.prepare('DELETE FROM push_subscriptions WHERE user_id = ?').run(userId);
  },

  // Legacy aliases used by existing services/routes
  saveSubscription(
    userId: number,
    endpoint: string,
    keysP256dh: string,
    keysAuth: string
  ): void {
    pushSubscriptionsDb.createPushSubscription(
      userId,
      endpoint,
      keysP256dh,
      keysAuth
    );
  },
  getSubscriptions(userId: number): PushSubscriptionLookupRow[] {
    return pushSubscriptionsDb.getPushSubscriptions(userId);
  },
  removeSubscription(endpoint: string): void {
    pushSubscriptionsDb.deletePushSubscription(endpoint);
  },
  removeAllForUser(userId: number): void {
    pushSubscriptionsDb.deletePushSubscriptionsForUser(userId);
  },
};

