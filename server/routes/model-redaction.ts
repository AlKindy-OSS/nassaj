/**
 * model-redaction routes (T-1801 M2, ADR-236 decision 2). Mounted at
 * `/api/model-redaction` behind authenticateToken and requireRole('owner')
 * (server/index.js); the owner check is repeated in the service, because Express
 * path matching is case-insensitive and a mount guard alone could be slipped.
 *
 *   GET /api/model-redaction  → { enabled, switchMacOk, updatedAt, status, claudeHook, claudeStart, events, coverage,
 *                                 gaps, missingGuards }
 *   PUT /api/model-redaction  { enabled: boolean } → same view
 *
 * `claudeStart` (T-2273) is `{ armedAt }`: since when this server refuses to start Claude without a working check
 * (null: it still starts with a warning); null on Windows or when that cannot be read.
 * `events` (M5) are the hook's last 24 h counts; `coverage` and `gaps` are the
 * per-harness levels and declared holes of ADR-236 §5, for the settings screen. `missingGuards`
 * (T-2189) names the Codex guards this server's nassaj-core lacks (fleet lag), for the owner's fix line.
 */
import os from 'node:os';

import express, { type Request, type Response } from 'express';

import { createRateLimiter } from '@/middleware/rate-limit.js';
import { defaultRedactionDir } from '@/services/model-redaction/host-fingerprint-set.js';
import { codexCoreGuardsMissing } from '@/services/isolation/codex-core-guard-status.js';
import { summarizeHookEvents } from '@/services/model-redaction/hook-events-summary.js';
import { nativeRedactHookShipped } from '@/services/model-redaction/native-redact-status.js';
import {
  describeModelRedaction,
  setModelRedactionEnabled,
  type ModelRedactionActor,
} from '@/services/model-redaction/model-redaction.service.js';
import { AppError, asyncHandler } from '@/shared/utils.js';

import { coverageFor, DECLARED_GAPS, REDACTION_COVERAGE } from '../../shared/model-redaction-coverage.js';

const router = express.Router();

/** Keyed by the authenticated user (M2-4), like the other owner limiters' 60 s windows. */
const byUser = (req: Request) => String((req as Request & { user?: { id?: unknown } }).user?.id ?? 'anonymous');
const readLimiter = createRateLimiter({ windowMs: 60_000, max: 60, key: byUser, message: 'Too many requests, please slow down' });
const writeLimiter = createRateLimiter({ windowMs: 60_000, max: 20, key: byUser, message: 'Too many changes, please slow down' });

const readActor = (req: Request): ModelRedactionActor => {
  const user = (req as Request & { user?: { id?: number | string; role?: string; authenticationKind?: string } }).user;
  return {
    userId: user?.id ?? null,
    role: user?.role ?? null,
    authenticationKind: user?.authenticationKind ?? null,
    ipAddress: req.ip ?? null,
    userAgent: req.get('user-agent') ?? null,
  };
};

/**
 * Per-harness levels; Claude's follows its hook check (qa round 1 C1); Codex/agy as for the viewing
 * owner's own sessions (agy: their installed plugin, T-1801 M7 qa M1).
 */
const coverageTable = (claudeHookState: string | undefined, userId: unknown) => Object.keys(REDACTION_COVERAGE)
  .map((harness) => ({ harness, level: coverageFor(harness, { claudeHookState, nativeHookShipped: nativeRedactHookShipped(harness, { userId }) }) }));

/** The owner view plus the M5 extras (counts only; the service already checked the owner). */
const withExtras = <T extends { claudeHook?: { state?: string } }>(view: T, userId: unknown = null) => ({
  ...view,
  events: summarizeHookEvents(defaultRedactionDir(os.homedir())),
  coverage: coverageTable(view.claudeHook?.state, userId),
  gaps: DECLARED_GAPS,
  missingGuards: codexCoreGuardsMissing(),
});

/** `{enabled}` must be a JSON boolean. */
const parseEnabled = (body: unknown): boolean => {
  const value = (body as { enabled?: unknown } | null | undefined)?.enabled;
  if (typeof value !== 'boolean') {
    throw new AppError('enabled must be a boolean.', { code: 'MODEL_REDACTION_INVALID', statusCode: 400 });
  }
  return value;
};

router.get('/', readLimiter, asyncHandler(async (req: Request, res: Response) => {
  const actor = readActor(req);
  res.json(withExtras(describeModelRedaction(actor), actor.userId));
}));

router.put('/', writeLimiter, asyncHandler(async (req: Request, res: Response) => {
  const actor = readActor(req);
  const enabled = parseEnabled(req.body);
  res.json(withExtras(setModelRedactionEnabled(enabled, actor), actor.userId));
}));

export default router;
