/**
 * harness-update lease (T-1749 / ADR-159 item 4) — an INDEPENDENT single-flight
 * lease keyed PER HARNESS. Deliberately NOT the app source-update machinery
 * (`update-writer-lease.js` / `source-update-jobs`): a harness update is a
 * self-contained idempotent CLI reinstall, and reusing the app-update lease
 * would raise the app's `update_maintenance` gate (front-end maintenance banner,
 * blocked chat) for what is a background binary refresh (ADR-159 §Alternatives).
 *
 * Two distinct harnesses may update concurrently; the SAME harness may not. A
 * lease also blocks NEW spawns of that harness (the update service's live-run
 * check + the spawn-admission helper both read `isHarnessLeased`). In-process
 * only — this install runs a single server process.
 *
 * T-2094 (qa condition 2): taking a lease also drains the harness's pooled
 * long-lived ACP processes, synchronously and before this call returns — so
 * every updater (update, rollback, install) has stopped idle agy processes
 * before it snapshots or replaces the binary. Busy ones are retired and die
 * at the end of their turn; their launch reservation keeps the live-session
 * gate closed meanwhile. The pool module imports nothing of the server, so
 * this adds no import cycle.
 */

import { requirePlatformCapability } from '../../../platform/capabilities.js';
import { drainProvider } from '../shared/acp/acp-process-pool.js';

export interface HarnessLease {
  provider: string;
  jobId: string;
  acquiredAt: number;
}

/** What the holder does; a platform can support one without the other (ADR-276 D10). */
export type HarnessLeaseCapability = 'harness-install' | 'harness-update';

const leases = new Map<string, HarnessLease>();

/**
 * Acquires the single-flight lease for `provider`. Returns the new lease, or
 * `{ conflict: <existing jobId> }` when one is already held. Throws
 * only when this platform does not support `capability`.
 */
export function acquireHarnessLease(
  provider: string,
  jobId: string,
  capability: HarnessLeaseCapability,
  now: () => number = Date.now,
): { lease: HarnessLease } | { conflict: string } {
  requirePlatformCapability(capability);
  const existing = leases.get(provider);
  if (existing) {
    return { conflict: existing.jobId };
  }
  const lease: HarnessLease = { provider, jobId, acquiredAt: now() };
  leases.set(provider, lease);
  drainProvider(provider);
  return { lease };
}

/** Releases the lease for `provider` IFF it is held by `jobId` (idempotent). */
export function releaseHarnessLease(provider: string, jobId: string): void {
  const existing = leases.get(provider);
  if (existing && existing.jobId === jobId) {
    leases.delete(provider);
  }
}

/** True when an update job currently holds the lease for `provider`. */
export function isHarnessLeased(provider: string): boolean {
  return leases.has(provider);
}

/** The active job id holding the lease, or null. */
export function activeHarnessJobId(provider: string): string | null {
  return leases.get(provider)?.jobId ?? null;
}

/** Test hook: drop every lease. Never used on the request path. */
export function _resetHarnessLeases(): void {
  leases.clear();
}
