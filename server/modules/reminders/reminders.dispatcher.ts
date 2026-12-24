/**
 * ADR-281 §4 — the one timer that makes reminders due. A tick reads first and writes only when
 * something is due; the rows it fires are told to the member's open tabs, and one nobody claimed
 * by the next tick gets a web push. A server that was down fires what it missed on its first tick.
 */

import { runLocalUpdateBackground } from '../../services/update-writer-lease.js';

import { remindersDb, type FiredReminderRow } from './reminders.repository.js';

export const REMINDER_TICK_MS = 15_000;
const READ_KEPT_MS = 90 * 24 * 60 * 60 * 1000;

export type RemindersDispatcherDependencies = {
  /** Tells the member's open tabs to read their reminders again. */
  publishChanged: (userId: number) => void;
  /** Queues one web push for the devices of a member who enabled it. */
  push: (reminder: { userId: number; reminderId: number; text: string }) => void;
  now?: () => number;
};

function logFailure(error: unknown): void {
  // Code only: a SQLite error can quote a row.
  const { code, name } = (error ?? {}) as { code?: unknown; name?: unknown };
  console.error(JSON.stringify({ level: 'error', msg: 'reminders_tick_failed', component: 'reminders', error: String(code ?? name ?? 'unknown') }));
}

type DueWrites = { fired: FiredReminderRow[]; unseen: FiredReminderRow[] };

function writeDue(at: number): DueWrites {
  const unseen = remindersDb.takeUnseenForPush(at, at - REMINDER_TICK_MS);
  const fired = remindersDb.fireDue(at);
  for (const userId of new Set(fired.map((row) => row.user_id))) remindersDb.purgeRead(userId, at - READ_KEPT_MS);
  return { fired, unseen };
}

/** The timer; `tick` runs one round now and never throws. */
export function createRemindersDispatcher({ publishChanged, push, now = Date.now }: RemindersDispatcherDependencies) {
  let timer: ReturnType<typeof setInterval> | null = null;
  let running = false;

  async function tick(): Promise<void> {
    if (running) return;
    running = true;
    try {
      const at = now();
      if (!remindersDb.hasWork(at, at - REMINDER_TICK_MS)) return;
      // Null: an update holds the writer gate; the rows wait for a later tick.
      const done: DueWrites | null = await runLocalUpdateBackground('reminders', () => writeDue(at));
      if (!done) return;
      for (const userId of new Set(done.fired.map((row) => row.user_id))) publishChanged(userId);
      for (const row of done.unseen) push({ userId: row.user_id, reminderId: row.id, text: row.body });
    } catch (error) {
      logFailure(error);
    } finally {
      running = false;
    }
  }

  return {
    tick,
    /** Starts the timer with a round at once. Call it only once the server is serving: it writes. */
    start(): void {
      if (timer) return;
      timer = setInterval(() => { void tick(); }, REMINDER_TICK_MS);
      timer.unref?.();
      void tick();
    },
    stop(): void {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}
