/**
 * Peer-relay owner settings (T-2214). Mounted under /api/peer-relay behind
 * authenticateToken; both routes are owner-only. Wire shape is
 * `shared/peer-relay-settings.contract.ts`.
 *
 *   GET /settings  (owner)
 *   PUT /settings  (owner) {turnBudgetUsd, turnMaxMinutes?}
 */

import express, { type Request, type Response } from 'express';

// eslint-disable-next-line boundaries/no-unknown -- shared authentication middleware owns the canonical role predicate.
import { requireRole } from '@/middleware/auth.js';
import { AppError, asyncHandler } from '@/shared/utils.js';

import type { PeerRelaySettings } from '../../../shared/peer-relay-settings.contract.js';

import { PEER_TURN_BUDGET_MAX_USD, PEER_TURN_BUDGET_MIN_USD, PEER_TURN_DEFAULT_BUDGET_USD } from './peer-policy.js';
import { peerTurnLimits, updatePeerTurnLimits } from './peer-turn-budget.js';

const router = express.Router();

function settingsOf(): PeerRelaySettings {
  return {
    ...peerTurnLimits(),
    defaultUsd: PEER_TURN_DEFAULT_BUDGET_USD,
    minUsd: PEER_TURN_BUDGET_MIN_USD,
    maxUsd: PEER_TURN_BUDGET_MAX_USD,
  };
}

function invalid(message: string): AppError {
  return new AppError(message, { code: 'INVALID_PEER_RELAY_SETTINGS', statusCode: 400 });
}

/** Reject unsupported keys and changes to server-derived fields. */
function readTurnBudget(body: unknown): { turnBudgetUsd: unknown; turnMaxMinutes?: unknown } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw invalid('Settings must be an object');
  if (!Object.hasOwn(body, 'turnBudgetUsd') || Object.keys(body).some((key) => key !== 'turnBudgetUsd' && key !== 'turnMaxMinutes')) {
    throw invalid('Expected turnBudgetUsd and optional turnMaxMinutes');
  }
  return body as { turnBudgetUsd: unknown; turnMaxMinutes?: unknown };
}

router.get(
  '/settings',
  requireRole('owner'),
  asyncHandler(async (_req: Request, res: Response) => {
    res.json(settingsOf());
  }),
);

router.put(
  '/settings',
  requireRole('owner'),
  asyncHandler(async (req: Request, res: Response) => {
    const { turnBudgetUsd, turnMaxMinutes } = readTurnBudget(req.body);
    const actor = Number((req as Request & { user?: { id?: unknown } }).user?.id);
    if (!Number.isSafeInteger(actor) || actor <= 0) {
      throw new AppError('Authentication required.', { code: 'UNAUTHENTICATED', statusCode: 401 });
    }
    const result = updatePeerTurnLimits(actor, turnBudgetUsd, turnMaxMinutes);
    if (!result.ok) throw invalid(result.error);
    res.json(settingsOf());
  }),
);

export default router;
