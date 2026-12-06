/**
 * Chat history wiped after compaction: a delivery check refreshed the whole
 * transcript while the server could not read it (200 + readFailed + []), and
 * the client replaced every loaded row with nothing and dropped "load older".
 */
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const { authenticatedFetch } = vi.hoisted(() => ({ authenticatedFetch: vi.fn() }));
vi.mock('../utils/api', () => ({ authenticatedFetch }));

import { classifyHistoryFailure, historyRetryDelay, useSessionStore, type NormalizedMessage } from './useSessionStore';

const row = (id: string, minute: number): NormalizedMessage => ({ id, sessionId: 's1', kind: 'text',
  role: 'assistant', provider: 'claude', timestamp: `2026-12-05T00:${String(minute).padStart(2, '0')}:00Z`, content: id });
const body = (data: unknown) => ({ ok: true, json: async () => data });
const loaded = [row('a', 1), row('b', 2), row('c', 3)];

beforeEach(() => authenticatedFetch.mockReset());
afterEach(cleanup);

async function openSession() {
  const hook = renderHook(() => useSessionStore());
  authenticatedFetch.mockResolvedValue(body({ messages: loaded, total: 40, hasMore: true, nextCursor: 'cur-a' }));
  await act(async () => { await hook.result.current.fetchFromServer('s1', { limit: 20 }); });
  return hook;
}

describe('a refresh never wipes loaded history', () => {
  it('after a failed history read during compaction, loaded messages stay and older ones remain loadable', async () => {
    const { result } = await openSession();
    authenticatedFetch.mockResolvedValue(body({ messages: [], hasMore: false, readFailed: true }));
    let refreshed: boolean | undefined;
    await act(async () => { refreshed = await result.current.refreshFromServer('s1'); });
    const slot = result.current.getSlot('s1');
    expect(refreshed).toBe(false);
    expect(slot.serverMessages.map((m) => m.id)).toEqual(['a', 'b', 'c']);
    expect(slot).toMatchObject({ hasMore: true, historyCursor: 'cur-a', offset: 3 });
    expect(slot.historyError).toMatchObject({ code: 'HISTORY_SOURCE_UNAVAILABLE' });
  });

  it('reports any readFailed body as a retryable unavailable failure; provider_removed is unchanged', async () => {
    const { result } = renderHook(() => useSessionStore());
    authenticatedFetch.mockResolvedValue(body({ messages: [], hasMore: false, readFailed: true }));
    const failed = await result.current.requestHistorySnapshot('s1');
    expect(failed).toMatchObject({ ok: false, code: 'HISTORY_SOURCE_UNAVAILABLE' });
    expect(!failed.ok && historyRetryDelay(failed)).not.toBeNull();
    expect(!failed.ok && classifyHistoryFailure(failed)).toBe('unavailable');
    authenticatedFetch.mockResolvedValue(body({ messages: [], readFailed: true, unavailableReason: 'provider_removed' }));
    expect(await result.current.requestHistorySnapshot('s1')).toMatchObject({ ok: false, status: 410, code: 'PROVIDER_REMOVED' });
  });

  it('a smaller successful snapshot merges by id instead of replacing, keeping hasMore', async () => {
    const { result } = await openSession();
    authenticatedFetch.mockResolvedValue(body({ messages: [row('c', 3), row('d', 4)], total: 2, hasMore: false }));
    await act(async () => { await result.current.refreshFromServer('s1'); });
    const slot = result.current.getSlot('s1');
    expect(slot.serverMessages.map((m) => m.id)).toEqual(['a', 'b', 'c', 'd']);
    expect(slot).toMatchObject({ hasMore: true, historyCursor: 'cur-a', offset: 4 });
  });

  it('a whole snapshot that covers every loaded row is still authoritative for hasMore', async () => {
    const { result } = await openSession();
    authenticatedFetch.mockResolvedValue(body({ messages: [row('z', 0), ...loaded, row('d', 4)], total: 5, hasMore: false }));
    await act(async () => { await result.current.refreshFromServer('s1'); });
    const slot = result.current.getSlot('s1');
    expect(slot.serverMessages.map((m) => m.id)).toEqual(['z', 'a', 'b', 'c', 'd']);
    expect(slot).toMatchObject({ hasMore: false, total: 5 });
  });
});
