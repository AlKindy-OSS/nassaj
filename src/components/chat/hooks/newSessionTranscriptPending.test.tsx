/**
 * B-1897: the first history read of a conversation this tab just started can
 * reach the server before Claude has written the transcript. The server then
 * answers 200 `readFailed: true` (ADR-205), which the client used to surface
 * as the 'unavailable' banner over a healthy, running session. While that
 * first turn is in flight the read is deferred to the end of the run instead.
 * An existing conversation whose transcript read fails still shows the banner.
 *
 * RUNNER: vitest. Mocked at the authenticatedFetch boundary, like
 * deferredFullRevisionSelfHeal.test.ts, so the response contract is the server's.
 */

import { useRef } from 'react';
import { cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { authenticatedFetch } = vi.hoisted(() => ({ authenticatedFetch: vi.fn() }));
vi.mock('../../../utils/api', () => ({ authenticatedFetch }));

import { classifyHistoryFailure, useSessionStore, type NormalizedMessage } from '../../../stores/useSessionStore';
import { publishServerCapabilities } from '../../../stores/serverCapabilitiesStore';

import { useChatSessionState } from './useChatSessionState';

const PROJECT = { projectId: 'p1', path: '/synthetic', fullPath: '/synthetic' } as any;
const SESSION_ID = 's-b1897-new-session';
const noOp = () => {};

const row = (id: string, overrides: Partial<NormalizedMessage> = {}): NormalizedMessage => ({
  id, sessionId: SESSION_ID, kind: 'text', role: 'user', provider: 'claude',
  timestamp: '2026-12-06T21:37:10Z', content: id, ...overrides,
});

const readFailedBody = { messages: [], total: 0, hasMore: false, readFailed: true };
let transcriptExists = false;

type Props = { processing: Set<string> };

function mount(startedHere: boolean, processing: Set<string>) {
  return renderHook(({ processing: running }: Props) => {
    const store = useSessionStore();
    const pending = useRef(startedHere ? { sessionId: SESSION_ID, startedAt: Date.now() } : null);
    const state = useChatSessionState({
      selectedSession: { id: SESSION_ID, __provider: 'claude' } as any,
      selectedProject: PROJECT, ws: null, sendMessage: noOp, resetStreamingState: noOp,
      pendingViewSessionRef: pending, sessionStore: store, processingSessions: running,
    });
    return { store, ...state };
  }, { initialProps: { processing } });
}

beforeEach(() => {
  transcriptExists = false;
  publishServerCapabilities({ capabilities: { lightHistory: { supported: true, enabled: true, schema: 1 } } });
  authenticatedFetch.mockReset().mockImplementation(async (url: string) => {
    if (!url.includes('/messages')) return { ok: false, status: 404, json: async () => ({}) };
    if (!transcriptExists) return { ok: true, json: async () => readFailedBody };
    return {
      ok: true,
      json: async () => ({
        messages: [row('m-user'), row('m-assistant', { role: 'assistant', content: 'reply' })],
        total: 2, hasMore: false, nextCursor: null, historySchema: 1, payloadMode: 'full', revision: 'rev-1',
      }),
    };
  });
});

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('B-1897 - a new session whose transcript is not written yet', () => {
  it('shows no unavailable banner during the first turn and loads history after it', async () => {
    const { result, rerender } = mount(true, new Set([SESSION_ID]));
    await waitFor(() => expect(result.current.isLoadingSessionMessages).toBe(false));
    expect(authenticatedFetch).toHaveBeenCalled();
    expect(result.current.historyError).toBe(null);

    transcriptExists = true;
    rerender({ processing: new Set() });
    await waitFor(() => expect(result.current.chatMessages).toHaveLength(2), { timeout: 5000 });
    expect(result.current.historyError).toBe(null);
  }, 10000);

  it('keeps the unavailable banner for an existing conversation (ADR-205)', async () => {
    const { result } = mount(false, new Set([SESSION_ID]));
    await waitFor(() => expect(result.current.historyError).not.toBe(null));
    expect(classifyHistoryFailure(result.current.historyError)).toBe('unavailable');
  });

  it('shows the banner when the re-read of a new session still finds no transcript', async () => {
    const { result } = mount(true, new Set());
    await waitFor(() => expect(result.current.historyError).not.toBe(null), { timeout: 5000 });
    expect(classifyHistoryFailure(result.current.historyError)).toBe('unavailable');
    const historyReads = authenticatedFetch.mock.calls.filter(([url]) => String(url).includes('/messages'));
    expect(historyReads).toHaveLength(2);
  }, 10000);
});
