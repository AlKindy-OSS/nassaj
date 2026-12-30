/**
 * credentials.routes — a member's named credentials, each shared on its own (ADR-273 §5).
 * Mounted behind authenticateToken (server/index.js) at `/api/credentials` and
 * `/api/credential-defaults`.
 *
 *   GET    /api/credentials                          → own[], shared[], members[], defaults, creatable[]
 *   POST   /api/credentials {unit, kind, displayName?} → 201, an unshared, unlinked extra key
 *   PATCH  /api/credentials/:id {displayName|null}   → rename
 *   PUT    /api/credentials/:id/secret {apiKey}      → set the key
 *   DELETE /api/credentials/:id[?confirm=true]       → delete an extra, its key and its grants
 *   PUT    /api/credentials/:id/grantees {userIds}   → whom it is shared with
 *   DELETE /api/credentials/:id/grantees/:userId     → end one grant
 *   PUT    /api/credentials/:id/response {declined}  → the grantee's answer
 *   GET    /api/credentials/:id/usage-log            → who used it, when
 *   PUT    /api/credential-defaults/:unit {credentialId} → what new sessions run on
 *
 * A thin transport: ownership, validation and audit live in named-credentials.service.ts.
 */
import express, { type Request, type Response } from 'express';

import { credentialWriteBudget } from '@/middleware/keyed-limiter.js';
import { createRateLimiter } from '@/middleware/rate-limit.js';
import { namedCredentialsService } from '@/modules/providers/index.js';
import { AppError, asyncHandler, createApiSuccessResponse } from '@/shared/utils.js';

const router = express.Router();
export const credentialDefaultsRouter = express.Router();

const PAGE_MAX = 100;

const callerOf = (req: Request) => {
  const userId = Number((req as Request & { user?: { id?: string | number } }).user?.id);
  if (!Number.isInteger(userId) || userId <= 0) {
    throw new AppError('Authentication required.', { code: 'UNAUTHENTICATED', statusCode: 401 });
  }
  return { userId, ipAddress: req.ip ?? null };
};

/** Per member, not per address: a shared office address must not lock its other members out. */
const writeLimiter = createRateLimiter({
  budget: credentialWriteBudget,
  key: (req: Request) => String(callerOf(req).userId),
  message: 'Too many credential changes; try again in a minute.',
  code: 'CREDENTIAL_RATE_LIMITED',
});

const bodyOf = (req: Request): Record<string, unknown> =>
  (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body as Record<string, unknown> : {});

const pageParam = (value: unknown, fallback: number, min: number, max: number): number => {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new AppError('Invalid pagination parameter.', { code: 'CREDENTIAL_PAGE_INVALID', statusCode: 400 });
  }
  return parsed;
};

router.get('/', asyncHandler(async (req: Request, res: Response) => {
  res.json(createApiSuccessResponse(namedCredentialsService.overview(callerOf(req))));
}));

router.post('/', writeLimiter, asyncHandler(async (req: Request, res: Response) => {
  res.status(201).json(createApiSuccessResponse({ credential: namedCredentialsService.create(callerOf(req), bodyOf(req)) }));
}));

router.patch('/:id', writeLimiter, asyncHandler(async (req: Request, res: Response) => {
  const credential = namedCredentialsService.rename(callerOf(req), req.params.id, bodyOf(req).displayName);
  res.json(createApiSuccessResponse({ credential }));
}));

router.put('/:id/secret', writeLimiter, asyncHandler(async (req: Request, res: Response) => {
  const credential = await namedCredentialsService.setSecret(callerOf(req), req.params.id, bodyOf(req).apiKey);
  res.json(createApiSuccessResponse({ credential }));
}));

router.delete('/:id', writeLimiter, asyncHandler(async (req: Request, res: Response) => {
  const confirmed = req.query.confirm === 'true';
  res.json(createApiSuccessResponse(await namedCredentialsService.remove(callerOf(req), req.params.id, confirmed)));
}));

router.put('/:id/grantees', writeLimiter, asyncHandler(async (req: Request, res: Response) => {
  res.json(createApiSuccessResponse(namedCredentialsService.setGrantees(callerOf(req), req.params.id, bodyOf(req).userIds)));
}));

router.delete('/:id/grantees/:userId', writeLimiter, asyncHandler(async (req: Request, res: Response) => {
  res.json(createApiSuccessResponse(namedCredentialsService.revoke(callerOf(req), req.params.id, req.params.userId)));
}));

router.put('/:id/response', writeLimiter, asyncHandler(async (req: Request, res: Response) => {
  res.json(createApiSuccessResponse(namedCredentialsService.respond(callerOf(req), req.params.id, bodyOf(req).declined)));
}));

router.get('/:id/usage-log', asyncHandler(async (req: Request, res: Response) => {
  const page = {
    limit: pageParam(req.query.limit, 50, 1, PAGE_MAX),
    offset: pageParam(req.query.offset, 0, 0, Number.MAX_SAFE_INTEGER),
  };
  res.json(createApiSuccessResponse(namedCredentialsService.usageLog(callerOf(req), req.params.id, page)));
}));

credentialDefaultsRouter.put('/:unit', writeLimiter, asyncHandler(async (req: Request, res: Response) => {
  const overview = namedCredentialsService.setDefault(callerOf(req), req.params.unit, bodyOf(req).credentialId);
  res.json(createApiSuccessResponse(overview));
}));

export default router;
