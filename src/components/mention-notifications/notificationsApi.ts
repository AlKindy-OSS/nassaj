import { authenticatedFetch } from '../../utils/api';

/**
 * One row of `GET /api/notifications` (ADR-238 §3). The excerpt is plain text.
 * A `chat_mention` row (ADR-239) has no `messageId` or `sequence`.
 */
export type MentionNotification = {
  id: number;
  kind: string;
  sessionId: string;
  messageId: string | null;
  sequence: number | null;
  /** The masked display title (ADR-210), or null. */
  sessionTitle: string | null;
  actor: { userId: number; username: string } | null;
  excerpt: string;
  createdAt: string;
  readAt: string | null;
};

export type NotificationPage = { items: MentionNotification[]; nextCursor: number | null; unreadCount: number };

export const NOTIFICATIONS_PAGE_SIZE = 20;
const BASE = '/api/notifications';
const json = { 'Content-Type': 'application/json' };

const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

async function readJson(response: Response): Promise<any> {
  if (!response.ok) throw new Error(`notifications request failed: ${response.status}`);
  return response.json();
}

/** Throws on any refusal so the caller can show the error state. */
export async function fetchNotifications(before: number | null, signal?: AbortSignal): Promise<NotificationPage> {
  const query = new URLSearchParams();
  if (before !== null) query.set('before', String(before));
  query.set('limit', String(NOTIFICATIONS_PAGE_SIZE));
  const payload = await readJson(await authenticatedFetch(`${BASE}?${query}`, { signal }));
  if (!Array.isArray(payload?.items) || !isCount(payload?.unreadCount)) throw new Error('malformed notifications page');
  return {
    items: payload.items as MentionNotification[],
    nextCursor: Number.isSafeInteger(payload.nextCursor) ? payload.nextCursor : null,
    unreadCount: payload.unreadCount,
  };
}

export async function fetchUnreadCount(signal?: AbortSignal): Promise<number> {
  const payload = await readJson(await authenticatedFetch(`${BASE}/unread-count`, { signal }));
  if (!isCount(payload?.unreadCount)) throw new Error('malformed unread count');
  return payload.unreadCount;
}

/** Resolves to the server's new unread count, or null when it did not answer one. */
export async function markNotificationRead(id: number): Promise<number | null> {
  const response = await authenticatedFetch(`${BASE}/${encodeURIComponent(String(id))}/read`, { method: 'POST', headers: json });
  const payload = response.ok ? await response.json().catch(() => null) : null;
  return isCount(payload?.unreadCount) ? payload.unreadCount : null;
}

export async function markAllNotificationsRead(): Promise<number | null> {
  const response = await authenticatedFetch(`${BASE}/read-all`, { method: 'POST', headers: json });
  const payload = response.ok ? await response.json().catch(() => null) : null;
  return isCount(payload?.unreadCount) ? payload.unreadCount : null;
}

/**
 * The link a row opens: a room mention deep-links its message (ADR-238 §6); a
 * main-chat mention opens the session at its usual position (ADR-239 §7, Slice 1).
 */
export const notificationHref = (item: Pick<MentionNotification, 'kind' | 'sessionId' | 'messageId'>) => {
  const session = `/session/${encodeURIComponent(item.sessionId)}`;
  return item.kind === 'internal_mention' && item.messageId ? `${session}?im=${encodeURIComponent(item.messageId)}` : session;
};
