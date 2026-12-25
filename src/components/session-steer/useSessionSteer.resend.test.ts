/**
 * Steer "no reply from server": on a phone the socket can die without a close
 * event, so the steer was sent into nothing and failed after 15 s. Now the
 * client re-establishes the socket and resends once with the same id (the
 * server records a steer once per clientMsgId), then fails as before.
 */
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useSessionSteer, type ControlEventLogLike } from './useSessionSteer';

const turn = { type: 'steer-turn-state', sessionId: 's1', turnId: 't1', starterUserId: 1,
  steerable: true, starterSteerable: true, capability: { midTurnInjection: true } };
const log: ControlEventLogLike = { events: [{ seq: 1, frame: turn }], droppedBeforeSeq: 0 };
const result = (clientMsgId: string, extra: Record<string, unknown>) => ({
  type: 'session-steer-result', sessionId: 's1', turnId: 't1', clientMsgId, ...extra });

const answered = (frame: unknown): ControlEventLogLike => ({ events: [...log.events, { seq: 2, frame }], droppedBeforeSeq: 0 });

function mount(reconnect = vi.fn(async () => true)) {
  const sendMessage = vi.fn((_msg: unknown) => ({ ok: true as const }));
  const view = renderHook(({ controlEvents }) => useSessionSteer({ sessionId: 's1', currentUserId: 2,
    controlEvents, sendMessage, reconnect }), { initialProps: { controlEvents: log } });
  let outcome!: ReturnType<typeof view.result.current.sendSteer>;
  act(() => { outcome = view.result.current.sendSteer('focus here'); });
  const ids = () => sendMessage.mock.calls.map(([msg]) => (msg as { clientMsgId: string }).clientMsgId);
  return { view, sendMessage, reconnect, outcome, ids };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('steer with no ack', () => {
  it('re-establishes the socket and resends once with the same id, then succeeds on the ack', async () => {
    const { view, sendMessage, reconnect, outcome, ids } = mount();
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
    expect(reconnect).toHaveBeenCalledTimes(1);
    expect(sendMessage).toHaveBeenCalledTimes(2);
    expect(ids()[1]).toBe(ids()[0]);
    act(() => view.rerender({ controlEvents: answered(result(ids()[0], { ok: true, deliveryStatus: 'queued' })) }));
    await expect(outcome).resolves.toEqual({ ok: true, deliveryStatus: 'queued' });
  });

  it('treats "duplicate" on the resend as the first send having been recorded', async () => {
    const { view, outcome, ids } = mount();
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
    act(() => view.rerender({ controlEvents: answered(result(ids()[0], { ok: false, status: 409, code: 'duplicate' })) }));
    await expect(outcome).resolves.toEqual({ ok: true, deliveryStatus: 'queued' });
  });

  it('fails with timeout after the single resend also gets no ack', async () => {
    const { sendMessage, outcome } = mount();
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    await expect(outcome).resolves.toEqual({ ok: false, code: 'timeout' });
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(sendMessage).toHaveBeenCalledTimes(2);
  });

  it('fails without resending when the socket cannot be re-established', async () => {
    const { sendMessage, outcome } = mount(vi.fn(async () => false));
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
    await expect(outcome).resolves.toEqual({ ok: false, code: 'timeout' });
    expect(sendMessage).toHaveBeenCalledTimes(1);
  });
});
