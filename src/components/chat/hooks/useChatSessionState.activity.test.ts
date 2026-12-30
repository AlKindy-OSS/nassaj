import { useRef } from 'react';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useSessionStore } from '../../../stores/useSessionStore';
import type { Project } from '../../../types/app';
import { authenticatedFetch } from '../../../utils/api';

import { bumpSessionActivityEpoch, resetSessionActivityEpochs } from './sessionActivity';
import { useChatSessionState } from './useChatSessionState';

vi.mock('../../../utils/api', () => ({ authenticatedFetch: vi.fn() }));

const project = { projectId: 'p1', path: '/synthetic', fullPath: '/synthetic' } as Project;
const noOp = () => {};

function mount() {
  return renderHook((id: string) => useChatSessionState({
    selectedSession: { id, __provider: 'codex' }, selectedProject: project,
    ws: null, sendMessage: noOp, resetStreamingState: noOp,
    pendingViewSessionRef: useRef(null), sessionStore: useSessionStore(),
  }), { initialProps: 's1' });
}

function delayFirstActivity() {
  let release!: () => void;
  const opening = new Promise<void>(resolve => { release = resolve; });
  const probes: string[] = [];
  vi.mocked(authenticatedFetch).mockImplementation(async url => {
    if (!String(url).endsWith('/activity')) return Response.json({ messages: [], total: 0, hasMore: false });
    probes.push(String(url));
    const first = probes.length === 1;
    if (first) await opening;
    return Response.json({ isProcessing: first });
  });
  return { release, probes };
}

beforeEach(resetSessionActivityEpochs);
afterEach(() => { cleanup(); vi.resetAllMocks(); });

describe('session activity during recovery', () => {
  it('obtains a fresh idle result when reconnect overlaps the opening activity read', async () => {
    const { release, probes } = delayFirstActivity();
    const { result } = mount();
    expect(probes).toHaveLength(1);

    bumpSessionActivityEpoch('s1');
    const recovery = result.current.probeSessionActivity('s1');
    await act(async () => { release(); await recovery; });
    expect(await recovery).toBe('idle');

    expect(probes).toHaveLength(2);
    expect(result.current.isLoading).toBe(false);
  });

  it('checks the newly selected session even while the old opening read is pending', async () => {
    const { release, probes } = delayFirstActivity();
    const { result, rerender } = mount();

    rerender('s2');
    await act(async () => { release(); });

    expect(probes).toEqual(['/api/providers/sessions/s1/activity', '/api/providers/sessions/s2/activity']);
    expect(result.current.isLoading).toBe(false);
  });

  it('does not issue an obsolete queued recovery if a new local turn starts first', async () => {
    const { release, probes } = delayFirstActivity();
    const { result } = mount();
    bumpSessionActivityEpoch('s1');
    const recovery = result.current.probeSessionActivity('s1');

    bumpSessionActivityEpoch('s1');
    await act(async () => { release(); await recovery; });

    expect(await recovery).toBe('stale');
    expect(probes).toHaveLength(1);
  });

  it('shares a single request with concurrent consumers of the same session and epoch', async () => {
    const { release, probes } = delayFirstActivity();
    const { result } = mount();

    const first = result.current.probeSessionActivity('s1');
    const second = result.current.probeSessionActivity('s1');
    await act(async () => { release(); await Promise.all([first, second]); });

    expect(await Promise.all([first, second])).toEqual(['applied', 'applied']);
    expect(probes).toHaveLength(1);
    expect(result.current.isLoading).toBe(true);
  });

  it('discards a shared result for a session that is no longer selected', async () => {
    const { release } = delayFirstActivity();
    const { result, rerender } = mount();
    const shared = result.current.probeSessionActivity('s1');

    rerender('s2');
    await act(async () => { release(); await shared; });

    expect(await shared).toBe('stale');
    expect(result.current.isLoading).toBe(false);
  });
});
