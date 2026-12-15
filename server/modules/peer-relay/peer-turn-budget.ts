/**
 * The owner's per-turn USD cap of a peer-woken turn (T-2214). Persisted as one
 * JSON value in app_config and read at turn time, so a change applies to the
 * next peer turn without a restart.
 */

import { appConfigDb } from '@/modules/database/index.js';

import { clampPeerTurnBudgetUsd, PEER_TURN_DEFAULT_BUDGET_USD } from './peer-policy.js';

const CONFIG_KEY = 'peer_relay_turn_budget';

/** The stored cap, clamped; the default when nothing valid is stored. */
export function getPeerTurnBudgetUsd(): number {
  const raw = appConfigDb.get(CONFIG_KEY);
  if (!raw) return PEER_TURN_DEFAULT_BUDGET_USD;
  try {
    const parsed = JSON.parse(raw) as { turnBudgetUsd?: unknown } | null;
    const value = parsed?.turnBudgetUsd;
    return typeof value === 'number' ? clampPeerTurnBudgetUsd(value) : PEER_TURN_DEFAULT_BUDGET_USD;
  } catch {
    return PEER_TURN_DEFAULT_BUDGET_USD;
  }
}

/** Persists a finite cap (clamped); refuses anything else without writing. */
export function setPeerTurnBudgetUsd(value: unknown): { ok: true; turnBudgetUsd: number } | { ok: false; error: string } {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return { ok: false, error: 'turnBudgetUsd must be a finite number' };
  }
  const turnBudgetUsd = clampPeerTurnBudgetUsd(value);
  appConfigDb.set(CONFIG_KEY, JSON.stringify({ turnBudgetUsd }));
  return { ok: true, turnBudgetUsd };
}
