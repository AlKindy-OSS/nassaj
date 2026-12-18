/**
 * harness-availability routes (ADR-258 D9, T-2231). Mounted at
 * `/api/harness-availability` behind authenticateToken (server/index.js).
 *
 *   GET  → HarnessAvailabilityResponse, the same for every signed-in user;
 *          503 `harness_availability_unavailable` when the row is unreadable.
 *   PUT  (owner) ← HarnessAvailabilityUpdate → HarnessAvailabilityResponse;
 *          400 `invalid_harness_availability` + reason, 409
 *          `harness_availability_conflict` + the current state.
 *
 * curl -H "Authorization: Bearer $TOKEN" https://<node>/api/harness-availability
 * curl -X PUT -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
 *   -d '{"disabled":["codex"],"defaultHarness":null,"revision":0}' https://<node>/api/harness-availability
 */
import express, { type Request, type Response } from 'express';

// eslint-disable-next-line boundaries/no-unknown -- shared authentication middleware owns the canonical role predicate.
import { requireRole } from '@/middleware/auth.js';
// eslint-disable-next-line boundaries/no-unknown -- the shared keyed limiter every owner route uses.
import { createRateLimiter } from '@/middleware/rate-limit.js';

import { HARNESS_AVAILABILITY_UNAVAILABLE_CODE } from '../../../shared/harness-availability.contract.js';

import { HarnessAvailabilityRefusalError, readAvailability, writeAvailability } from './harness-availability.service.js';

type AuthedRequest = Request & { user?: { id?: unknown } };

/** Keyed by the authenticated user, like the other owner limiters' 60 s windows. */
const byUser = (req: Request) => String((req as AuthedRequest).user?.id ?? 'anonymous');

function sendUnavailable(res: Response): void {
  res.status(503).json({ error: 'Harness availability cannot be read right now.', code: HARNESS_AVAILABILITY_UNAVAILABLE_CODE });
}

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
    res.json(readAvailability());
  } catch (error) {
    if (!(error instanceof HarnessAvailabilityRefusalError)) throw error;
    sendUnavailable(res);
  }
}

function putHandler(onChanged: (revision: number) => void) {
  return (req: Request, res: Response): void => {
    const result = writeAvailability(req.body, actorOf(req));
    if (result.ok) {
      res.json(result.response);
      onChanged(result.response.revision);
      return;
    }
    if (result.status === 409) {
      res.status(409).json({ code: result.code, ...result.current });
      return;
    }
    res.status(400).json({ error: 'Invalid harness availability.', code: result.code, reason: result.reason });
  };
}

/**
 * Builds the router. `onChanged` runs after a successful save with the new
 * revision only (the broadcast frame carries no list).
 */
export function createHarnessAvailabilityRouter(options: { onChanged?: (revision: number) => void } = {}) {
  const readLimiter = createRateLimiter({ windowMs: 60_000, max: 120, key: byUser, message: 'Too many requests, please slow down' });
  const writeLimiter = createRateLimiter({ windowMs: 60_000, max: 20, key: byUser, message: 'Too many changes, please slow down' });
  const router = express.Router();
  router.get('/', readLimiter, handleGet);
  router.put('/', writeLimiter, requireRole('owner'), putHandler(options.onChanged ?? (() => {})));
  return router;
}
