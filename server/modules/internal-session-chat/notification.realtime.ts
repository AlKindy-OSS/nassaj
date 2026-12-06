/**
 * ADR-238 §4: the count-only `notifications.count` frame on `/ws`. Requests are
 * coalesced per user on a ~100 ms trailing timer; the count is computed when the
 * timer fires. Delivery goes to the user's tracked sockets that are ALSO chat
 * (/ws) clients: /shell and /terminal sockets are tracked too, and a JSON frame
 * there would be written into a terminal stream.
 *
 * The socket registry is injected at the composition root so this module never
 * imports the websocket graph; until it is configured no frame is sent.
 */
import { isMentionNotificationsReady } from './access.js';
import { internalNotificationsDb } from './notifications.js';

export type NotificationSocket = { readyState: number; send: (frame: string) => void };
export type NotificationSocketSources = {
  /** Every authenticated socket of the user, whatever its path. */
  socketsOfUser: (userId: number) => Iterable<NotificationSocket>;
  /** True only for a `/ws` chat client socket. */
  isChatSocket: (socket: NotificationSocket) => boolean;
};

const OPEN = 1;
const noSockets: NotificationSocketSources = { socketsOfUser: () => [], isChatSocket: () => false };
let sources = noSockets;

/** Installs the socket registry; `null` restores the send-nothing default. */
export function configureNotificationSockets(next: NotificationSocketSources | null): void {
  sources = next ?? noSockets;
}

const COALESCE_MS = 100;
const pending = new Map<number, ReturnType<typeof setTimeout>>();

/** Computes the user's count and sends it to their open /ws sockets; never throws. */
function deliverCount(userId: number): void {
  try {
    if (!isMentionNotificationsReady()) return;
    const sockets = [...sources.socketsOfUser(userId)]
      .filter(socket => sources.isChatSocket(socket) && socket.readyState === OPEN);
    if (sockets.length === 0) return;
    const frame = JSON.stringify({ type: 'notifications.count', unreadCount: internalNotificationsDb.unreadCount(userId) });
    for (const socket of sockets) {
      try {
        socket.send(frame);
      } catch {
        /* a dead socket is removed by its own close handler */
      }
    }
  } catch {
    /* the database may be closing; the client refetches on reconnect or focus */
  }
}

export const notificationRealtime = {
  /** Requests a count frame for `userId` (after commit); bursts collapse into one frame. */
  publishCount(userId: number): void {
    if (!Number.isInteger(userId) || pending.has(userId)) return;
    const timer = setTimeout(() => {
      pending.delete(userId);
      deliverCount(userId);
    }, COALESCE_MS);
    timer.unref?.();
    pending.set(userId, timer);
  },
  /** Delivers every pending request now (shutdown paths and tests). */
  flush(): void {
    for (const [userId, timer] of [...pending]) {
      clearTimeout(timer);
      pending.delete(userId);
      deliverCount(userId);
    }
  },
  /** Drops every pending request without sending. */
  cancelAll(): void {
    for (const timer of pending.values()) clearTimeout(timer);
    pending.clear();
  },
};
