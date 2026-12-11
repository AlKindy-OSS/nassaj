/**
 * Steering settings routes (T-1903 / ADR-190, ADR-237 D1). Mounted at /api/session-steer
 * behind authenticateToken. Wire shape: shared/session-steer.contract.ts. The system
 * policy routes were removed (owner 2026-12-10): the member's consent alone governs.
 *
 *   GET  /consent   (self)                     → SteerConsentState
 *   PUT  /consent   (self, audited)            → SteerConsentState (body: SteerConsentUpdate)
 */

import express, { type Request, type Response } from 'express';

// eslint-disable-next-line boundaries/no-unknown -- shared HTTP rate limiting protects this public module route.
import { createRateLimiter } from '@/middleware/rate-limit.js';
import { AppError, asyncHandler } from '@/shared/utils.js';

import { getSteerConsentState, setSteerConsent } from './steer-policy.js';

const router = express.Router();

const writeLimiter = createRateLimiter({
  windowMs: 60_000,
  max: 20,
  message: 'Too many steering settings changes, please slow down',
  code: 'SESSION_STEER_SETTINGS_RATE_LIMITED',
});

function requesterId(req: Request): number {
  const id = Number((req as Request & { user?: { id?: unknown } }).user?.id);
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw new AppError('Authentication required.', { code: 'UNAUTHENTICATED', statusCode: 401 });
  }
  return id;
}

router.get('/consent', asyncHandler(async (req: Request, res: Response) => {
  res.json(getSteerConsentState(requesterId(req)));
}));

router.put('/consent', writeLimiter, asyncHandler(async (req: Request, res: Response) => {
  const result = setSteerConsent(requesterId(req), req.body);
  if (!result.ok) throw new AppError(result.error, { code: 'INVALID_STEER_CONSENT', statusCode: 400 });
  res.json(result.state);
}));

export default router;
