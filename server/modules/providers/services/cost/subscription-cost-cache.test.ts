/**
 * subscription-cost-cache.test.ts — L-8 (B-1966): the per-user cache in front of
 * the subscription-cost scan. Proves the three properties the route relies on:
 * a hit inside the TTL does not rescan, users never share an entry, and expiry,
 * invalidation and failure all lead back to a fresh scan.
 *
 * Framework: node:test + node:assert/strict via tsx.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { createPerUserTtlCache } from './subscription-cost-cache.js';

function harness(options: { ttlMs?: number; maxEntries?: number } = {}) {
  let clock = 1_000;
  const scans: number[] = [];
  const cache = createPerUserTtlCache<string>({
    ttlMs: options.ttlMs ?? 60_000,
    maxEntries: options.maxEntries ?? 8,
    now: () => clock,
    load: async (userId) => {
      scans.push(userId);
      return `result-for-${userId}-${scans.length}`;
    },
  });
  return { cache, scans, advance: (ms: number) => { clock += ms; } };
}

test('a second call within the TTL does not rescan', async () => {
  const { cache, scans, advance } = harness();
  const first = await cache.get(7);
  advance(59_999);
  const second = await cache.get(7);
  assert.equal(second, first);
  assert.deepEqual(scans, [7]);
});

test('different users never share an entry', async () => {
  const { cache, scans } = harness();
  const a = await cache.get(1);
  const b = await cache.get(2);
  assert.notEqual(a, b);
  assert.equal(a, 'result-for-1-1');
  assert.equal(b, 'result-for-2-2');
  assert.deepEqual(scans, [1, 2]);
});

test('an expired entry triggers a rescan', async () => {
  const { cache, scans, advance } = harness();
  await cache.get(7);
  advance(60_000);
  const again = await cache.get(7);
  assert.equal(again, 'result-for-7-2');
  assert.deepEqual(scans, [7, 7]);
});

test('concurrent calls for one user share a single in-flight scan', async () => {
  let release: (value: string) => void = () => {};
  let scans = 0;
  const cache = createPerUserTtlCache<string>({
    ttlMs: 60_000,
    maxEntries: 8,
    load: () => {
      scans += 1;
      return new Promise<string>((resolve) => { release = resolve; });
    },
  });
  const pending = [cache.get(3), cache.get(3), cache.get(3)];
  release('shared');
  assert.deepEqual(await Promise.all(pending), ['shared', 'shared', 'shared']);
  assert.equal(scans, 1);
});

test('invalidate drops the entry and an in-flight scan started before it is not stored', async () => {
  let release: (value: string) => void = () => {};
  let scans = 0;
  const cache = createPerUserTtlCache<string>({
    ttlMs: 60_000,
    maxEntries: 8,
    load: () => {
      scans += 1;
      return scans === 1
        ? new Promise<string>((resolve) => { release = resolve; })
        : Promise.resolve(`fresh-${scans}`);
    },
  });
  const stale = cache.get(4);
  cache.invalidate(4);
  release('stale');
  assert.equal(await stale, 'stale', 'the caller that started it still gets its answer');
  assert.equal(await cache.get(4), 'fresh-2', 'the pre-invalidation result was not cached');
});

test('a failed scan is not cached', async () => {
  let scans = 0;
  const cache = createPerUserTtlCache<string>({
    ttlMs: 60_000,
    maxEntries: 8,
    load: async () => {
      scans += 1;
      if (scans === 1) throw new Error('scan failed');
      return 'ok';
    },
  });
  await assert.rejects(cache.get(5), /scan failed/);
  assert.equal(await cache.get(5), 'ok');
  assert.equal(scans, 2);
});

test('the cache is bounded: the oldest user is evicted past maxEntries', async () => {
  const { cache, scans } = harness({ maxEntries: 2 });
  await cache.get(1);
  await cache.get(2);
  await cache.get(3);
  await cache.get(1);
  assert.deepEqual(scans, [1, 2, 3, 1]);
});
