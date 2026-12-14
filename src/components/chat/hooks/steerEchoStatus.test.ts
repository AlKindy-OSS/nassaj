/**
 * B-1989 — the CLI's live echo of a steer (`deliveryStatus: 'delivered'`) is a
 * duplicate of the SteerBubble already shown, so it is not stored a second
 * time; but it proves the agent read the steer, so the bubble must stop saying
 * "queued" instead of the echo being dropped silently.
 *
 * RUNNER: vitest (`npm run test:client`) — jsdom.
 */

import { renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../../contexts/PaletteOpsContext', () => ({
  usePaletteOps: () => ({ refreshProjects: () => Promise.resolve() }),
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

import { useChatRealtimeHandlers, type StreamBuffer } from './useChatRealtimeHandlers';

const SID = 'sess-steered';

function harness() {
  const sessionStore = {
    recordSeq: () => {},
    appendRealtime: vi.fn(),
    appendRealtimeBatch: () => {},
    updateStreaming: () => {},
    finalizeStreaming: () => {},
    replaceSessionId: () => {},
    branchSessionId: () => {},
    setSteerDeliveryStatus: vi.fn(),
  };
  const props = {
    controlFrames: new Map(),
    provider: 'claude' as const,
    selectedSession: { id: SID },
    currentSessionId: SID,
    setCurrentSessionId: () => {},
    setIsLoading: () => {},
    setCanAbortSession: () => {},
    setClaudeStatus: () => {},
    setTokenBudget: () => {},
    setPendingPermissionRequests: () => {},
    pendingViewSessionRef: { current: null },
    streamTimerRef: { current: null },
    accumulatedStreamRef: { current: new Map<string, StreamBuffer>() },
    isDuplicateSteerInjection: () => true,
    sessionStore,
  };
  const { rerender } = renderHook(
    (delivered: Record<string, unknown>) =>
      useChatRealtimeHandlers({ ...props, ...delivered } as unknown as Parameters<typeof useChatRealtimeHandlers>[0]),
    { initialProps: { latestMessage: null as unknown, controlEvents: { events: [], droppedBeforeSeq: 0 } } },
  );
  const send = (m: unknown) => rerender({ latestMessage: m, controlEvents: { events: [], droppedBeforeSeq: 0 } });
  return { sessionStore, send };
}

describe('B-1989: the steer live echo', () => {
  it('marks the shown bubble delivered without adding a second card', () => {
    const h = harness();
    h.send({
      kind: 'text', role: 'user', sessionId: SID, content: 'steer', injected: true,
      steerClientMsgId: 'steer-a', deliveryStatus: 'delivered',
    });
    expect(h.sessionStore.setSteerDeliveryStatus).toHaveBeenCalledWith(SID, 'steer-a', 'delivered');
    expect(h.sessionStore.appendRealtime).not.toHaveBeenCalled();
  });
});
