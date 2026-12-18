/**
 * B-2050: onboarding renders before AppContent, so the step itself must fetch
 * the owner's harness switch and must not show any card before the first
 * answer (or a cached one) exists. A harness the GET reports as off is never
 * rendered, not even for one frame.
 *
 * RUNNER: NODE_ENV=test npx vitest run --configLoader runner <this file>
 */
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fetchMock = vi.hoisted(() => vi.fn());

vi.mock('../../../../utils/api', () => ({ authenticatedFetch: fetchMock }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, opts?: { defaultValue?: string }) => opts?.defaultValue ?? key }),
}));

vi.mock('./AgentConnectionCard', () => ({
  default: ({ provider }: { provider: string }) => <div data-testid="card" data-provider={provider} />,
}));

import {
  __resetHarnessAvailabilityStore,
  applyHarnessAvailabilityResponse,
} from '../../../../stores/harnessAvailabilityStore';
import type { ProviderAuthStatusMap } from '../../../provider-auth/types';

import AgentConnectionsStep from './AgentConnectionsStep';

const OFF_ANTIGRAVITY = { enabled: ['claude', 'codex', 'opencode'], default: 'claude', revision: 4 };

function deferredGet() {
  let resolve!: (body: unknown) => void;
  const body = new Promise<unknown>((done) => { resolve = done; });
  fetchMock.mockResolvedValue({ ok: true, status: 200, json: () => body });
  return resolve;
}

const shown = () => screen.queryAllByTestId('card').map((card) => card.dataset.provider);
const renderStep = () =>
  render(<AgentConnectionsStep providerStatuses={{} as ProviderAuthStatusMap} onOpenProviderLogin={vi.fn()} />);

beforeEach(() => {
  __resetHarnessAvailabilityStore();
  fetchMock.mockReset();
});

afterEach(() => {
  cleanup();
  __resetHarnessAvailabilityStore();
});

describe('AgentConnectionsStep — first availability answer (B-2050)', () => {
  it('fetches the switch itself and never renders a harness the GET reports off', async () => {
    const answer = deferredGet();
    renderStep();

    expect(fetchMock).toHaveBeenCalledWith('/api/harness-availability');
    expect(shown()).toEqual([]);
    expect(screen.getByRole('status')).toBeTruthy();

    await act(async () => { answer(OFF_ANTIGRAVITY); });

    expect(shown()).not.toContain('antigravity');
    expect(shown()).toEqual(expect.arrayContaining(['claude', 'codex', 'opencode']));
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('shows a cached answer at once while the fresh read is in flight', () => {
    applyHarnessAvailabilityResponse(OFF_ANTIGRAVITY);
    __resetHarnessAvailabilityStore({ keepCache: true });
    deferredGet();
    renderStep();

    expect(shown()).not.toContain('antigravity');
    expect(shown().length).toBeGreaterThan(0);
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('falls back to the store default when the first read fails', async () => {
    fetchMock.mockRejectedValue(new Error('offline'));
    renderStep();
    await act(async () => { await Promise.resolve(); });

    expect(screen.queryByRole('status')).toBeNull();
    expect(shown().length).toBeGreaterThan(0);
  });
});
