/**
 * Peer-relay owner settings (T-2214). Mounted under /api/peer-relay behind
 * authenticateToken; both routes are owner-only. Wire shape is
 * `shared/peer-relay-settings.contract.ts`.
 *
 *   GET /settings  (owner)
 *   PUT /settings  (owner) {turnBudgetUsd}
 */

import express, { type Request, type Response } from 'express';

// eslint-disable-next-line boundaries/no-unknown -- shared authentication middleware owns the canonical role predicate.
import { requireRole } from '@/middleware/auth.js';
import { AppError, asyncHandler } from '@/shared/utils.js';

import type { PeerRelaySettings } from '../../../shared/peer-relay-settings.contract.js';

import { PEER_TURN_BUDGET_MAX_USD, PEER_TURN_BUDGET_MIN_USD, PEER_TURN_DEFAULT_BUDGET_USD } from './peer-policy.js';
import { getPeerTurnBudgetUsd, setPeerTurnBudgetUsd } from './peer-turn-budget.js';

const router = express.Router();

function settingsOf(turnBudgetUsd: number): PeerRelaySettings {
  return {
    turnBudgetUsd,
    defaultUsd: PEER_TURN_DEFAULT_BUDGET_USD,
    minUsd: PEER_TURN_BUDGET_MIN_USD,
    maxUsd: PEER_TURN_BUDGET_MAX_USD,
  };
}

function invalid(message: string): AppError {
  return new AppError(message, { code: 'INVALID_PEER_RELAY_SETTINGS', statusCode: 400 });
}

/** The body's `turnBudgetUsd`, refusing any other shape. */
function readTurnBudget(body: unknown): unknown {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw invalid('Settings must be an object');
  const keys = Object.keys(body);
  if (keys.length !== 1 || keys[0] !== 'turnBudgetUsd') throw invalid('Only turnBudgetUsd may be set');
  return (body as { turnBudgetUsd: unknown }).turnBudgetUsd;
}

router.get(
  '/settings',
  requireRole('owner'),
  asyncHandler(async (_req: Request, res: Response) => {
    res.json(settingsOf(getPeerTurnBudgetUsd()));
  }),
);

router.put(
  '/settings',
  requireRole('owner'),
  asyncHandler(async (req: Request, res: Response) => {
    const result = setPeerTurnBudgetUsd(readTurnBudget(req.body));
    if (!result.ok) throw invalid(result.error);
    res.json(settingsOf(result.turnBudgetUsd));
  }),
);

export default router;
