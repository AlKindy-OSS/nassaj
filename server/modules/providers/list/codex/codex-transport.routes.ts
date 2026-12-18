/**
 * codex-transport routes (B-2038 stage 3, ADR-222 D11). Mounted at
 * `/api/providers/codex/transport` behind authenticateToken (server/index.js).
 *
 *   GET  → CodexTransportResponse, the same for every signed-in user;
 *          503 `codex_transport_unavailable` when the row cannot be read.
 *   PUT  (owner) ← { transport: 'app-server' | 'sdk' } → CodexTransportResponse;
 *          400 `invalid_codex_transport` for any other body, 403 for a non-owner.
 *
 * curl -H "Authorization: Bearer $TOKEN" https://<node>/api/providers/codex/transport
 * curl -X PUT -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
 *   -d '{"transport":"sdk"}' https://<node>/api/providers/codex/transport
 */
import express, { type Request, type Response } from 'express';

// eslint-disable-next-line boundaries/no-unknown -- shared authentication middleware owns the canonical role predicate.
import { requireRole } from '@/middleware/auth.js';
// eslint-disable-next-line boundaries/no-unknown -- the shared keyed limiter every owner route uses.
import { createRateLimiter } from '@/middleware/rate-limit.js';

import {
  CODEX_TRANSPORT_UNAVAILABLE_CODE,
  INVALID_CODEX_TRANSPORT_CODE,
} from '../../../../../shared/codex-transport.contract.js';

import { readCodexTransport, writeCodexTransport } from './codex-transport.service.js';

type AuthedRequest = Request & { user?: { id?: unknown } };

/** Keyed by the authenticated user, like the other owner limiters' 60 s windows. */
const byUser = (req: Request) => String((req as AuthedRequest).user?.id ?? 'anonymous');

function actorOf(req: Request) {
  const id = Number((req as AuthedRequest).user?.id);
  return {
    userId: Number.isSafeInteger(id) && id > 0 ? id : null,
    ipAddress: req.ip ?? null,
    userAgent: req.get('user-agent') ?? null,
  };
}

function handleGet(_req: Request, res: Response): void {
  try {
    res.json(readCodexTransport());
  } catch {
    res.status(503).json({ error: 'The Codex transport setting cannot be read right now.', code: CODEX_TRANSPORT_UNAVAILABLE_CODE });
  }
}

function handlePut(req: Request, res: Response): void {
  const result = writeCodexTransport(req.body, actorOf(req));
  if (result.ok) {
    res.json(result.response);
    return;
  }
  res.status(400).json({ error: 'Invalid Codex transport.', code: INVALID_CODEX_TRANSPORT_CODE });
}

/** Builds the router: open GET, owner-only rate-limited PUT. */
export function createCodexTransportRouter() {
  const readLimiter = createRateLimiter({ windowMs: 60_000, max: 120, key: byUser, message: 'Too many requests, please slow down' });
  const writeLimiter = createRateLimiter({ windowMs: 60_000, max: 20, key: byUser, message: 'Too many changes, please slow down' });
  const router = express.Router();
  router.get('/', readLimiter, handleGet);
  router.put('/', writeLimiter, requireRole('owner'), handlePut);
  return router;
}
