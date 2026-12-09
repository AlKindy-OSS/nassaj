/**
 * useGrantUsageLog — the grantor's "who uses my subscription" pages (T-2159).
 * Only `api` is mocked; the hook's own sanitizing, paging and race guard run.
 *
 * RUNNER: vitest (`npm run test:client`) — jsdom.
 */
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const usageLog = vi.hoisted(() => vi.fn());
vi.mock('../../../utils/api', () => ({ api: { credentialGrants: { usageLog } } }));

import { useGrantUsageLog } from './useGrantUsageLog';

const page = (items: unknown[], total: number) =>
  new Response(JSON.stringify({ success: true, data: { items, total } }), { status: 200 });
const row = (id: number, name: string, sessions = 1) =>
  ({ granteeUserId: id, granteeUsername: name, sessions, lastUsedAt: '2026-12-08T10:00:00Z' });

/** A response the test releases by hand, to order two requests at will. */
function deferred() {
  let release!: (response: Response) => void;
  const promise = new Promise<Response>((resolve) => { release = resolve; });
  return { promise, release };
}

afterEach(() => usageLog.mockReset());

describe('useGrantUsageLog', () => {
  it('keeps only well-formed rows and fills safe defaults', async () => {
    usageLog.mockResolvedValueOnce(page([
      row(2, 'Sara', 4),
      { granteeUserId: 3, granteeUsername: 'jalal', sessions: 'x', lastUsedAt: 5 },
      { granteeUserId: '4', granteeUsername: 'bad id' },
      { granteeUserId: 5 },
      null,
    ], 5));
    const { result } = renderHook(() => useGrantUsageLog('claude', true));

    await waitFor(() => expect(result.current.items).toHaveLength(2));
    expect(result.current.items[1]).toEqual({ granteeUserId: 3, granteeUsername: 'jalal', sessions: 0, lastUsedAt: null });
    expect(result.current.total).toBe(5);
    expect(usageLog).toHaveBeenCalledWith('claude', { limit: 20, offset: 0 });
  });

  it('loadMore asks for the next offset and appends', async () => {
    usageLog
      .mockResolvedValueOnce(page([row(2, 'Sara'), row(3, 'jalal')], 3))
      .mockResolvedValueOnce(page([row(4, 'Badr')], 3));
    const { result } = renderHook(() => useGrantUsageLog('claude', true));
    await waitFor(() => expect(result.current.items).toHaveLength(2));

    await act(async () => { await result.current.loadMore(); });

    expect(usageLog).toHaveBeenLastCalledWith('claude', { limit: 20, offset: 2 });
    expect(result.current.items.map((r) => r.granteeUsername)).toEqual(['Sara', 'jalal', 'Badr']);
  });

  it('ignores a slower, older response once a newer request was made', async () => {
    const first = deferred();
    const second = deferred();
    usageLog.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const { result, rerender } = renderHook(({ provider }) => useGrantUsageLog(provider, true), {
      initialProps: { provider: 'claude' },
    });
    rerender({ provider: 'codex' });

    await act(async () => { second.release(page([row(9, 'codex-user')], 1)); });
    await act(async () => { first.release(page([row(1, 'claude-user')], 1)); });

    expect(result.current.items.map((r) => r.granteeUsername)).toEqual(['codex-user']);
    expect(result.current.loading).toBe(false);
  });

  it('a failed loadMore reports the error and keeps the rows already shown', async () => {
    usageLog
      .mockResolvedValueOnce(page([row(2, 'Sara')], 2))
      .mockResolvedValueOnce(new Response('{}', { status: 500 }));
    const { result } = renderHook(() => useGrantUsageLog('claude', true));
    await waitFor(() => expect(result.current.items).toHaveLength(1));

    await act(async () => { await result.current.loadMore(); });

    expect(result.current.error).toBe(true);
    expect(result.current.items.map((r) => r.granteeUsername)).toEqual(['Sara']);
    expect(result.current.loading).toBe(false);
  });

  it('a network failure is an error, not a crash; disabled makes no request', async () => {
    usageLog.mockRejectedValueOnce(new Error('offline'));
    const { result } = renderHook(() => useGrantUsageLog('claude', true));
    await waitFor(() => expect(result.current.error).toBe(true));

    usageLog.mockClear();
    renderHook(() => useGrantUsageLog('claude', false));
    expect(usageLog).not.toHaveBeenCalled();
  });
});
