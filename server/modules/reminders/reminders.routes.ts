/**
 * ADR-281 §5 `/api/reminders` (mounted behind authenticateToken): the member's own fired
 * reminders. A bad id, an unknown one and another member's are the same `404 {"error":"Not found"}`.
 *
 *   curl -H "Authorization: Bearer $TOKEN" http://127.0.0.1:3001/api/reminders
 *   curl -X POST -H "Authorization: Bearer $TOKEN" http://127.0.0.1:3001/api/reminders/12/read
 */
import { Router, type Request, type RequestHandler, type Response } from 'express';

import { projectsDb } from '@/modules/database/index.js';

import { memberTimeZone } from './reminder-tools.js';
import { remindersDb, type FiredReminderRow } from './reminders.repository.js';

const ITEMS_MAX = 50;

/** The wire shape of one fired reminder. */
export type ReminderView = {
  id: number;
  text: string;
  dueAt: string;
  firedAt: string;
  readAt: string | null;
  toastPending: boolean;
  projectId: string | null;
};

export type RemindersRouterOptions = {
  writeLimiter: RequestHandler;
  readLimiter: RequestHandler;
  /** Tells the member's open tabs to read their reminders again. */
  publishChanged: (userId: number) => void;
};

const absent = (res: Response) => res.status(404).json({ error: 'Not found' });
const userOf = (req: Request): number | null => {
  const id = (req as Request & { user?: { id?: unknown } }).user?.id;
  return Number.isSafeInteger(id) && (id as number) > 0 ? id as number : null;
};
const iso = (at: number) => new Date(at).toISOString();

/** The row as the member may see it now: a project they can no longer open is not named. */
function viewOf(row: FiredReminderRow): ReminderView {
  const project = row.origin_project;
  return {
    id: row.id,
    text: row.body,
    dueAt: iso(row.due_at),
    firedAt: iso(row.fired_at),
    readAt: row.read_at === null ? null : iso(row.read_at),
    toastPending: row.toasted_at === null && row.read_at === null,
    projectId: project !== null && projectsDb.isProjectVisibleToUser(project, row.user_id) ? project : null,
  };
}

/** Runs a handler for the signed-in member, or answers 404. */
const forMember = (handler: (userId: number, req: Request, res: Response) => unknown): RequestHandler => (req, res) => {
  const userId = userOf(req);
  if (userId === null) absent(res);
  else handler(userId, req, res);
};

/** Router for `/api/reminders`; limiters and the live frame are injected at the composition root. */
export function createRemindersRouter({ writeLimiter, readLimiter, publishChanged }: RemindersRouterOptions): Router {
  const router = Router();
  router.use((_req, res, next) => { res.set('Cache-Control', 'private, no-store'); next(); });
  router.get('/', readLimiter, forMember((userId, _req, res) => res.json({
    items: remindersDb.listFired(userId, ITEMS_MAX).map(viewOf),
    unreadCount: remindersDb.unreadCount(userId),
    timeZone: memberTimeZone(userId),
  })));
  router.post('/claim-toasts', writeLimiter, forMember((userId, _req, res) => {
    const rows = remindersDb.claimToasts(userId, Date.now());
    if (rows.length > 0) publishChanged(userId);
    res.json({ items: rows.map(viewOf) });
  }));
  router.post('/read-all', writeLimiter, forMember((userId, _req, res) => {
    if (remindersDb.markAllRead(userId, Date.now()) > 0) publishChanged(userId);
    res.json({ unreadCount: 0 });
  }));
  router.post('/:id/read', writeLimiter, forMember((userId, req, res) => {
    const id = String(req.params.id);
    const read = /^[1-9]\d{0,14}$/u.test(id) ? remindersDb.markRead(userId, Number(id), Date.now()) : null;
    if (!read) return absent(res);
    if (read.changed) publishChanged(userId);
    return res.json({ reminder: viewOf(read.row), unreadCount: remindersDb.unreadCount(userId) });
  }));
  // This router owns its whole prefix, so any other path is the same uniform 404.
  router.use((_req, res) => absent(res));
  return router;
}
