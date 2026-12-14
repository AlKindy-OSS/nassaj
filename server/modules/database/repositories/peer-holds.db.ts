/**
 * peer_holds repository — what is left after T-2212 (owner 2026-12-14) retired the
 * hold/approval step. The table stays for the rows it already has (ADR-241 purges
 * and blanks them with their sessions, session-peer-purge.ts); no code creates,
 * reads or decides a hold any more. The one write retires every still-`held` row
 * once at dispatcher start: it expires (cause `hold_retired`), never delivered,
 * because its sender was told it would be delivered only if a member approved it.
 */

import { getConnection } from '@/modules/database/connection.js';

/** Cause of a hold retired by T-2212 (the approval step no longer exists). */
const PEER_HOLD_RETIRED_CAUSE = 'hold_retired';

export const peerHoldsDb = {
  /** Every `held` row → `expired` / `hold_retired` (version + 1); the count retired. Idempotent. */
  retireHeld(nowMs: number): number {
    return getConnection().prepare(`UPDATE peer_holds SET state = 'expired', cause = ?, hold_version = hold_version + 1,
      updated_at = ? WHERE state = 'held'`).run(PEER_HOLD_RETIRED_CAUSE, nowMs).changes;
  },
};
