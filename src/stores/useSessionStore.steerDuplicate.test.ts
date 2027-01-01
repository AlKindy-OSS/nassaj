/**
 * Steer duplicate after a page reload: one server steer row rendered as two
 * cards, the history copy ("delivered") and a live "queued" copy re-inserted
 * from the server's replay ring (check-session-status with lastSeq=0 replays
 * the run's `steer-queued`, and the page-scoped insertion guard is empty
 * again after the reload). The history row carries the same steerClientMsgId,
 * so the merge must let it retire the live copy.
 *
 * RUNNER: vitest.
 */

import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { computeMerged, useSessionStore, type NormalizedMessage } from './useSessionStore';

const authenticatedFetch = vi.fn();
vi.mock('../utils/api', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  authenticatedFetch: (...args: unknown[]) => authenticatedFetch(...args),
}));

const SESSION = 's-steer';
const CLIENT_MSG_ID = 'steer-25cbb402';

function historySteerRow(): NormalizedMessage {
  return {
    id: 'msg-history-steer', sessionId: SESSION, kind: 'text', role: 'user', provider: 'claude',
    timestamp: '2026-10-20T11:29:49.000Z', content: 'تخط التجربة', injected: true, userId: 1,
    deliveryStatus: 'delivered', steerClientMsgId: CLIENT_MSG_ID,
  };
}

function liveSteerRow(overrides: Partial<NormalizedMessage> = {}): NormalizedMessage {
  return {
    id: 'local_live_steer', sessionId: SESSION, kind: 'text', role: 'user', provider: 'claude',
    timestamp: '2026-10-20T12:03:10.000Z', content: 'تخط التجربة', injected: true, userId: 1,
    deliveryStatus: 'queued', steerClientMsgId: CLIENT_MSG_ID, ...overrides,
  };
}

function assistantRow(id: string, second: number): NormalizedMessage {
  return {
    id, sessionId: SESSION, kind: 'text', role: 'assistant', provider: 'claude',
    timestamp: `2026-10-20T11:30:${String(second).padStart(2, '0')}.000Z`, content: id,
  };
}

describe('computeMerged — live steer bubble vs its history row', () => {
  it('drops the live queued copy once history holds the same steerClientMsgId', () => {
    const merged = computeMerged([historySteerRow(), assistantRow('reply', 5)], [liveSteerRow()]);
    const steerCards = merged.filter(m => m.steerClientMsgId === CLIENT_MSG_ID);
    expect(steerCards).toHaveLength(1);
    expect(steerCards[0].deliveryStatus).toBe('delivered');
  });

  it('keeps the live copy while history does not have that steer yet', () => {
    const merged = computeMerged([assistantRow('reply', 5)], [liveSteerRow()]);
    expect(merged.filter(m => m.steerClientMsgId === CLIENT_MSG_ID)).toHaveLength(1);
  });

  it('keeps a live steer whose id differs from every history steer', () => {
    const merged = computeMerged([historySteerRow()], [liveSteerRow({ steerClientMsgId: 'steer-other' })]);
    expect(merged.map(m => m.steerClientMsgId)).toEqual([CLIENT_MSG_ID, 'steer-other']);
  });
});

describe('setSteerDeliveryStatus (B-1989): the live bubble follows the agent reading it', () => {
  it('turns the queued bubble delivered, keeping one card', () => {
    const { result } = renderHook(() => useSessionStore());
    act(() => { result.current.appendRealtime(SESSION, liveSteerRow()); });
    act(() => { result.current.setSteerDeliveryStatus(SESSION, CLIENT_MSG_ID, 'delivered'); });
    const cards = result.current.getMessages(SESSION).filter(m => m.steerClientMsgId === CLIENT_MSG_ID);
    expect(cards.map(m => m.deliveryStatus)).toEqual(['delivered']);
  });

  it('leaves the session untouched for an unknown steer id', () => {
    const { result } = renderHook(() => useSessionStore());
    act(() => { result.current.appendRealtime(SESSION, liveSteerRow()); });
    const before = result.current.getMessages(SESSION);
    act(() => { result.current.setSteerDeliveryStatus(SESSION, 'steer-unknown', 'delivered'); });
    expect(result.current.getMessages(SESSION)).toBe(before);
  });
});

describe('B-1990: a steer the agent read never looks less delivered', () => {
  function cardStatuses(statuses: Array<'queued' | 'delivered' | 'unconfirmed' | 'rejected'>) {
    const { result } = renderHook(() => useSessionStore());
    act(() => { result.current.appendRealtime(SESSION, liveSteerRow()); });
    for (const status of statuses) {
      act(() => { result.current.setSteerDeliveryStatus(SESSION, CLIENT_MSG_ID, status); });
    }
    return result.current.getMessages(SESSION)
      .filter(m => m.steerClientMsgId === CLIENT_MSG_ID).map(m => m.deliveryStatus);
  }

  it('the CLI echo said delivered, a later "unconfirmed" event still shows delivered', () => {
    expect(cardStatuses(['delivered', 'unconfirmed'])).toEqual(['delivered']);
  });

  it('a delivered steer reported rejected afterwards stays delivered', () => {
    expect(cardStatuses(['delivered', 'rejected'])).toEqual(['delivered']);
  });

  it('a delivered steer never goes back to queued', () => {
    expect(cardStatuses(['delivered', 'queued'])).toEqual(['delivered']);
  });

  it('an unconfirmed steer can still become delivered or rejected, not queued', () => {
    expect(cardStatuses(['unconfirmed', 'queued'])).toEqual(['unconfirmed']);
    expect(cardStatuses(['unconfirmed', 'delivered'])).toEqual(['delivered']);
    expect(cardStatuses(['unconfirmed', 'rejected'])).toEqual(['rejected']);
  });

  it('a queued steer can be rejected, and rejected does not fall back', () => {
    expect(cardStatuses(['rejected'])).toEqual(['rejected']);
    expect(cardStatuses(['rejected', 'unconfirmed'])).toEqual(['rejected']);
    expect(cardStatuses(['rejected', 'queued'])).toEqual(['rejected']);
  });
});

describe('B-1990: the steer card keeps its send-time position when history arrives', () => {
  const SENT_AT = '2026-10-20T11:30:00.000Z';
  const PICKED_UP_AT = '2026-10-20T11:32:00.000Z';

  it('bubble at minute 0, history row at minute 2 → one card, still at minute 0', () => {
    const history = [assistantRow('reply', 30), { ...historySteerRow(), timestamp: PICKED_UP_AT }];
    const merged = computeMerged(history, [liveSteerRow({ timestamp: SENT_AT })]);
    const steerCards = merged.filter(m => m.steerClientMsgId === CLIENT_MSG_ID);
    expect(steerCards).toHaveLength(1);
    expect(steerCards[0].timestamp).toBe(SENT_AT);
    expect(steerCards[0].id).toBe('msg-history-steer');
    expect(merged.map(m => m.id)).toEqual(['msg-history-steer', 'reply']);
  });

  it('leaves a history steer with no matching live bubble at its own time', () => {
    const history = [assistantRow('reply', 30), { ...historySteerRow(), timestamp: PICKED_UP_AT }];
    const merged = computeMerged(history, [assistantRow('live-other', 40)]);
    expect(merged.find(m => m.steerClientMsgId === CLIENT_MSG_ID)?.timestamp).toBe(PICKED_UP_AT);
  });
});

describe('B-1991: the steer card keeps its send time after a page reload', () => {
  const SENT_AT = '2026-10-20T11:30:00.000Z';
  const PICKED_UP_AT = '2026-10-20T11:32:00.000Z';

  it('no live bubble (reload): the history row shows at minute 0 from its stored send time', () => {
    const history = [assistantRow('reply', 30), { ...historySteerRow(), timestamp: PICKED_UP_AT, queuedAt: SENT_AT }];
    const merged = computeMerged(history, []);
    expect(merged.find(m => m.steerClientMsgId === CLIENT_MSG_ID)?.timestamp).toBe(SENT_AT);
    expect(merged.map(m => m.id)).toEqual(['msg-history-steer', 'reply']);
  });

  it('ignores an invalid stored send time', () => {
    const history = [{ ...historySteerRow(), timestamp: PICKED_UP_AT, queuedAt: 'not-a-date' }];
    expect(computeMerged(history, [])[0].timestamp).toBe(PICKED_UP_AT);
  });

  it('a stored send time later than the pickup keeps the pickup time (earliest wins)', () => {
    const history = [{ ...historySteerRow(), timestamp: SENT_AT, queuedAt: PICKED_UP_AT }];
    expect(computeMerged(history, [])[0].timestamp).toBe(SENT_AT);
  });

  it('no realtime rows and nothing retimed: returns the server array itself', () => {
    const server = [{ ...historySteerRow(), timestamp: PICKED_UP_AT, queuedAt: PICKED_UP_AT }, assistantRow('reply', 30)];
    expect(computeMerged(server, [])).toBe(server);
  });

  it('an echo saved later at the pickup time never beats the bubble send time', () => {
    const history = [assistantRow('reply', 30), { ...historySteerRow(), timestamp: PICKED_UP_AT }];
    const live = [liveSteerRow({ timestamp: SENT_AT }), liveSteerRow({ id: 'echo', timestamp: PICKED_UP_AT })];
    expect(computeMerged(history, live).find(m => m.steerClientMsgId === CLIENT_MSG_ID)?.timestamp).toBe(SENT_AT);
  });
});

describe('B-2322: a message a reply never answered (it ended at its spend limit) never looks delivered', () => {
  const statusAfter = async (unanswered?: true) => {
    authenticatedFetch.mockResolvedValue({ ok: true, json: async () => ({ messages: [historySteerRow()], total: 1, hasMore: false }) });
    const { result } = renderHook(() => useSessionStore());
    act(() => { result.current.appendRealtime(SESSION, liveSteerRow()); });
    act(() => { result.current.setSteerDeliveryStatus(SESSION, CLIENT_MSG_ID, 'delivered'); }); // the harness picked it up
    if (unanswered) act(() => { result.current.setSteerDeliveryStatus(SESSION, CLIENT_MSG_ID, 'unconfirmed', unanswered); });
    const shown = () => result.current.getMessages(SESSION).filter(m => m.steerClientMsgId === CLIENT_MSG_ID).map(m => [m.id, m.deliveryStatus]);
    const live = shown();
    // The end of the reply reads the history back; its row for the same message says delivered.
    await act(async () => { await result.current.refreshFromServer(SESSION); });
    return [live, shown()];
  };

  it('replaces the delivered of its pick-up and outlives the row read back from the history', async () => {
    expect(await statusAfter(true)).toEqual([[['local_live_steer', 'unconfirmed']], [['msg-history-steer', 'unconfirmed']]]);
    expect(await statusAfter()).toEqual([[['local_live_steer', 'delivered']], [['msg-history-steer', 'delivered']]]);
  });
});
