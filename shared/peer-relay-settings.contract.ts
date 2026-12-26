/**
 * peer-relay-settings.contract — WIRE CONTRACT for the owner's peer-relay
 * settings (T-2214, ADR-219 ح-1).
 *
 * REST (behind authenticateToken + requireRole('owner')):
 *   GET  /api/peer-relay/settings                              → PeerRelaySettings
 *   PUT  /api/peer-relay/settings  ← PeerRelaySettingsUpdate   → PeerRelaySettings
 *
 * `turnBudgetUsd` is the USD cap of one peer-woken turn; it applies from the
 * next peer turn, no restart. A finite PUT value outside [minUsd, maxUsd] is
 * clamped; anything else (missing, non-number, non-finite, extra keys) is 400
 * `INVALID_PEER_RELAY_SETTINGS`. A non-owner gets 403. Omitting turnMaxMinutes
 * preserves it, null removes the wall clock, a positive integer sets it.
 */

export const PEER_TURN_MIN_MINUTES = 1;
/** Largest whole number of minutes representable by a Node timer. */
export const PEER_TURN_MAX_MINUTES = 35_791;
export const PEER_TURN_DEFAULT_MINUTES = 60;

/** The stored and wire format for one turn's duration. */
export function isPeerTurnMaxMinutes(value: unknown): value is number | null {
  return value === null || (typeof value === 'number' && Number.isInteger(value)
    && value >= PEER_TURN_MIN_MINUTES && value <= PEER_TURN_MAX_MINUTES);
}

export interface PeerRelaySettings {
  turnBudgetUsd: number;
  turnMaxMinutes: number | null;
  effectiveTurnMaxMs: number | null;
  overriddenByEnv: boolean;
  defaultUsd: number;
  minUsd: number;
  maxUsd: number;
}

export interface PeerRelaySettingsUpdate {
  turnBudgetUsd: number;
  turnMaxMinutes?: number | null;
}
