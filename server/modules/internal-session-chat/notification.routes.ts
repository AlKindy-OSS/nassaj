/**
 * ADR-238 §3 `/api/notifications` (mounted behind authenticateToken). Every
 * route starts with the readiness gate, and every refusal (flag off, bad
 * parameter, unknown id, another user's row, a row no longer readable) is the
 * same `404 {"error":"Not found"}`.
 */
import { Router, type NextFunction, type Request, type RequestHandler, type Response } from 'express';

import { isMentionNotificationsReady } from './access.js';
import { notificationRealtime } from './notification.realtime.js';
import { internalNotificationsDb } from './notifications.js';

export type NotificationsRouterOptions = {
  /** Applied to `read` and `read-all`. */
  writeLimiter?: RequestHandler;
  /** Applied to the list and the unread count. */
  readLimiter?: RequestHandler;
};

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;
const passThrough: RequestHandler = (_req, _res, next) => next();
const absent = (res: Response) => res.status(404).json({ error: 'Not found' });
const userOf = (req: Request): number | undefined => {
  const id = (req as Request & { user?: { id?: unknown } }).user?.id;
  return Number.isInteger(id) ? id as number : undefined;
};
/** A positive integer written in decimal digits only, else undefined. */
const positiveInt = (value: unknown): number | undefined => {
  if (typeof value !== 'string' || !/^[1-9]\d{0,14}$/.test(value)) return undefined;
  return Number(value);
};

function list(req: Request, res: Response) {
  const u = userOf(req);
  const limit = req.query.limit === undefined ? DEFAULT_LIMIT : positiveInt(req.query.limit);
  const before = req.query.before === undefined ? undefined : positiveInt(req.query.before);
  if (!u || limit === undefined || limit > MAX_LIMIT || (req.query.before !== undefined && before === undefined)) {
    return absent(res);
  }
  const page = internalNotificationsDb.list(u, before, limit);
  return res.json({ ...page, unreadCount: internalNotificationsDb.unreadCount(u) });
}

function unreadCount(req: Request, res: Response) {
  const u = userOf(req);
  return u ? res.json({ unreadCount: internalNotificationsDb.unreadCount(u) }) : absent(res);
}

function readOne(req: Request, res: Response) {
  const u = userOf(req);
  const id = positiveInt(req.params.id);
  if (!u || id === undefined || !internalNotificationsDb.markRead(u, id)) return absent(res);
  notificationRealtime.publishCount(u);
  return res.json({ unreadCount: internalNotificationsDb.unreadCount(u) });
}

function readAll(req: Request, res: Response) {
  const u = userOf(req);
  if (!u) return absent(res);
  internalNotificationsDb.markAllRead(u);
  notificationRealtime.publishCount(u);
  return res.json({ unreadCount: 0 });
}

/** Router for `/api/notifications`; limiters are injected at the composition root. */
export function createNotificationsRouter(options: NotificationsRouterOptions = {}) {
  const router = Router();
  const write = options.writeLimiter ?? passThrough;
  const read = options.readLimiter ?? passThrough;
  const gate = (_req: Request, res: Response, next: NextFunction) => (isMentionNotificationsReady() ? next() : absent(res));
  router.get('/', gate, read, list);
  router.get('/unread-count', gate, read, unreadCount);
  router.post('/read-all', gate, write, readAll);
  router.post('/:id/read', gate, write, readOne);
  // This router owns its whole prefix, so any other path is the same uniform 404.
  router.use((_req: Request, res: Response) => absent(res));
  return router;
}
