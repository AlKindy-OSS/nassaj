import { authenticatedFetch } from '../../utils/api';

/** One fired reminder of the signed-in member (ADR-281 §5). The text is plain text. */
export type Reminder = {
  id: number;
  text: string;
  /** ISO UTC. */
  dueAt: string;
  firedAt: string;
  readAt: string | null;
  /** Fired and not shown on screen by any tab yet. */
  toastPending: boolean;
  /** Null when the project is gone or no longer visible to the member. */
  projectId: string | null;
};

export type ReminderList = { items: Reminder[]; unreadCount: number };

const BASE = '/api/reminders';
const POST = { method: 'POST', headers: { 'Content-Type': 'application/json' } };

const isId = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;
const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

async function readJson(response: Response): Promise<any> {
  if (!response.ok) throw new Error(`reminders request failed: ${response.status}`);
  return response.json();
}

/** The fired reminders, unread first. Throws on any refusal or malformed answer. */
export async function fetchReminders(): Promise<ReminderList> {
  const payload = await readJson(await authenticatedFetch(BASE));
  if (!Array.isArray(payload?.items) || !isCount(payload?.unreadCount)) throw new Error('malformed reminders list');
  return { items: payload.items, unreadCount: payload.unreadCount };
}

/** Takes the reminders no other tab or device has shown yet, oldest due first. */
export async function claimReminderToasts(): Promise<Reminder[]> {
  const payload = await readJson(await authenticatedFetch(`${BASE}/claim-toasts`, POST));
  return Array.isArray(payload?.items) ? payload.items : [];
}

/** Marks one reminder read and returns it; null when it is not the member's own (404). */
export async function openReminder(id: number): Promise<Reminder | null> {
  const response = await authenticatedFetch(`${BASE}/${id}/read`, POST);
  if (response.status === 404) return null;
  const payload = await readJson(response);
  if (typeof payload?.reminder?.text !== 'string') throw new Error('malformed reminder');
  return payload.reminder;
}

/** Throws when the server did not confirm. */
export async function markAllRemindersRead(): Promise<void> {
  await readJson(await authenticatedFetch(`${BASE}/read-all`, POST));
}

/** The app link that opens a reminder in a new chat. */
export const reminderHref = (id: number) => `/?reminder=${id}`;

/** The id in `?reminder=`: undefined without the parameter, null when it is not an id. */
export function reminderIdFromSearch(search: string): number | null | undefined {
  const raw = new URLSearchParams(search).get('reminder');
  if (raw === null) return undefined;
  const id = /^\d+$/.test(raw) ? Number(raw) : null;
  return isId(id) ? id : null;
}

/** Where a click on a system notification lands; the worker's own values are checked here. */
export function pushNavigationPath(message: { sessionId?: unknown; reminderId?: unknown }): string {
  if (typeof message.sessionId === 'string' && message.sessionId) return `/session/${encodeURIComponent(message.sessionId)}`;
  return isId(message.reminderId) ? reminderHref(message.reminderId) : '/';
}
