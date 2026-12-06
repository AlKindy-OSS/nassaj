/**
 * ADR-239 §1: `GET /api/sessions/:sessionId/mentionable?q=` and, for a new
 * conversation, `GET /api/projects/:projectId/mentionable?q=`. Every refusal
 * (feature off, bad parameter, no read access, unknown id) is the same
 * `404 {"error":"Not found"}`. Paths are absolute so the router can be mounted
 * at the application root without wrapping other `/api` routes.
 */
import { Router, type Request, type RequestHandler, type Response } from 'express';

import { isMainChatMentionsReady } from './access.js';
import { mentionableForProject, mentionableForSession, type MentionablePerson } from './mentionable.js';

export type MentionableRouterOptions = {
  /** authenticateToken at the composition root (tests inject their own user). */
  authenticate?: RequestHandler;
  /** 120/min per user. */
  limiter?: RequestHandler;
};

const MAX_QUERY = 64;
const passThrough: RequestHandler = (_req, _res, next) => next();
const absent = (res: Response) => res.status(404).json({ error: 'Not found' });
const validId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9._:-]{1,200}$/.test(value);
const userOf = (req: Request): number | undefined => {
  const id = (req as Request & { user?: { id?: unknown } }).user?.id;
  return Number.isInteger(id) ? id as number : undefined;
};
/** `q` as a bounded string ('' when absent), else undefined. */
const queryOf = (req: Request): string | undefined => {
  const q = req.query.q ?? '';
  return typeof q === 'string' && q.length <= MAX_QUERY ? q : undefined;
};

function answer(req: Request, res: Response, id: unknown,
  find: (id: string, caller: number, query: string) => MentionablePerson[] | null) {
  const caller = userOf(req);
  const query = queryOf(req);
  if (!isMainChatMentionsReady() || caller === undefined || query === undefined || !validId(id)) return absent(res);
  const items = find(id, caller, query);
  return items ? res.json({ items }) : absent(res);
}

/** Router with the two suggestion routes; mount with `app.use(router)`. */
export function createMentionableRouter(options: MentionableRouterOptions = {}) {
  const router = Router();
  const auth = options.authenticate ?? passThrough;
  const limit = options.limiter ?? passThrough;
  router.get('/api/sessions/:sessionId/mentionable', auth, limit,
    (req, res) => answer(req, res, req.params.sessionId, mentionableForSession));
  router.get('/api/projects/:projectId/mentionable', auth, limit,
    (req, res) => answer(req, res, req.params.projectId, mentionableForProject));
  return router;
}
