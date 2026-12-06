// ADR-238 §6 (M4): snapshot()/markRead() merge by id above floorSequence
// instead of replacing the list, so a deep-link target paged in stays loaded.
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({
  getInternalRoom: vi.fn(),
  getInternalMessages: vi.fn(),
  getInternalMessage: vi.fn(),
  markInternalRead: vi.fn(),
  createInternalRoom: vi.fn(),
  revalidateInternalRoom: vi.fn(),
  sendInternalMessage: vi.fn(),
}));
vi.mock('./internalSessionChatApi', () => api);
const realtime = vi.hoisted(() => ({ onSnapshot: null as null | (() => Promise<void>) }));
vi.mock('./useInternalSessionChatRealtime', () => ({
  useInternalSessionChatRealtime: ({ onSnapshot }: { onSnapshot: () => Promise<void> }) => { realtime.onSnapshot = onSnapshot; },
}));
vi.mock('../auth/context/AuthContext', () => ({ useOptionalAuth: () => ({ user: { id: 1 } }) }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

import type { InternalMessage } from './internalSessionChatApi';
import { mergeNewestPage, useInternalSessionChat } from './useInternalSessionChat';

const msg = (sequence: number): InternalMessage => ({
  id: `id-${sequence}`, sequence, body: `b${sequence}`, authorUserId: 2, createdAt: '2026-12-01T00:00:00Z',
});
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => msg(from + i));
const room = { members: [{ userId: 1, username: 'me', role: 'owner' }], unreadMentionCount: 0, lastReadSequence: 0 };

afterEach(() => { cleanup(); Object.values(api).forEach((fn) => fn.mockReset()); });

describe('mergeNewestPage', () => {
  it('merges an overlapping page by id and keeps older held messages', () => {
    const { list, reset } = mergeNewestPage([...range(1, 50), ...range(51, 100)], range(52, 101));
    expect(reset).toBe(false);
    expect(list.map((m) => m.sequence)).toEqual(range(1, 101).map((m) => m.sequence));
  });

  it('replaces the list when the page does not connect to it', () => {
    const { list, reset } = mergeNewestPage(range(1, 50), range(60, 109));
    expect(reset).toBe(true);
    expect(list[0].sequence).toBe(60);
  });

  it('an adjacent page (lowest = held highest + 1) still connects', () => {
    const { reset } = mergeNewestPage(range(1, 50), range(51, 100));
    expect(reset).toBe(false);
  });
});

describe('useInternalSessionChat team list', () => {
  async function mountWithOlderPage() {
    api.getInternalRoom.mockResolvedValue(room);
    api.getInternalMessages.mockImplementation(async (_id: string, _signal: AbortSignal, options?: { beforeSequence?: number }) =>
      (options?.beforeSequence ? range(1, 50) : range(51, 100)));
    api.markInternalRead.mockResolvedValue(true);
    const hook = renderHook(() => useInternalSessionChat({ sessionId: 's1', enabled: true }));
    await act(async () => {});
    expect(await hook.result.current!.deepLink.whenLoaded('s1')).toBe(true);
    expect(hook.result.current!.deepLink.floor()).toBe(51);
    const added = await act(async () => hook.result.current!.deepLink.loadOlder('s1', 51, new AbortController().signal));
    expect(added).toBe(50);
    expect(api.getInternalMessages).toHaveBeenLastCalledWith('s1', expect.anything(), { beforeSequence: 51, limit: 100 });
    expect(hook.result.current!.deepLink.floor()).toBe(1);
    return hook;
  }

  it('the paged-in target survives markRead()', async () => {
    const hook = await mountWithOlderPage();
    await act(async () => { await hook.result.current!.markRead(); });
    expect(hook.result.current!.messages[0].sequence).toBe(1);
    expect(hook.result.current!.messages).toHaveLength(100);
  });

  it('fetchMessage resolves the target through the by-id lookup', async () => {
    const hook = await mountWithOlderPage();
    api.getInternalMessage.mockResolvedValue(msg(3));
    const target = await hook.result.current!.deepLink.fetchMessage('s1', 'id-3', new AbortController().signal);
    expect(target?.sequence).toBe(3);
    expect(api.getInternalMessage).toHaveBeenCalledWith('s1', 'id-3', expect.anything());
  });

  it('the paged-in target survives a reconnect snapshot() (qa L9)', async () => {
    const hook = await mountWithOlderPage();
    api.getInternalMessages.mockResolvedValue(range(52, 101));
    await act(async () => { await realtime.onSnapshot!(); });
    expect(hook.result.current!.messages[0].sequence).toBe(1);
    expect(hook.result.current!.messages.at(-1)!.sequence).toBe(101);
  });

  it('room reads are pinned to the session they were asked for (qa L3)', async () => {
    const hook = await mountWithOlderPage();
    api.getInternalMessage.mockResolvedValue(msg(3));
    await expect(hook.result.current!.deepLink.fetchMessage('other', 'id-3', new AbortController().signal)).resolves.toBeNull();
    await expect(hook.result.current!.deepLink.loadOlder('other', 51, new AbortController().signal)).resolves.toBe(0);
    expect(api.getInternalMessage).not.toHaveBeenCalled();
  });

  it('send() no longer derives mention ids on the client', async () => {
    const hook = await mountWithOlderPage();
    api.sendInternalMessage.mockResolvedValue(msg(101));
    act(() => { hook.result.current!.setDraft('hi @me'); });
    await act(async () => { await hook.result.current!.send(); });
    expect(api.sendInternalMessage).toHaveBeenCalledWith('s1', 'hi @me', expect.anything());
    expect(api.sendInternalMessage.mock.calls[0]).toHaveLength(3);
  });
});
