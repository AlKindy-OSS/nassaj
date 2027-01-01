import { renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { SteerEvent } from '../../../shared/session-steer.contract';

import type { TrackedSteerInjection } from './steerDuplicateDetection';
import { useSessionSteer, type ControlEventLogLike } from './useSessionSteer';
import {
  claimSteerInsertion,
  resetSteerInsertionsForTests,
  useSteerQueuedInsertion,
} from './useSteerQueuedInsertion';

const SESSION_ID = 's1';

const queued: SteerEvent = {
  type: 'steer-queued',
  sessionId: SESSION_ID,
  turnId: 't1',
  clientMsgId: 'steer-a',
  sender: { userId: 1, displayName: 'Nader' },
  starterUserId: 1,
  deliveryStatus: 'queued',
  text: 'خليه مباشرة، بلاش 12 ساعه',
};

/**
 * The incident's control log: the steered run is still live (background agents
 * pending, so no `complete`), and the log keeps its `steer-queued` entry.
 */
const LIVE_RUN_LOG: ControlEventLogLike = {
  events: [
    {
      seq: 1,
      frame: {
        type: 'steer-turn-state', sessionId: SESSION_ID, turnId: 't1', starterUserId: 1,
        steerable: true, starterSteerable: true, capability: { midTurnInjection: true },
      },
    },
    { seq: 2, frame: queued },
    { seq: 3, frame: { ...queued, type: 'steer-delivered', deliveryStatus: 'delivered', text: undefined } },
  ],
  droppedBeforeSeq: 0,
};

/** ChatInterface's composition: useSessionSteer feeds the insertion hook. */
function useChatSteerBubbles(addMessage: (m: unknown) => void, tracked: Map<string, TrackedSteerInjection>) {
  const { events } = useSessionSteer({
    sessionId: SESSION_ID,
    currentUserId: 1,
    controlEvents: LIVE_RUN_LOG,
    sendMessage: () => ({ ok: true }),
  });
  useSteerQueuedInsertion({ events, sessionId: SESSION_ID, addMessage, trackedInjections: tracked, applyDeliveryStatus: vi.fn() });
}

describe('useSteerQueuedInsertion', () => {
  afterEach(() => resetSteerInsertionsForTests());

  it('inserts a queued steer once', () => {
    const addMessage = vi.fn();
    renderHook(() => useChatSteerBubbles(addMessage, new Map()));
    expect(addMessage).toHaveBeenCalledTimes(1);
    // B-1989: the log already holds its steer-delivered, so it is inserted delivered.
    expect(addMessage.mock.calls[0][0]).toMatchObject({
      injected: true, deliveryStatus: 'delivered', steerClientMsgId: 'steer-a',
    });
  });

  it('does not re-insert the steer when the chat remounts and replays the log', () => {
    const addMessage = vi.fn();
    const first = renderHook(() => useChatSteerBubbles(addMessage, new Map()));
    first.unmount();
    // A remount: fresh component state, same app-lifetime control log.
    renderHook(() => useChatSteerBubbles(addMessage, new Map()));
    expect(addMessage).toHaveBeenCalledTimes(1);
  });

  it('skips events that are not a queued steer with text', () => {
    const addMessage = vi.fn();
    const events: SteerEvent[] = [
      { ...queued, type: 'steer-delivered', clientMsgId: 'steer-b' },
      { ...queued, clientMsgId: 'steer-c', text: undefined },
    ];
    renderHook(() => useSteerQueuedInsertion({
      events, sessionId: SESSION_ID, addMessage, trackedInjections: new Map(), applyDeliveryStatus: vi.fn(),
    }));
    expect(addMessage).not.toHaveBeenCalled();
  });

  it('records the inserted steer for live-echo duplicate detection', () => {
    const tracked = new Map<string, TrackedSteerInjection>();
    renderHook(() => useSteerQueuedInsertion({
      events: [queued], sessionId: SESSION_ID, addMessage: vi.fn(), trackedInjections: tracked, applyDeliveryStatus: vi.fn(),
    }));
    expect(tracked.get('steer-a')).toMatchObject({ text: queued.text, sessionId: SESSION_ID });
  });

  it('keeps the registry bounded, forgetting the oldest id first', () => {
    for (let i = 0; i <= 512; i += 1) claimSteerInsertion(`id-${i}`);
    expect(claimSteerInsertion('id-0')).toBe(true);
    expect(claimSteerInsertion('id-512')).toBe(false);
  });

  it('B-1697: carries the steer images as authenticated chat-image URLs, dropping malformed refs', () => {
    const addMessage = vi.fn();
    const bucket = 'ab'.repeat(16);
    renderHook(() => useSteerQueuedInsertion({
      events: [{ ...queued, clientMsgId: 'steer-img', images: [
        { bucket, name: 'image_0.png' }, { bucket: '../x', name: 'image_1.png' },
      ] }],
      sessionId: SESSION_ID, addMessage, trackedInjections: new Map(), applyDeliveryStatus: vi.fn(),
    }));
    expect(addMessage.mock.calls[0][0].images).toEqual([
      { name: 'image_0.png', data: `/api/chat-images/${bucket}/image_0.png` },
    ]);
  });

  it('inserts a file-only steer with its file refs', () => {
    const addMessage = vi.fn();
    renderHook(() => useSteerQueuedInsertion({
      events: [{ ...queued, clientMsgId: 'steer-file-only', text: '', files: [{ name: 'report.pdf', size: 12 }] }],
      sessionId: SESSION_ID, addMessage, trackedInjections: new Map(), applyDeliveryStatus: vi.fn(),
    }));
    expect(addMessage).toHaveBeenCalledTimes(1);
    expect(addMessage.mock.calls[0][0]).toMatchObject({
      content: '', injected: true, steerFiles: [{ name: 'report.pdf', size: 12 }],
    });
  });

  it('inserts an image-only steer that carries no text', () => {
    const addMessage = vi.fn();
    const bucket = 'cd'.repeat(16);
    renderHook(() => useSteerQueuedInsertion({
      events: [{ ...queued, clientMsgId: 'steer-image-only', text: '', images: [{ bucket, name: 'image_0.png' }] }],
      sessionId: SESSION_ID, addMessage, trackedInjections: new Map(), applyDeliveryStatus: vi.fn(),
    }));
    expect(addMessage).toHaveBeenCalledTimes(1);
    expect(addMessage.mock.calls[0][0]).toMatchObject({ content: '', injected: true });
    expect(addMessage.mock.calls[0][0].images).toHaveLength(1);
  });

  it('B-1697: a text-only steer gets no images field', () => {
    const addMessage = vi.fn();
    renderHook(() => useSteerQueuedInsertion({
      events: [{ ...queued, clientMsgId: 'steer-plain' }],
      sessionId: SESSION_ID, addMessage, trackedInjections: new Map(), applyDeliveryStatus: vi.fn(),
    }));
    expect(addMessage.mock.calls[0][0].images).toBeUndefined();
  });
});

/**
 * B-1989, the owner's report: while he watches another session, steers sent to a
 * running session at minutes 0, 3 and 6 showed, on switching back at minute 8, all
 * stamped minute 8 and all still "queued" though the agent had read them.
 */
describe('B-1989: steers seen after switching back to the session', () => {
  const T0 = Date.parse('2026-12-14T10:00:00.000Z');
  const minute = 60_000;
  const steer = (id: string, at: number): SteerEvent => ({
    ...queued, clientMsgId: id, text: `steer ${id}`, queuedAt: new Date(at).toISOString(),
  });
  const delivered = (id: string): SteerEvent => ({
    ...queued, type: 'steer-delivered', clientMsgId: id, deliveryStatus: 'delivered', text: undefined,
  });
  const LOG: ControlEventLogLike = {
    events: [
      { seq: 1, frame: LIVE_RUN_LOG.events[0].frame },
      { seq: 2, frame: steer('m0', T0) },
      { seq: 3, frame: steer('m3', T0 + 3 * minute) },
      { seq: 4, frame: delivered('m0') },
      { seq: 5, frame: steer('m6', T0 + 6 * minute) },
      { seq: 6, frame: delivered('m3') },
    ],
    droppedBeforeSeq: 0,
  };

  function useViewer(sessionId: string, addMessage: (m: unknown) => void, applyDeliveryStatus = vi.fn()) {
    const { events } = useSessionSteer({
      sessionId, currentUserId: 2, controlEvents: LOG, sendMessage: () => ({ ok: true }),
    });
    useSteerQueuedInsertion({
      events, sessionId, addMessage, trackedInjections: new Map(), applyDeliveryStatus,
    });
  }

  afterEach(() => {
    vi.useRealTimers();
    resetSteerInsertionsForTests();
  });

  it('stamps each steer with its send minute and shows the ones the agent read as delivered', () => {
    vi.useFakeTimers({ now: T0 + 8 * minute });
    const addMessage = vi.fn();
    const view = renderHook(({ sid }) => useViewer(sid, addMessage), { initialProps: { sid: 'other' } });
    expect(addMessage).not.toHaveBeenCalled();
    view.rerender({ sid: SESSION_ID });
    const bubbles = addMessage.mock.calls.map(([m]) => m as { steerClientMsgId: string; timestamp: number; deliveryStatus: string });
    expect(bubbles.map(b => [b.steerClientMsgId, b.timestamp, b.deliveryStatus])).toEqual([
      ['m0', T0, 'delivered'],
      ['m3', T0 + 3 * minute, 'delivered'],
      ['m6', T0 + 6 * minute, 'queued'],
    ]);
  });

  it('turns an already shown "queued" bubble into delivered when the agent reads it', () => {
    const applyDeliveryStatus = vi.fn();
    const events: SteerEvent[] = [steer('m6', T0)];
    const view = renderHook(({ list }) => useSteerQueuedInsertion({
      events: list, sessionId: SESSION_ID, addMessage: vi.fn(), trackedInjections: new Map(), applyDeliveryStatus,
    }), { initialProps: { list: events } });
    view.rerender({ list: [...events, delivered('m6')] });
    expect(applyDeliveryStatus).toHaveBeenCalledWith('m6', 'delivered');
  });

  it('falls back to the arrival time for an older frame without queuedAt', () => {
    vi.useFakeTimers({ now: T0 });
    const addMessage = vi.fn();
    renderHook(() => useSteerQueuedInsertion({
      events: [{ ...queued, clientMsgId: 'old' }], sessionId: SESSION_ID, addMessage,
      trackedInjections: new Map(), applyDeliveryStatus: vi.fn(),
    }));
    expect(addMessage.mock.calls[0][0].timestamp).toBe(T0);
  });
});

it('B-2322: passes on that the reply ended without answering a message', () => {
  const applyDeliveryStatus = vi.fn();
  const events: SteerEvent[] = [queued,
    { ...queued, type: 'steer-delivered', deliveryStatus: 'unconfirmed', unanswered: true, text: undefined },
    { ...queued, clientMsgId: 'steer-b', type: 'steer-delivered', deliveryStatus: 'delivered', text: undefined }];
  renderHook(() => useSteerQueuedInsertion({ events, sessionId: SESSION_ID, addMessage: vi.fn(), trackedInjections: new Map(), applyDeliveryStatus }));
  expect(applyDeliveryStatus.mock.calls).toEqual([['steer-a', 'unconfirmed', true], ['steer-b', 'delivered']]);
});
