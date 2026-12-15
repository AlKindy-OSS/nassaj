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
 * `INVALID_PEER_RELAY_SETTINGS`. A non-owner gets 403.
 */

export interface PeerRelaySettings {
  turnBudgetUsd: number;
  defaultUsd: number;
  minUsd: number;
  maxUsd: number;
}

export interface PeerRelaySettingsUpdate {
  turnBudgetUsd: number;
}
