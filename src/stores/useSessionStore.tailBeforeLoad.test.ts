/**
 * B-1965 — a session showed only its last 20 rows with no "load earlier" bar.
 *
 * Chain: a reconnect/delivery check runs `mergeTailFromServer` on a slot that
 * has no history yet (fresh slot, `hasMore: false`). The tail lands in
 * `serverMessages` but pagination is left at the empty-slot default, so the
 * slot claims it holds the whole conversation. The view's later initial load
 * merges into that slot (`hasMore = previous && incoming`) and keeps `false`.
 *
 * Fixture: sanitized tail of the real session (ids, kinds, roles, timestamps
 * and the server's `total`/`hasMore` kept; text replaced).
 *
 * RUNNER: vitest (`npm run test:client`) — jsdom.
 */
import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const authenticatedFetch = vi.fn();
vi.mock('../utils/api', () => ({
  authenticatedFetch: (...args: unknown[]) => authenticatedFetch(...args),
}));

import realTail from './__fixtures__/sessionTailE41e8793.json';
import { useSessionStore, type NormalizedMessage } from './useSessionStore';

type HistorySnapshot = Parameters<ReturnType<typeof useSessionStore>['applyHistorySnapshot']>[1];

const SID = 'e41e8793-tail';
const tailRows = realTail.messages as NormalizedMessage[];
const tailResponse = () => ({
  ok: true,
  json: async () => ({ messages: tailRows, total: realTail.total, hasMore: realTail.hasMore }),
});
const lightTail = (): HistorySnapshot => ({
  messages: tailRows, total: realTail.total, hasMore: true, nextCursor: null, tokenUsage: null,
  responseTurnDurationTotalMs: null, historySchema: 1, payloadMode: 'light', revision: 'r1',
});

beforeEach(() => { authenticatedFetch.mockReset(); });

describe('a tail merged before the first history load keeps older history reachable (B-1965)', () => {
  it('the fixture is the real shape: a 20-row tail of a longer conversation', () => {
    expect(tailRows).toHaveLength(20);
    expect(realTail.hasMore).toBe(true);
    expect(realTail.total).toBeGreaterThan(tailRows.length);
  });

  it('mergeTailFromServer on an unloaded slot adopts the tail page pagination', async () => {
    authenticatedFetch.mockResolvedValue(tailResponse());
    const { result } = renderHook(() => useSessionStore());
    await act(async () => { await result.current.mergeTailFromServer(SID); });
    const slot = result.current.getSlot(SID);
    expect(slot.serverMessages).toHaveLength(20);
    expect(slot.hasMore).toBe(true);
    expect(slot.total).toBe(realTail.total);
    expect(slot.offset).toBe(20);
  });

  it('the initial load merged after that tail still reports older history', async () => {
    authenticatedFetch.mockResolvedValue(tailResponse());
    const { result } = renderHook(() => useSessionStore());
    await act(async () => { await result.current.mergeTailFromServer(SID); });
    let hasMore = false;
    act(() => { hasMore = result.current.applyHistorySnapshot(SID, lightTail(), { merge: true }).hasMore; });
    expect(hasMore).toBe(true);
  });

  it('a tail merged into an already-paginated slot still leaves its bookmarks alone', async () => {
    const { result } = renderHook(() => useSessionStore());
    const older: NormalizedMessage = {
      id: 'older-row', sessionId: SID, provider: 'claude', kind: 'text', role: 'assistant',
      timestamp: '2026-12-14T09:58:16.643Z', content: 'older',
    };
    act(() => {
      result.current.applyHistorySnapshot(SID, { ...lightTail(), messages: [older, ...tailRows], hasMore: false });
    });
    authenticatedFetch.mockResolvedValue(tailResponse());
    await act(async () => { await result.current.mergeTailFromServer(SID); });
    const slot = result.current.getSlot(SID);
    expect(slot.hasMore).toBe(false);
    expect(slot.offset).toBe(21);
  });
});
