/**
 * model-redaction-warning route (T-1801 M5, ADR-236): the session header warning.
 * Mounted at `/api/model-redaction-warning` behind authenticateToken only: every
 * member must see when the session they run is not fully protected. Read only:
 * it returns codes, never a count, a value or a path, and writes nothing
 * (the audit is written at run start, services/model-redaction/session-warning.ts).
 *
 *   GET ?sessionId=<id>[&provider=<id>]
 *     → { v: 2, node, nodeReasons, limits, canManage, warnings[, details] }
 *
 * T-2189 (ADR-236 U15): `node` is `ok | fault | degraded | unknown` and `nodeReasons` its codes;
 * `limits` are what this harness can never hide (best effort, unenforced, static guard gaps), never
 * a badge (they replace `coverage`, `guardGaps` and `missingGuards`). `warnings` is the legacy
 * field for clients before v2: fault codes, plus `harness_unenforced` for a missing Codex/agy hook
 * (qa C1), so an old client shows its pill only when hiding is really off. `details` (the Codex
 * guards a lagging nassaj-core lacks) goes to a verified owner only (`canManage`, the owner route's
 * rule); a member gets codes only.
 *
 * A known session uses the provider of its server record and must be readable by
 * the caller (else 404). An id the server does not know yet (a new conversation
 * before its first turn is recorded) falls back to `provider`, without any
 * session-specific check.
 */
import express, { type Request, type Response } from 'express';

import { createRateLimiter } from '@/middleware/rate-limit.js';
import {
  defaultRunWarningDeps, runAssessment, runGuardGaps, type RunWarningDeps,
} from '@/services/model-redaction/session-warning.js';
import { isVerifiedOwner } from '@/services/model-redaction/model-redaction.service.js';
import { AppError, asyncHandler } from '@/shared/utils.js';

import { legacyWarnings } from '../../shared/model-redaction-coverage.js';

const PROVIDER_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/;
const SESSION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

/** `null`: unknown id; `'forbidden'`: known but not readable by the user. */
export type SessionLookup = (sessionId: string, userId: number) => { provider: string } | 'forbidden' | null;

type AuthedRequest = Request & { user?: { id?: number | string; role?: string; authenticationKind?: string } };

const invalid = (what: string) =>
  new AppError(`${what} is invalid.`, { code: 'MODEL_REDACTION_WARNING_INVALID', statusCode: 400 });

function readQuery(req: Request): { provider: string | null; sessionId: string | null } {
  const { provider, sessionId } = req.query;
  if (provider !== undefined && (typeof provider !== 'string' || !PROVIDER_PATTERN.test(provider))) throw invalid('provider');
  if (sessionId !== undefined && (typeof sessionId !== 'string' || !SESSION_PATTERN.test(sessionId))) throw invalid('sessionId');
  if (provider === undefined && sessionId === undefined) throw invalid('query');
  return { provider: provider ?? null, sessionId: sessionId ?? null };
}

/** Resolves the run the warning is about; a session the user cannot read is a 404. */
function resolveRun(req: AuthedRequest, lookupSession: SessionLookup) {
  const { provider, sessionId } = readQuery(req);
  const found = sessionId === null ? null : lookupSession(sessionId, Number(req.user?.id));
  if (found === 'forbidden') {
    throw new AppError('Session not found.', { code: 'MODEL_REDACTION_WARNING_NOT_FOUND', statusCode: 404 });
  }
  if (found) return { provider: found.provider, sessionId };
  if (!provider) throw invalid('provider');
  return { provider, sessionId: null };
}

type RouterDeps = {
  lookupSession: SessionLookup;
  /** Test seams over the run readings (status, hook, native hook, core lag, events). */
  deps?: Partial<RunWarningDeps>;
};

/** The v2 body for one run; `canManage` adds the owner-only details. */
function warningBody(run: { provider: string; sessionId: string | null }, userId: unknown, canManage: boolean,
  deps: RunWarningDeps) {
  const { missingGuards } = runGuardGaps(run.provider, deps);
  const once = { ...deps, coreGuardsMissing: () => missingGuards };
  const assessment = runAssessment({ ...run, userId }, once);
  return {
    v: 2,
    node: assessment.node,
    nodeReasons: assessment.nodeReasons,
    limits: assessment.limits,
    canManage,
    warnings: legacyWarnings(assessment),
    ...(canManage ? { details: { missingGuards } } : {}),
  };
}

/** Builds the router; `lookupSession` reads the server's session record and access. */
export function createModelRedactionWarningRouter({ lookupSession, deps: overrides = {} }: RouterDeps) {
  const router = express.Router();
  const deps: RunWarningDeps = { ...defaultRunWarningDeps, ...overrides };
  const byUser = (req: Request) => String((req as AuthedRequest).user?.id ?? 'anonymous');
  const limiter = createRateLimiter({ windowMs: 60_000, max: 120, key: byUser, message: 'Too many requests, please slow down' });

  router.get('/', limiter, asyncHandler(async (req: Request, res: Response) => {
    const run = resolveRun(req as AuthedRequest, lookupSession);
    const user = (req as AuthedRequest).user;
    const canManage = isVerifiedOwner({
      userId: user?.id ?? null, role: user?.role ?? null, authenticationKind: user?.authenticationKind ?? null,
    });
    res.json(warningBody(run, user?.id ?? null, canManage, deps));
  }));
  return router;
}
