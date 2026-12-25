import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fetchMock = vi.fn();
vi.mock('../utils/api', () => ({ authenticatedFetch: (...args: unknown[]) => fetchMock(...args) }));

import { offersFor } from './__fixtures__/harnessInstallOffers';
import { useHarnessInstallOffers } from './useHarnessInstallOffers';

const reply = (body: unknown, status = 200) => Promise.resolve({ ok: status < 300, status, json: async () => body } as Response);

describe('useHarnessInstallOffers', () => {
  beforeEach(() => fetchMock.mockReset());
  afterEach(cleanup);

  it('reads the offers once, and nothing while disabled', async () => {
    fetchMock.mockImplementation(() => reply(offersFor('windows')));
    const { result, rerender } = renderHook(({ on }) => useHarnessInstallOffers(on), { initialProps: { on: false } });
    expect(fetchMock).not.toHaveBeenCalled();
    rerender({ on: true });
    expect(result.current.status).toBe('loading');
    await waitFor(() => expect(result.current.status).toBe('ready'));
    expect(fetchMock.mock.calls).toEqual([['/api/providers/install-offers']]);
    rerender({ on: false });
    expect(result.current.offers?.system).toBe('windows');
  });

  it.each([
    ['an HTTP error', () => reply({}, 500)],
    ['a cut connection', () => Promise.reject(new Error('offline'))],
    ['a body of another shape', () => reply({ provider: 'codex' })],
    ['a list that misses a harness', () => reply({ system: 'linux', harnesses: { claude: offersFor('linux').harnesses.claude } })],
  ])('says failed after %s, and reload recovers', async (_name, answer) => {
    fetchMock.mockImplementation(answer);
    const { result } = renderHook(() => useHarnessInstallOffers(true));
    await waitFor(() => expect(result.current.status).toBe('failed'));
    fetchMock.mockImplementation(() => reply(offersFor('linux')));
    act(() => result.current.reload());
    await waitFor(() => expect(result.current.status).toBe('ready'));
  });
});
