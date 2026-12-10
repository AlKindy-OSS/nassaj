/**
 * HTTP transport only; all authorization is enforced by the repository, which
 * re-checks room membership AND the platform session gate on every call.
 * Every refusal is the same 404 so room/session existence is never disclosed.
 *
 * T-2166 (owner decision 2026-12-10): the team room is retired for writing.
 * Only the read routes remain, so stored messages and old `internal_mention`
 * notification deep links keep working; nothing here creates or changes a row.
 */
import { Router, type NextFunction, type Request, type Response } from 'express';

import { isInternalChatReady } from './access.js';
import { internalSessionChatDb } from './repository.js';

const userOf = (req: Request): number | undefined => {
  const id = (req as Request & { user?: { id?: unknown } }).user?.id;
  return Number.isInteger(id) ? id as number : undefined;
};
/** Route param as a string; the `sessionId` param handler already validated it. */
const sessionIdOf = (req: Request): string => String(req.params.sessionId);
const absent = (res: Response) => res.status(404).json({ error: 'Not found' });
const validId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9._:-]{1,200}$/.test(value);

function getRoom(req: Request, res: Response) {
  const u = userOf(req);
  const room = u && internalSessionChatDb.roomFor(sessionIdOf(req), u);
  return room ? res.json(room) : absent(res);
}

function listMessages(req: Request, res: Response) {
  const u = userOf(req);
  const before = req.query.beforeSequence === undefined ? undefined : Number(req.query.beforeSequence);
  const limit = Math.min(100, Math.max(1, Number(req.query.limit ?? 50)));
  const beforeValid = before === undefined || (Number.isInteger(before) && before >= 1);
  if (!u || !Number.isInteger(limit) || !beforeValid) return absent(res);
  const rows = internalSessionChatDb.list(sessionIdOf(req), u, before, limit);
  return rows ? res.json({ messages: rows }) : absent(res);
}

/** ADR-238 §6 deep link: one message of this session, for a current reader; any miss is the uniform 404. */
function findMessage(req: Request, res: Response) {
  const u = userOf(req);
  const message = u && internalSessionChatDb.findInRoom(sessionIdOf(req), u, String(req.params.messageId));
  return message ? res.json(message) : absent(res);
}

/**
 * Read-only router mounted under `/api/sessions` behind authenticateToken. The
 * readiness gate is per route, never router-wide, because this router shares
 * that mount. The `sessionId` param check runs before the gate; both refuse
 * with the same 404.
 */
export function createInternalSessionChatRouter() {
  const router = Router();
  const gate = (_req: Request, res: Response, next: NextFunction) => (isInternalChatReady() ? next() : absent(res));
  router.param('sessionId', (_req, res, next, id) => (validId(id) ? next() : absent(res)));
  router.param('messageId', (_req, res, next, id) => (validId(id) ? next() : absent(res)));
  router.get('/:sessionId/internal-room', gate, getRoom);
  router.get('/:sessionId/internal-messages', gate, listMessages);
  router.get('/:sessionId/internal-messages/:messageId', gate, findMessage);
  return router;
}
