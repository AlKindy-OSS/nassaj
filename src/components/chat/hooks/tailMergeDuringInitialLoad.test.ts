/**
 * B-1965 — opening a running session showed only its last 20 rows and no
 * "load earlier" bar.
 *
 * Chain: while the view's initial light tail is in flight, a reconnect (or the
 * T-1821 stuck-indicator probe, or an outbox delivery check) calls
 * `mergeTailFromServer`. That read begins a newer history generation, so the
 * initial result is dropped as superseded and never reaches the hook's
 * pagination state: `hasMoreMessages` keeps the empty-slot `false` while the
 * slot holds just a tail. Mocked at the `authenticatedFetch` boundary with the
 * sanitized real tail of the reported session.
 *
 * RUNNER: vitest (`npm run test:client`) — jsdom.
 */
import { useRef } from 'react';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { authenticatedFetch } = vi.hoisted(() => ({ authenticatedFetch: vi.fn() }));
vi.mock('../../../utils/api', () => ({ authenticatedFetch }));

import realTail from '../../../stores/__fixtures__/sessionTailE41e8793.json';
import { useSessionStore, type NormalizedMessage } from '../../../stores/useSessionStore';
import { publishServerCapabilities } from '../../../stores/serverCapabilitiesStore';

import { useChatSessionState } from './useChatSessionState';

const PROJECT = { projectId: 'p1', path: '/synthetic', fullPath: '/synthetic' } as any;
const SESSION_ID = 'e41e8793-tail';
const noOp = () => {};
const tailRows = realTail.messages as NormalizedMessage[];

let releaseInitial: () => void = noOp;

function page(payloadMode: 'light' | 'full') {
  return {
    ok: true,
    json: async () => ({
      messages: tailRows, total: realTail.total, hasMore: realTail.hasMore, nextCursor: null,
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
      selectedProject: PROJECT, ws: null, sendMessage: noOp, resetStreamingState: noOp,
      pendingViewSessionRef: pending, sessionStore: store,
    });
    return { store, ...state };
  });
}

beforeEach(() => {
  publishServerCapabilities({ capabilities: { lightHistory: { supported: true, enabled: true, schema: 1 } } });
  authenticatedFetch.mockReset().mockImplementation(async (url: string) => {
    if (!url.includes('/messages')) return { ok: false, status: 404, json: async () => ({}) };
    const query = new URLSearchParams(url.split('?')[1] ?? '');
    if (query.get('payload') === 'light') {
      await new Promise<void>((resolve) => { releaseInitial = resolve; });
      return page('light');
    }
    return page('full');
  });
});

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('B-1965: a tail merge racing the initial load keeps "load earlier" reachable', () => {
  it('reports older history after the superseded initial load settles', async () => {
    const { result } = mount();
    await waitFor(() => expect(authenticatedFetch.mock.calls.some(([url]) => String(url).includes('payload=light'))).toBe(true));

    await act(async () => { await result.current.store.mergeTailFromServer(SESSION_ID); });
    await act(async () => { releaseInitial(); });

    await waitFor(() => expect(result.current.isLoadingSessionMessages).toBe(false));
    expect(result.current.store.getMessages(SESSION_ID)).toHaveLength(20);
    expect(result.current.hasMoreMessages).toBe(true);
    expect(result.current.totalMessages).toBe(realTail.total);
  });
});
