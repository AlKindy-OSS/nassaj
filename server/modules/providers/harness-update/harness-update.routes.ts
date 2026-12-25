/**
 * harness-update routes (T-1749 / ADR-159 item 7). Mounted under /api/providers
 * behind authenticateToken. The mutating/maintenance surfaces are additionally behind
 * requireRole('owner', 'admin'). Wire shape is `shared/harness-update.contract.ts`.
 *
 *   GET  /:id/version-status      (any authenticated user)
 *   GET  /version-status          (any authenticated user)
 *   GET  /install-offers          (any authenticated user) what this computer can install (ADR-276 D10)
 *   POST /update-batches          (owner/admin, rate-limited) {requestId, retryOf?}
 *   GET  /update-batches/current  (owner/admin)
 *   POST /:id/update              (owner/admin, rate-limited) {acks?}
 *   POST /:id/install             (owner/admin, rate-limited) {acks?} — missing-CLI install (T-2062, ADR-215)
 *   POST /:id/restore-compatible  (owner/admin, rate-limited) {acks?}   — opencode only
 *   POST /:id/cross               (owner/admin, rate-limited) {acks?}   — opencode only (ADR-268)
 *   POST /:id/rollback            (owner/admin, rate-limited) {jobId, scope, acks?}
 *   POST /:id/recovery            (owner/admin, rate-limited) {action: retry|acknowledge}
 *   POST /:id/integration-hold/clear (owner/admin, rate-limited) {version?} — dsh only (T-2091)
 *   GET  /:id/snapshots           (owner/admin, rate-limited)
 *   GET  /update-jobs/:jobId      (owner/admin)
 *
 * Where the platform cannot replace an installed harness, every POST but the install answers
 * 409 `platform_feature_unsupported`.
 */

import os from 'node:os';

import express, { type Request, type RequestHandler, type Response } from 'express';

// eslint-disable-next-line boundaries/no-unknown -- shared HTTP rate limiting protects this public module route.
import { createRateLimiter } from '@/middleware/rate-limit.js';
// eslint-disable-next-line boundaries/no-unknown -- shared authentication middleware owns the canonical role predicate.
import { requireRole } from '@/middleware/auth.js';
import { auditLogDb } from '@/modules/database/index.js';
import { AppError, asyncHandler } from '@/shared/utils.js';

import type { HarnessVersionStatus } from '../../../../shared/harness-update.contract.js';
import { PlatformCapabilityError, requirePlatformCapability } from '../../../platform/capabilities.js';

import { harnessBatches } from './update-batch-runtime.js';
import { getHarnessDescriptor, resolveHarnessId } from './descriptors.js';
import {
  getAllHarnessVersionStatuses,
  getHarnessVersionStatus,
} from './version-status.service.js';
import { getHarnessUpdateJob, startHarnessUpdate } from './update.service.js';
import { installOffers } from './install-offer.js';
import { startHarnessInstall } from './install.service.js';
import { clearDshUpdateHold } from './npm-lock/dsh-pipeline-update.js';
import { startOpenCodeCrossing } from './opencode-crossing/crossing.service.js';
import {
  listHarnessSnapshots,
  startManualRollback,
  startRecovery,
  startRestoreCompatible,
} from './rollback.service.js';
import { SNAPSHOT_ERROR_CODES } from './snapshot/errors.js';
import { storeHoldersOf } from './snapshot/open-handles.js';

const router = express.Router();

/**
 * The aggregate status route fans out to EVERY harness (a version read each,
 * TTL-cached but still a spawn per harness on a cold cache), so it is the one
 * expensive read here. Same in-memory per-IP limiter the other routes use.
 */
const aggregateStatusLimiter = createRateLimiter({
  windowMs: 60_000,
  max: 30,
  message: 'Too many version-status requests, please slow down',
  code: 'HARNESS_STATUS_RATE_LIMITED',
});

/** Maintenance mutations (POST) are rate limited. */
const maintenanceActionLimiter = createRateLimiter({
  windowMs: 60_000,
  max: 10,
  message: 'Too many harness actions, please slow down',
  code: 'HARNESS_ACTION_RATE_LIMITED',
});

/** The snapshot listing has its own budget so polling it never starves the POSTs. */
const snapshotListLimiter = createRateLimiter({
  windowMs: 60_000,
  max: 30,
  message: 'Too many snapshot list requests, please slow down',
  code: 'HARNESS_SNAPSHOTS_RATE_LIMITED',
});

/**
 * Codes answered with a harness-specific body `{ code, message, … }` (spec
 * §9: every 409 carries `code`; the global error handler nests it, where the
 * client does not look). Every snapshot refusal is one, so a new code cannot be
 * forgotten here. Messages are generic server strings; only `required`
 * (server-built acks), `activeJobId` and, for STORE_IN_USE, `storeHolders`
 * (pid + comm, capped) are added.
 */
const HARNESS_ACTION_CODES: ReadonlySet<string> = new Set([
  ...SNAPSHOT_ERROR_CODES,
  'INVALID_BATCH_REQUEST', 'BATCH_RETRY_UNAVAILABLE',
  'HARNESS_UPDATE_IN_PROGRESS', 'HARNESS_RECOVERY_FAILED', 'HARNESS_MANUAL_ONLY',
  'HARNESS_NOT_UPDATABLE', 'UNKNOWN_HARNESS',
  // T-2062 install refusals.
  'HARNESS_NOT_INSTALLABLE', 'HARNESS_INSTALL_UNAVAILABLE', 'PLATFORM_MODE_UNSUPPORTED', 'HARNESS_ALREADY_INSTALLED',
  'HARNESS_INSTALL_INVALID', 'HARNESS_OVERRIDE_SET', 'HARNESS_INSTALL_SLOT_BUSY', 'HARNESS_INSTALL_STUCK',
]);

/** Writes the harness action body for a known refusal; false when `err` is not one. */
function sendActionError(res: Response, err: unknown): boolean {
  if (err instanceof PlatformCapabilityError) {
    res.status(409).json({ code: err.code, capability: err.capability, message: 'Not available on this system.' });
    return true;
  }
  if (!(err instanceof AppError) || !HARNESS_ACTION_CODES.has(err.code)) return false;
  const details = (err.details ?? {}) as { required?: unknown; activeJobId?: unknown };
  const body: Record<string, unknown> = { code: err.code, message: `Harness action refused (${err.code}).` };
  if (err.code === 'CONFIRMATION_REQUIRED') body.required = Array.isArray(details.required) ? details.required : [];
  if (err.code === 'HARNESS_UPDATE_IN_PROGRESS' || err.code === 'HARNESS_INSTALL_SLOT_BUSY') {
    body.activeJobId = typeof details.activeJobId === 'string' ? details.activeJobId : '';
  }
  const storeHolders = storeHoldersOf(err.details);
  if (storeHolders.length > 0) body.storeHolders = storeHolders;
  res.status(err.statusCode).json(body);
  return true;
}

/** asyncHandler that maps harness refusals to their wire bodies. */
function actionHandler(fn: (req: Request, res: Response) => Promise<void>) {
  return asyncHandler(async (req: Request, res: Response) => {
    try {
      await fn(req, res);
    } catch (err) {
      if (!sendActionError(res, err)) throw err;
    }
  });
}

/** Everything that replaces an installed harness; refused by name where the platform cannot do it. */
const requireHarnessUpdates: RequestHandler = (_req, res, next) => {
  try {
    requirePlatformCapability('harness-update');
  } catch (err) {
    if (!sendActionError(res, err)) throw err;
    return;
  }
  next();
};

/** Canonical harness id of the route param, else 404 UNKNOWN_HARNESS. */
function requireHarnessId(req: Request): string {
  const id = resolveHarnessId(req.params.id);
  if (!id) throw new AppError('Unknown harness.', { code: 'UNKNOWN_HARNESS', statusCode: 404 });
  return id;
}

/** The request body as a plain object (never trusted beyond its fields). */
function bodyOf(req: Request): Record<string, unknown> {
  const b = req.body as unknown;
  return b && typeof b === 'object' && !Array.isArray(b) ? (b as Record<string, unknown>) : {};
}

const readUserId = (req: Request): number | null => {
  const raw = (req as Request & { user?: { id?: unknown } }).user?.id;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
};

// GET all — array of statuses for every harness (frontend iterates this).
router.get(
  '/version-status',
  aggregateStatusLimiter,
  asyncHandler(async (_req: Request, res: Response) => {
    const statuses: HarnessVersionStatus[] = await getAllHarnessVersionStatuses({
      getJob: getHarnessUpdateJob,
    });
    res.json(statuses);
  }),
);

// GET what this computer can install and update; a pure answer without a process or a file.
router.get('/install-offers', (_req: Request, res: Response) => {
  res.set('Cache-Control', 'no-store').json(installOffers());
});

// GET one harness status.
router.get(
  '/:id/version-status',
  asyncHandler(async (req: Request, res: Response) => {
    const id = resolveHarnessId(req.params.id);
    if (!id) {
      throw new AppError('Unknown harness.', { code: 'UNKNOWN_HARNESS', statusCode: 404 });
    }
    const status = await getHarnessVersionStatus(id, { getJob: getHarnessUpdateJob });
    res.json(status);
  }),
);

function batchOwner(req: Request): number {
  const id = readUserId(req);
  if (!id || !Number.isSafeInteger(id) || id < 1) {
    throw new AppError('Forbidden', { code: 'FORBIDDEN', statusCode: 403 });
  }
  return id;
}

router.get(
  '/update-batches/current', requireRole('owner', 'admin'),
  actionHandler(async (req, res) => {
    res.set('Cache-Control', 'no-store').json(harnessBatches.current(batchOwner(req)));
  }),
);

router.post(
  '/update-batches', requireRole('owner', 'admin'), maintenanceActionLimiter, requireHarnessUpdates,
  actionHandler(async (req, res) => {
    const batch = harnessBatches.start(batchOwner(req), req.body);
    res.set('Cache-Control', 'no-store').status(202).json(batch);
  }),
);

// POST update (owner/admin). 202 | 409 {code,…} | 423 | 507.
router.post(
  '/:id/update',
  requireRole('owner', 'admin'),
  maintenanceActionLimiter,
  requireHarnessUpdates,
  actionHandler(async (req: Request, res: Response) => {
    const id = requireHarnessId(req);
    const job = await harnessBatches.individual(() =>
      startHarnessUpdate(id, { userId: readUserId(req), trigger: 'manual', acks: bodyOf(req).acks }));
    res.status(202).json({ jobId: job.jobId, provider: job.provider, status: job.status });
  }),
);

// POST install of a missing CLI (owner/admin; HARNESS_INSTALL_INFO ids). 202 | 403 | 404 | 409 {code,…}.
router.post(
  '/:id/install',
  requireRole('owner', 'admin'),
  maintenanceActionLimiter,
  actionHandler(async (req: Request, res: Response) => {
    const id = requireHarnessId(req);
    const job = await harnessBatches.individual(() =>
      startHarnessInstall(id, { userId: readUserId(req), acks: bodyOf(req).acks }));
    res.status(202).json({ jobId: job.jobId, provider: job.provider, status: job.status });
  }),
);

// POST restore-compatible (owner/admin; opencode only, else 404).
router.post(
  '/:id/restore-compatible',
  requireRole('owner', 'admin'),
  maintenanceActionLimiter,
  requireHarnessUpdates,
  actionHandler(async (req: Request, res: Response) => {
    const id = requireHarnessId(req);
    const job = await harnessBatches.individual(() =>
      startRestoreCompatible(id, { userId: readUserId(req), acks: bodyOf(req).acks }));
    res.status(202).json({ jobId: job.jobId, provider: job.provider, status: job.status });
  }),
);

// POST the OpenCode 2 crossing (owner/admin; harnesses whose descriptor offers it, else 404;
// ADR-268 §6). Individual
// flow only: `harnessBatches.individual` refuses it while "update all" runs, and the batch never
// starts it. 202 | 409 CROSSING_UNAVAILABLE {reason} | 409 CONFIRMATION_REQUIRED | 423 | 507.
router.post(
  '/:id/cross',
  requireRole('owner', 'admin'),
  maintenanceActionLimiter,
  requireHarnessUpdates,
  actionHandler(async (req: Request, res: Response) => {
    const id = requireHarnessId(req);
    if (getHarnessDescriptor(id)?.majorCrossing !== 'opencode-2') {
      throw new AppError('No crossing for this harness.', { code: 'UNKNOWN_HARNESS', statusCode: 404 });
    }
    const job = await harnessBatches.individual(() => startOpenCodeCrossing({ userId: readUserId(req), acks: bodyOf(req).acks }));
    res.status(202).json({ jobId: job.jobId, provider: job.provider, status: job.status });
  }),
);

// POST rollback of one succeeded run (owner/admin).
router.post(
  '/:id/rollback',
  requireRole('owner', 'admin'),
  maintenanceActionLimiter,
  requireHarnessUpdates,
  actionHandler(async (req: Request, res: Response) => {
    const id = requireHarnessId(req);
    const body = bodyOf(req);
    const job = await harnessBatches.individual(() => startManualRollback({
      harness: id, jobId: body.jobId, scope: body.scope, acks: body.acks, userId: readUserId(req),
    }));
    res.status(202).json({ jobId: job.jobId, provider: job.provider, status: job.status });
  }),
);

// POST recovery out of rollback_failed (owner/admin; that harness only).
router.post(
  '/:id/recovery',
  requireRole('owner', 'admin'),
  maintenanceActionLimiter,
  requireHarnessUpdates,
  actionHandler(async (req: Request, res: Response) => {
    const id = requireHarnessId(req);
    const result = await harnessBatches.individual(() =>
      startRecovery(id, { action: bodyOf(req).action, userId: readUserId(req) }));
    if ('jobId' in result) {
      res.status(202).json({ jobId: result.jobId, provider: result.provider, status: result.status });
      return;
    }
    res.json(result);
  }),
);

// POST clear of a held dsh update candidate (owner/admin; dsh only, else 404): an explicit retry.
router.post(
  '/:id/integration-hold/clear',
  requireRole('owner', 'admin'),
  maintenanceActionLimiter,
  requireHarnessUpdates,
  actionHandler(async (req: Request, res: Response) => {
    const id = requireHarnessId(req);
    if (id !== 'dsh') throw new AppError('No integration hold for this harness.', { code: 'UNKNOWN_HARNESS', statusCode: 404 });
    const version = bodyOf(req).version;
    const userId = batchOwner(req);
    const { cleared } = await harnessBatches.individual(() => ({
      cleared: clearDshUpdateHold(os.homedir(), typeof version === 'string' ? version : undefined),
    }));
    auditLogDb.record('harness_hold_clear', { userId, metadata: { provider: id, cleared: Boolean(cleared) } });
    res.json({ cleared });
  }),
);

// GET snapshots of one harness (owner/admin; no paths, no member ids).
router.get(
  '/:id/snapshots',
  requireRole('owner', 'admin'),
  snapshotListLimiter,
  actionHandler(async (req: Request, res: Response) => {
    res.json(listHarnessSnapshots(requireHarnessId(req)));
  }),
);

// GET job poll (owner/admin).
router.get(
  '/update-jobs/:jobId',
  requireRole('owner', 'admin'),
  asyncHandler(async (req: Request, res: Response) => {
    const jobId = typeof req.params.jobId === 'string' ? req.params.jobId : '';
    const job = getHarnessUpdateJob(jobId);
    if (!job) {
      throw new AppError('Unknown update job.', { code: 'UNKNOWN_UPDATE_JOB', statusCode: 404 });
    }
    res.json(job);
  }),
);

export default router;
