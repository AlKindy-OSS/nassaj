/**
 * ADR-254 (T-2209) — boot-time wiring of the session-control gates.
 *
 * server/index.js injects the real gates (session write access, the P5 stop,
 * closed_sessions, audit) with configureSessionControl, as configurePeerRelay
 * does, so this module imports neither the websocket nor the providers module
 * (no import cycle through claude-sdk.js). Until configured, every target is
 * `not_found` and nothing can be stopped: the defaults fail closed.
 */

import type { SessionControlDependencies } from './session-control.service.js';

const FAIL_CLOSED: SessionControlDependencies = Object.freeze({
  canWrite: () => false,
  isPrincipalCurrent: () => false,
  stopTurn: async () => ({ stopped: false, code: 'provider_runtime_unavailable' }) as const,
  isClosed: () => false,
  closeSession: () => { throw new Error('session control is not configured'); },
  reopenSession: () => { throw new Error('session control is not configured'); },
  getProvider: () => null,
  notifyChanged: () => undefined,
  audit: () => undefined,
});

let configured: SessionControlDependencies = FAIL_CLOSED;

/** Replaces the given gates; the rest keep their current value. */
export function configureSessionControl(overrides: Partial<SessionControlDependencies>): void {
  configured = { ...configured, ...overrides };
}

/** The gates in force now (read at each tool call). */
export function getSessionControlDependencies(): SessionControlDependencies {
  return configured;
}

/** Restores the fail-closed defaults (tests only). */
export function resetSessionControlForTests(): void {
  configured = FAIL_CLOSED;
}
