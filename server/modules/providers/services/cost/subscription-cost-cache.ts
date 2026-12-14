/**
 * Per-user cache in front of the subscription-cost scan (L-8, B-1966).
 *
 * `getSubscriptionCosts` walks every measurable harness's transcripts (measured
 * ~14s per call), and the Quick Settings section re-asks on every expand. The
 * answer is a function of the caller alone — the role-based amount masking is
 * applied by the route AFTER this cache — so entries are keyed by user id and
 * never shared across users.
 *
 *  - TTL-bounded: a hit inside `ttlMs` returns the stored answer unchanged.
 *  - Coalesced: concurrent calls for one user share a single in-flight scan.
 *  - Bounded: past `maxEntries` the least recently used user is evicted.
 *  - Failures are not stored; `invalidate` bumps a per-user generation so a scan
 *    that started before a config write cannot repopulate the entry afterwards.
 */

import { sessionCostService } from '@/modules/providers/services/cost/session-cost.service.js';
import type { ProviderSubscriptionCost } from '@/shared/types.js';

export type PerUserTtlCacheOptions<T> = {
  load: (userId: number) => Promise<T>;
  ttlMs: number;
  maxEntries: number;
  now?: () => number;
};

export type PerUserTtlCache<T> = {
  get: (userId: number) => Promise<T>;
  invalidate: (userId: number) => void;
  clear: () => void;
};

/** Builds a per-user TTL cache with in-flight coalescing around `load`. */
export function createPerUserTtlCache<T>(options: PerUserTtlCacheOptions<T>): PerUserTtlCache<T> {
  const now = options.now ?? Date.now;
  const entries = new Map<number, { value: T; expiresAt: number }>();
  const inFlight = new Map<number, Promise<T>>();
  const generations = new Map<number, number>();
  let epoch = 0;

  const store = (userId: number, value: T): void => {
    entries.delete(userId);
    entries.set(userId, { value, expiresAt: now() + options.ttlMs });
    while (entries.size > options.maxEntries) {
      const oldest = entries.keys().next();
      if (oldest.done) break;
      entries.delete(oldest.value);
    }
  };

  const startScan = (userId: number): Promise<T> => {
    const generation = generations.get(userId) ?? 0;
    const startEpoch = epoch;
    const scan = options.load(userId).then((value) => {
      const current = startEpoch === epoch && (generations.get(userId) ?? 0) === generation;
      if (current) store(userId, value);
      return value;
    }).finally(() => {
      if (inFlight.get(userId) === scan) inFlight.delete(userId);
    });
    inFlight.set(userId, scan);
    return scan;
  };

  return {
    get(userId) {
      const hit = entries.get(userId);
      if (hit && hit.expiresAt > now()) {
        entries.delete(userId);
        entries.set(userId, hit);
        return Promise.resolve(hit.value);
      }
      if (hit) entries.delete(userId);
      return inFlight.get(userId) ?? startScan(userId);
    },
    invalidate(userId) {
      entries.delete(userId);
      inFlight.delete(userId);
      generations.set(userId, (generations.get(userId) ?? 0) + 1);
    },
    clear() {
      entries.clear();
      inFlight.clear();
      generations.clear();
      epoch += 1;
    },
  };
}

const SUBSCRIPTION_COST_TTL_MS = 90_000;
const SUBSCRIPTION_COST_MAX_USERS = 256;

/**
 * The route-facing instance. `load` reads `sessionCostService` at call time so
 * the service stays swappable in tests.
 */
export const subscriptionCostCache = createPerUserTtlCache<ProviderSubscriptionCost[]>({
  load: (userId) => sessionCostService.getSubscriptionCosts(userId),
  ttlMs: SUBSCRIPTION_COST_TTL_MS,
  maxEntries: SUBSCRIPTION_COST_MAX_USERS,
});
