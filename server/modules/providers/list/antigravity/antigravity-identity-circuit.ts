/**
 * Per-identity circuit breaker for the Antigravity catalog readers (B-1284).
 *
 * The catalog used to be read with the operator's identity, so ONE breaker per
 * process was enough. Read per member, a single breaker leaks across people: a
 * member with no agy login fails three times and every other member is served
 * the fallback for five minutes, while a healthy member's success resets the
 * failing member's counter so their breaker never settles.
 *
 * Same shape as the B-342 VendorCatalogClient breaker: one entry per identity,
 * and a success DELETES the entry, so the map only ever holds identities that
 * are currently failing (bounded by the member count, never growing forever).
 * Holds counters and timestamps only — never a token or an env.
 */

type CircuitState = {
  consecutiveFailures: number;
  openUntil: number;
};

export type IdentityCircuit = {
  /** True while this identity's breaker is open (serve the fallback, do not probe). */
  isOpen(identity: string | number | null, now: number, account?: string): boolean;
  /** Which account of this identity a probe starts on; hand it back with the probe's outcome. */
  generation(identity: string | number | null): number;
  /** An outcome carrying a generation that `forget` has since ended is ignored. */
  recordSuccess(identity: string | number | null, generation?: number, account?: string): void;
  recordFailure(identity: string | number | null, now: number, generation?: number, account?: string): void;
  /** This identity moved to another account (B-2133): close its breaker and ignore probes still running. */
  forget(identity: string | number | null): void;
  /** Test-only: forget every identity. */
  reset(): void;
  /** Test-only: number of identities currently tracked. */
  size(): number;
};

/** Stable map key for a caller; `null` is the operator, stated explicitly. */
const identityKey = (identity: string | number | null): string => (
  identity === null || identity === undefined || identity === '' ? 'operator' : `user:${String(identity)}`
);

/**
 * Builds an independent breaker: `threshold` consecutive failures for one
 * identity open that identity's circuit for `cooldownMs`; afterwards a single
 * half-open probe is allowed, and its outcome closes or re-opens it.
 */
export function createIdentityCircuit(threshold: number, cooldownMs: number): IdentityCircuit {
  const circuits = new Map<string, CircuitState>();
  // One number per identity that ever switched accounts: bounded by the member count.
  const accountKey = (key: string, account?: string) => account ? key + '\0' + account : key;
  const generations = new Map<string, number>();
  const currentGeneration = (key: string): number => generations.get(key) ?? 0;
  const isOutdated = (key: string, generation: number | undefined): boolean =>
    generation !== undefined && generation !== currentGeneration(key);
  return {
    isOpen(identity, now, account) {
      return (circuits.get(accountKey(identityKey(identity), account))?.openUntil ?? 0) > now;
    },
    generation(identity) {
      return currentGeneration(identityKey(identity));
    },
    recordSuccess(identity, generation, account) {
      const key = identityKey(identity);
      if (isOutdated(key, generation)) return;
      circuits.delete(accountKey(key, account));
    },
    recordFailure(identity, now, generation, account) {
      const key = identityKey(identity);
      if (isOutdated(key, generation)) return;
      const bucket = accountKey(key, account);
      const state = circuits.get(bucket) ?? { consecutiveFailures: 0, openUntil: 0 };
      state.consecutiveFailures += 1;
      if (state.consecutiveFailures >= threshold) {
        state.openUntil = now + cooldownMs;
      }
      circuits.set(bucket, state);
    },
    forget(identity) {
      const key = identityKey(identity);
      for (const bucket of circuits.keys()) {
        if (bucket === key || bucket.startsWith(key + '\0')) circuits.delete(bucket);
      }
      generations.set(key, currentGeneration(key) + 1);
    },
    reset() {
      circuits.clear();
    },
    size() {
      return circuits.size;
    },
  };
}
