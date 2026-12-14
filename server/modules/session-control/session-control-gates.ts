/**
 * ADR-254 (T-2209, qa I2) — the composed gates server/index.js injects, kept
 * here so each branch is unit-tested. Both fail closed on any thrown error.
 */

export type RunPrincipalPorts = {
  /** The account exists, is active and not disabled. */
  isActiveUser: (userId: number) => boolean;
  /** The user's authorization generation still equals the recorded one. */
  isAuthorizationCurrent: (userId: number, generation: number) => boolean;
  /** A device-session principal is still current (true for any other principal). */
  isDevicePrincipalCurrent: (principal: object) => boolean;
};

/**
 * Is the principal a Claude run was launched with still the signed-in user it was?
 * Account active; the principal names the same user; its device session (if any)
 * not revoked; its authorization generation (if recorded) unchanged. A run with no
 * recorded principal (a server-started turn) is checked by account alone.
 */
export function createRunPrincipalCheck(ports: RunPrincipalPorts): (principal: unknown, userId: number) => boolean {
  return (principal, userId) => {
    try {
      if (!ports.isActiveUser(userId)) return false;
      if (!principal || typeof principal !== 'object') return true;
      const fields = principal as Record<string, unknown>;
      const named = fields.userId ?? fields.id;
      if (named !== undefined && Number(named) !== userId) return false;
      if (!ports.isDevicePrincipalCurrent(principal)) return false;
      const generation = fields.authorizationGeneration;
      return generation === undefined || ports.isAuthorizationCurrent(userId, Number(generation));
    } catch {
      return false;
    }
  };
}

export type SessionWritePorts = {
  /** The REST mutation gate; throws (a 404 AppError) when refused. */
  assertAccessible: (sessionId: string, userId: number) => void;
  /** The realtime write gate (visibility + membership). */
  isWritable: (sessionId: string, userId: number) => boolean;
};

/** Both session write gates of /sessions/bulk and abort-session must pass. */
export function createSessionWriteGate(ports: SessionWritePorts): (sessionId: string, userId: number) => boolean {
  return (sessionId, userId) => {
    try {
      ports.assertAccessible(sessionId, userId);
      return ports.isWritable(sessionId, userId) === true;
    } catch {
      return false;
    }
  };
}
