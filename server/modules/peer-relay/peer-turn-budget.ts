/**
 * The owner's per-turn USD and time caps (T-2214, T-2289). Persisted as one
 * JSON value in app_config and read at turn time, so a change applies to the
 * next peer turn without a restart.
 */

import { appConfigDb, getConnection, recordStrictAuditOnConnection } from '@/modules/database/index.js';

import {
  isPeerTurnMaxMinutes, PEER_TURN_DEFAULT_MINUTES, PEER_TURN_MAX_MINUTES, type PeerRelaySettings,
} from '../../../shared/peer-relay-settings.contract.js';

import { clampPeerTurnBudgetUsd, PEER_TURN_DEFAULT_BUDGET_USD } from './peer-policy.js';

const CONFIG_KEY = 'peer_relay_turn_budget';

type Limits = Pick<PeerRelaySettings, 'turnBudgetUsd' | 'turnMaxMinutes'>;
const DEFAULTS: Limits = { turnBudgetUsd: PEER_TURN_DEFAULT_BUDGET_USD, turnMaxMinutes: PEER_TURN_DEFAULT_MINUTES };

/** Older records only have the USD limit. Only an explicit null duration means unlimited. */
function storedLimits(): Limits {
  const raw = appConfigDb.get(CONFIG_KEY);
  if (!raw) return DEFAULTS;
  try {
    const parsed = JSON.parse(raw) as { turnBudgetUsd?: unknown; turnMaxMinutes?: unknown } | null;
    const usd = parsed?.turnBudgetUsd;
    const minutes = parsed?.turnMaxMinutes;
    return {
      turnBudgetUsd: typeof usd === 'number' ? clampPeerTurnBudgetUsd(usd) : DEFAULTS.turnBudgetUsd,
      turnMaxMinutes: isPeerTurnMaxMinutes(minutes) ? minutes : DEFAULTS.turnMaxMinutes,
    };
  } catch {
    return DEFAULTS;
  }
}

/** The stored cap, clamped. */
export function getPeerTurnBudgetUsd(): number {
  return storedLimits().turnBudgetUsd;
}

/** Effective limits for the next turn. Oversized Node timers would otherwise fire after just 1 ms. */
export function peerTurnLimits(env: NodeJS.ProcessEnv = process.env): Omit<PeerRelaySettings, 'defaultUsd' | 'minUsd' | 'maxUsd'> {
  const limits = storedLimits();
  const raw = env.NASSAJ_PEER_RELAY_TURN_MAX_MS?.trim() ?? '';
  const override = Number(raw);
  const overriddenByEnv = /^\d+$/u.test(raw) && override > 0 && override <= 2_147_483_647;
  const storedMs = limits.turnMaxMinutes === null ? null : limits.turnMaxMinutes * 60_000;
  return { ...limits, effectiveTurnMaxMs: overriddenByEnv ? override : storedMs, overriddenByEnv };
}

/** Validate both limits before a single write. Older clients send only the USD limit. */
export function setPeerTurnBudgetUsd(value: unknown, minutes?: unknown): { ok: true; turnBudgetUsd: number } | { ok: false; error: string } {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return { ok: false, error: 'turnBudgetUsd must be a finite number' };
  }
  const turnMaxMinutes = minutes === undefined ? storedLimits().turnMaxMinutes : minutes;
  if (!isPeerTurnMaxMinutes(turnMaxMinutes)) {
    return { ok: false, error: `turnMaxMinutes must be null or an integer from 1 to ${PEER_TURN_MAX_MINUTES}` };
  }
  const turnBudgetUsd = clampPeerTurnBudgetUsd(value);
  appConfigDb.set(CONFIG_KEY, JSON.stringify({ turnBudgetUsd, turnMaxMinutes }));
  return { ok: true, turnBudgetUsd };
}

/** Save and audit a validated owner change in the same transaction. Only the two limits enter metadata. */
export function updatePeerTurnLimits(userId: number, value: unknown, minutes: unknown) {
  const db = getConnection();
  return db.transaction(() => {
    const from = storedLimits();
    const result = setPeerTurnBudgetUsd(value, minutes);
    if (!result.ok) return result;
    const to = storedLimits();
    if (from.turnBudgetUsd !== to.turnBudgetUsd || from.turnMaxMinutes !== to.turnMaxMinutes) {
      recordStrictAuditOnConnection(db, 'peer_relay_settings_updated', { userId, metadata: { from, to } });
    }
    return result;
  }).immediate();
}
