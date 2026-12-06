/**
 * project-visibility.routes (ADR-233, T-2123). Mounted at `/api/project-visibility`
 * behind authenticateToken (server/index.js).
 *
 *   GET  → owner/admin: { mode, source, locked, platform, canChange, impact?, planHash? }
 *          member: { mode }
 *   PUT  { mode, seedLaunchers?, revokeShareLinks?, planHash? } → GET shape (defaults false)
 *        owner only (403); env-locked 409 PROJECT_VISIBILITY_LOCKED; platform 409
 *        PROJECT_VISIBILITY_PLATFORM; stale plan 409 PROJECT_VISIBILITY_PLAN_STALE.
 *
 * Role checks are IN-HANDLER (service), same idiom as harness-files.routes.ts.
 */

import express, { type NextFunction, type Request, type Response } from 'express';

import {
  auditRefusedProjectVisibilityChange,
  changeProjectVisibilityMode,
  describeProjectVisibility,
  type ProjectVisibilityActor,
  type ProjectVisibilityChange,
  type ProjectVisibilityDependencies,
} from '@/modules/projects/services/project-visibility.service.js';
import { AppError, asyncHandler } from '@/shared/utils.js';

// eslint-disable-next-line boundaries/no-unknown -- shared HTTP protection used by the owner switch.
import { createRateLimiter } from '../../middleware/rate-limit.js';

type Middleware = (req: Request, res: Response, next: NextFunction) => void;

export type ProjectVisibilityRouterOptions = ProjectVisibilityDependencies & {
  /** Platform mode (IS_PLATFORM), read per request. */
  isPlatform: () => boolean;
  /** PUT limiter; default 10 per minute per caller. */
  putRateLimiter?: Middleware;
};

const PLAN_HASH = /^[a-f0-9]{64}$/;

const readActor = (req: Request, platform: boolean): ProjectVisibilityActor => {
  const user = (req as Request & { user?: { id?: string | number; role?: string } }).user;
  const id = Number(user?.id);
  return {
    userId: Number.isInteger(id) ? id : null,
    role: user?.role ?? null,
    platform,
    ipAddress: req.ip ?? null,
    userAgent: req.get('user-agent') ?? null,
  };
};

const invalid = () => new AppError(
  "Body must be {mode:'all'|'members', seedLaunchers?: boolean, revokeShareLinks?: boolean, planHash?: string}.",
  { code: 'PROJECT_VISIBILITY_INVALID', statusCode: 400 },
);

/** Strict body parse: unknown types are a 400, never coerced. */
function parseChange(body: unknown): ProjectVisibilityChange {
  const raw = (body ?? {}) as {
    mode?: unknown; seedLaunchers?: unknown; revokeShareLinks?: unknown; planHash?: unknown;
  };
  if (raw.mode !== 'all' && raw.mode !== 'members') throw invalid();
  if (raw.seedLaunchers !== undefined && typeof raw.seedLaunchers !== 'boolean') throw invalid();
  if (raw.revokeShareLinks !== undefined && typeof raw.revokeShareLinks !== 'boolean') throw invalid();
  if (raw.planHash !== undefined && raw.planHash !== null
      && (typeof raw.planHash !== 'string' || !PLAN_HASH.test(raw.planHash))) throw invalid();
  return {
    mode: raw.mode,
    seedLaunchers: raw.seedLaunchers === true,
    revokeShareLinks: raw.revokeShareLinks === true,
    planHash: typeof raw.planHash === 'string' ? raw.planHash : null,
  };
}

/** Builds the router; options are injected so tests control platform and limits. */
export function createProjectVisibilityRouter(options: ProjectVisibilityRouterOptions): express.Router {
  const router = express.Router();
  const putLimiter = options.putRateLimiter ?? createRateLimiter({
    windowMs: 60_000,
    max: 10,
    code: 'RATE_LIMITED',
    key: (req: Request) => {
      const user = (req as Request & { user?: { id?: string | number } }).user;
      return `project-visibility:${user?.id ?? req.ip ?? 'unknown'}`;
    },
  });

  router.get('/', asyncHandler(async (req: Request, res: Response) => {
    res.json(describeProjectVisibility(readActor(req, options.isPlatform())));
  }));

  router.put('/', putLimiter, asyncHandler(async (req: Request, res: Response) => {
    const actor = readActor(req, options.isPlatform());
    try {
      if (actor.role !== 'owner') {
        throw new AppError('Only the platform owner may change project visibility.', {
          code: 'PROJECT_VISIBILITY_FORBIDDEN', statusCode: 403,
        });
      }
      res.json(changeProjectVisibilityMode(parseChange(req.body), actor, options));
    } catch (error) {
      auditRefusedProjectVisibilityChange(error, actor, (req.body as { mode?: unknown } | undefined)?.mode);
      throw error;
    }
  }));

  return router;
}
