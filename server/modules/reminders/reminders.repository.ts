/**
 * ADR-281 §3/§4 — the `reminders` rows. Every query names its member, except the timer's own.
 * "Once" is a single conditional UPDATE each time, so two tabs, devices or processes never both win.
 */

import { getConnection } from '@/modules/database/index.js';

export type ReminderRow = {
  id: number;
  user_id: number;
  origin_project: string | null;
  body: string;
  due_at: number;
  fired_at: number | null;
  toasted_at: number | null;
  read_at: number | null;
};
export type FiredReminderRow = ReminderRow & { fired_at: number };

const COLUMNS = 'id, user_id, origin_project, body, due_at, fired_at, toasted_at, read_at';
const byDue = (a: ReminderRow, b: ReminderRow) => a.due_at - b.due_at || a.id - b.id;

export type NewReminder = { userId: number; originProject: string | null; body: string; dueAt: number };

export const remindersDb = {
  /** Adds one reminder; null when the member already has `cap` pending ones. */
  add({ userId, originProject, body, dueAt }: NewReminder, now: number, cap: number): ReminderRow | null {
    return (getConnection().prepare(`INSERT INTO reminders (user_id, origin_project, body, due_at, created_at)
      SELECT @userId, @originProject, @body, @dueAt, @now
      WHERE (SELECT COUNT(*) FROM reminders WHERE user_id = @userId AND fired_at IS NULL) < @cap
      RETURNING ${COLUMNS}`).get({ userId, originProject, body, dueAt, now, cap }) as ReminderRow | undefined) ?? null;
  },

  /** The member's reminders that are not due yet, the soonest first (at most the pending cap). */
  listPending(userId: number): ReminderRow[] {
    return getConnection().prepare(`SELECT ${COLUMNS} FROM reminders
      WHERE user_id = ? AND fired_at IS NULL ORDER BY due_at, id`).all(userId) as ReminderRow[];
  },

  /** Deletes one pending reminder of the member; returns it, or null. */
  cancelPending(userId: number, id: number): ReminderRow | null {
    return (getConnection().prepare(`DELETE FROM reminders WHERE id = ? AND user_id = ? AND fired_at IS NULL
      RETURNING ${COLUMNS}`).get(id, userId) as ReminderRow | undefined) ?? null;
  },

  /** True when the timer has a row to fire, or one fired before `firedBefore` whose push is undecided. */
  hasWork(now: number, firedBefore: number): boolean {
    return getConnection().prepare(`SELECT 1 FROM reminders
      WHERE (fired_at IS NULL AND due_at <= ?) OR (fired_at <= ? AND push_checked_at IS NULL) LIMIT 1`)
      .get(now, firedBefore) !== undefined;
  },

  /** Fires every due reminder, each exactly once. */
  fireDue(now: number): FiredReminderRow[] {
    return getConnection().prepare(`UPDATE reminders SET fired_at = ? WHERE fired_at IS NULL AND due_at <= ?
      RETURNING ${COLUMNS}`).all(now, now) as FiredReminderRow[];
  },

  /** Settles the push of every row fired by `firedBefore`; returns the rows nobody has seen. */
  takeUnseenForPush(now: number, firedBefore: number): FiredReminderRow[] {
    const settled = getConnection().prepare(`UPDATE reminders SET push_checked_at = ?
      WHERE fired_at <= ? AND push_checked_at IS NULL RETURNING ${COLUMNS}`).all(now, firedBefore) as FiredReminderRow[];
    return settled.filter((row) => row.toasted_at === null && row.read_at === null).sort(byDue);
  },

  /** Deletes the member's reminders read before `readBefore`. */
  purgeRead(userId: number, readBefore: number): void {
    getConnection().prepare('DELETE FROM reminders WHERE user_id = ? AND read_at < ?').run(userId, readBefore);
  },

  /** The member's fired reminders: unread first, then the newest. */
  listFired(userId: number, limit: number): FiredReminderRow[] {
    return getConnection().prepare(`SELECT ${COLUMNS} FROM reminders WHERE user_id = ? AND fired_at IS NOT NULL
      ORDER BY read_at IS NOT NULL, due_at DESC, id DESC LIMIT ?`).all(userId, limit) as FiredReminderRow[];
  },

  /** How many fired reminders the member has not read. */
  unreadCount(userId: number): number {
    return (getConnection().prepare(`SELECT COUNT(*) AS count FROM reminders
      WHERE user_id = ? AND fired_at IS NOT NULL AND read_at IS NULL`).get(userId) as { count: number }).count;
  },

  /** Takes every toast the member has waiting, the oldest due first; a row is only ever returned once. */
  claimToasts(userId: number, now: number): FiredReminderRow[] {
    return (getConnection().prepare(`UPDATE reminders SET toasted_at = ?
      WHERE user_id = ? AND fired_at IS NOT NULL AND toasted_at IS NULL AND read_at IS NULL
      RETURNING ${COLUMNS}`).all(now, userId) as FiredReminderRow[]).sort(byDue);
  },

  /** Marks one fired reminder read; `changed` is false when it was read before. Null when it is not the member's. */
  markRead(userId: number, id: number, now: number): { row: FiredReminderRow; changed: boolean } | null {
    const db = getConnection();
    const { changes } = db.prepare(`UPDATE reminders SET read_at = ?
      WHERE id = ? AND user_id = ? AND fired_at IS NOT NULL AND read_at IS NULL`).run(now, id, userId);
    const row = db.prepare(`SELECT ${COLUMNS} FROM reminders WHERE id = ? AND user_id = ? AND fired_at IS NOT NULL`)
      .get(id, userId) as FiredReminderRow | undefined;
    return row ? { row, changed: changes > 0 } : null;
  },

  /** Marks all the member's fired reminders read; returns how many changed. */
  markAllRead(userId: number, now: number): number {
    return getConnection().prepare(`UPDATE reminders SET read_at = ?
      WHERE user_id = ? AND fired_at IS NOT NULL AND read_at IS NULL`).run(now, userId).changes;
  },
};
