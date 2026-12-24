/** T-2255: a search the server cannot run is reported as unavailable, a broken stream is not. */
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useSessionMessageSearch } from '../../command-palette/sources/useSessionMessageSearch';

import { useSidebarMessageSearch } from './useSidebarMessageSearch';

class FakeSource extends EventTarget {
  static last: FakeSource;
  constructor() { super(); FakeSource.last = this; }
  close() {}
}

const refuse = (data?: string) => act(() => {
  FakeSource.last.dispatchEvent(data ? new MessageEvent('error', { data }) : new Event('error'));
});
const UNSUPPORTED = JSON.stringify({ error: 'Search failed', code: 'platform_feature_unsupported' });

beforeEach(() => { vi.useFakeTimers(); vi.stubGlobal('EventSource', FakeSource); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe.each([
  ['sidebar', () => useSidebarMessageSearch('needle', true).isUnavailable],
  ['command palette', () => useSessionMessageSearch('p-1', 'needle', true).unavailable],
])('%s conversation search', (_name, useUnavailable) => {
  it('is unavailable only when the server says so', () => {
    const { result } = renderHook(useUnavailable);
    act(() => { vi.advanceTimersByTime(400); });
    refuse();
    expect(result.current).toBe(false);
    refuse(UNSUPPORTED);
    expect(result.current).toBe(true);
  });
});
