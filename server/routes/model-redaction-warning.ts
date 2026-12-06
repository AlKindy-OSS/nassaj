/**
 * model-redaction-warning route (T-1801 M5, ADR-236): the session header warning.
 * Mounted at `/api/model-redaction-warning` behind authenticateToken only: every
 * member must see when the session they run is not fully protected. Read only:
 * it returns warning codes, never a count, a value or a path, and writes nothing
 * (the audit is written at run start, services/model-redaction/session-warning.ts).
 *
 *   GET ?sessionId=<id>[&provider=<id>] → { warnings, coverage, guardGaps, missingGuards }
 *
 * `guardGaps` (T-2128 item 3, ADR-236 decision 3) names the tool input this harness runs with no
 * nassaj guard check; it does not depend on the redaction switch. `missingGuards` names the Codex
 * guards this server's nassaj-core lacks (fleet lag, `codex_core_guards_incomplete`).
 *
 * A known session uses the provider of its server record and must be readable by
 * the caller (else 404). An id the server does not know yet (a new conversation
 * before its first turn is recorded) falls back to `provider`, without any
 * session-specific check.
 */
import express, { type Request, type Response } from 'express';

import { createRateLimiter } from '@/middleware/rate-limit.js';
import { runGuardGaps, runWarnings } from '@/services/model-redaction/session-warning.js';
import { claudeHookStateForUser } from '@/services/model-redaction/claude-hook-drift.js';
import { nativeRedactHookShipped } from '@/services/model-redaction/native-redact-status.js';
import { AppError, asyncHandler } from '@/shared/utils.js';

import { coverageFor } from '../../shared/model-redaction-coverage.js';

const PROVIDER_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/;
const SESSION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

/** `null`: unknown id; `'forbidden'`: known but not readable by the user. */
export type SessionLookup = (sessionId: string, userId: number) => { provider: string } | 'forbidden' | null;

type AuthedRequest = Request & { user?: { id?: number | string } };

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
  /** Fleet lag: pinned Codex guards the server's nassaj-core lacks (default: read from the core). */
  coreGuardsMissing?: () => string[];
};

/** Builds the router; `lookupSession` reads the server's session record and access. */
export function createModelRedactionWarningRouter({ lookupSession, coreGuardsMissing }: RouterDeps) {
  const router = express.Router();
  const byUser = (req: Request) => String((req as AuthedRequest).user?.id ?? 'anonymous');
  const limiter = createRateLimiter({ windowMs: 60_000, max: 120, key: byUser, message: 'Too many requests, please slow down' });

  router.get('/', limiter, asyncHandler(async (req: Request, res: Response) => {
    const run = resolveRun(req as AuthedRequest, lookupSession);
    const userId = (req as AuthedRequest).user?.id ?? null;
    const claudeHookState = run.provider === 'claude' ? claudeHookStateForUser(userId) : null;
    const { gaps, missingGuards } = runGuardGaps(run.provider, coreGuardsMissing ? { coreGuardsMissing } : undefined);
    res.json({
      warnings: runWarnings({ ...run, userId }),
      coverage: coverageFor(run.provider, { claudeHookState, nativeHookShipped: nativeRedactHookShipped(run.provider, { userId }) }),
      guardGaps: gaps,
      missingGuards,
    });
  }));
  return router;
}
