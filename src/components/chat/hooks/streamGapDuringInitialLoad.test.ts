/**
 * B-1995 — reloading a page while a session turn runs sometimes left the view
 * with no "load earlier" bar (`hasMoreMessages` false, `totalMessages` 0).
 *
 * Chain: the load effect sends `check-session-status` and then issues the
 * initial light tail. The running turn's replay arrives over the socket before
 * that REST read; its ring buffer has already evicted the turn's first frames,
 * so the realtime handler reports a stream gap and calls
 * `requestStreamGapRecovery`, which starts the widened `light400` read at once.
 * That read begins a newer history generation, so the initial result is
 * dropped as superseded, and `applyLightHistoryRebase` then ANDs the empty
 * slot's default `hasMore: false` with the page's `true`. Nothing ever reports
 * the older history again.
 *
 * Mocked at the `authenticatedFetch` boundary with the sanitized shape of the
 * reported session (newest 400 rows; the live server reported total 496).
 *
 * RUNNER: vitest (`npm run test:client`) — jsdom.
 */
import { useRef } from 'react';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { authenticatedFetch } = vi.hoisted(() => ({ authenticatedFetch: vi.fn() }));
vi.mock('../../../utils/api', () => ({ authenticatedFetch }));

import realSession from '../../../stores/__fixtures__/sessionRunningC60564d6.json';
import { useSessionStore, type NormalizedMessage } from '../../../stores/useSessionStore';
import { publishServerCapabilities } from '../../../stores/serverCapabilitiesStore';

import { useChatSessionState } from './useChatSessionState';

const PROJECT = { projectId: 'p1', path: '/synthetic', fullPath: '/synthetic' } as any;
const SESSION_ID = 'c60564d6-running';
const rows = realSession.messages as NormalizedMessage[];

/** Each `payload:limit` read waits until the test releases it. */
let held: Record<string, Array<() => void>> = {};
const requests: string[] = [];
const release = (key: string) => held[key]?.shift()?.();
const isHeld = (key: string) => (held[key]?.length ?? 0) > 0;

function page(limit: number, payloadMode: string) {
  const messages = rows.slice(-limit);
  return {
    ok: true,
    json: async () => ({
      messages, total: realSession.total, hasMore: limit < realSession.total, nextCursor: null,
      historySchema: 1, payloadMode, revision: 'rev-1',
    }),
  };
}

function mount() {
  return renderHook(() => {
    const store = useSessionStore();
    const pending = useRef(null);
    const state = useChatSessionState({
      selectedSession: { id: SESSION_ID, __provider: 'claude' } as any,
      selectedProject: PROJECT, ws: null, sendMessage: () => {}, resetStreamingState: () => {},
      pendingViewSessionRef: pending, sessionStore: store,
    } as any);
    return { store, ...state };
  });
}

/** The running turn's replay: the gap notice and the live reply row. */
function replayRunningTurn(store: ReturnType<typeof useSessionStore>) {
  const at = rows[rows.length - 1].timestamp;
  store.appendRealtime(SESSION_ID, {
    id: `stream_gap_${SESSION_ID}`, sessionId: SESSION_ID, kind: 'error', provider: 'claude',
    content: 'gap', timestamp: at,
  } as NormalizedMessage);
  store.appendRealtime(SESSION_ID, {
    id: `__streaming_${SESSION_ID}`, sessionId: SESSION_ID, kind: 'stream_delta', role: 'assistant',
    provider: 'claude', content: 'live reply so far', timestamp: new Date(Date.parse(at) + 1000).toISOString(),
  } as NormalizedMessage);
}

beforeEach(() => {
  held = {};
  requests.length = 0;
  publishServerCapabilities({ capabilities: { lightHistory: { supported: true, enabled: true, schema: 1 } } });
  authenticatedFetch.mockReset().mockImplementation(async (url: string) => {
    if (!url.includes('/messages')) return { ok: false, status: 404, json: async () => ({}) };
    const query = new URLSearchParams(url.split('?')[1] ?? '');
    const limit = Number(query.get('limit') ?? 20);
    const mode = query.get('payload') ?? 'full';
    requests.push(`${mode}:${limit}`);
    await new Promise<void>((resolve) => { (held[`${mode}:${limit}`] ??= []).push(resolve); });
    return page(limit, mode);
  });
});

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

async function settle() {
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
}

function expectOlderHistoryReachable(current: ReturnType<typeof mount>['result']['current']) {
  const slot = current.store.getSessionSlot(SESSION_ID)!;
  expect(current.isLoadingSessionMessages).toBe(false);
  expect(slot.hasMore).toBe(true);
  expect(current.hasMoreMessages).toBe(true);
  expect(current.totalMessages).toBe(realSession.total);
  const ids = current.store.getMessages(SESSION_ID).map((message) => message.id);
  expect(new Set(ids).size).toBe(ids.length);
  for (const row of rows) expect(ids).toContain(row.id);
  expect(ids).toContain(`__streaming_${SESSION_ID}`);
}

describe('B-1995: a stream-gap recovery racing the initial load keeps "load earlier" reachable', () => {
  it('adopts the first page when the replay gap arrives before the initial tail returns', async () => {
    const { result } = mount();
    await waitFor(() => expect(isHeld('light:20')).toBe(true));

    await act(async () => {
      replayRunningTurn(result.current.store);
      result.current.requestStreamGapRecovery(SESSION_ID);
    });
    await act(async () => { release('light:20'); });
    await waitFor(() => expect(isHeld('light:400')).toBe(true));
    await act(async () => { release('light:400'); });
    await act(async () => { release('full:20'); });
    await settle();

    expectOlderHistoryReachable(result.current);
  });

  it('a widened page landing on a slot with no history adopts its pagination', async () => {
    const { result } = renderHook(() => useSessionStore());
    act(() => { replayRunningTurn(result.current); });
    const snapshot = {
      messages: rows, total: realSession.total, hasMore: true, nextCursor: null,
      historySchema: 1, payloadMode: 'light', revision: 'rev-1',
    } as any;
    const slot = result.current.applyLightHistoryRebase(SESSION_ID, snapshot);
    expect(slot.hasMore).toBe(true);
    expect(slot.total).toBe(realSession.total);
  });
});
