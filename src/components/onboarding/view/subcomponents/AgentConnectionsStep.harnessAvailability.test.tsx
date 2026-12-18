/**
 * ADR-258 M1 (T-2231): onboarding offers a login card only for harnesses the
 * owner left on. Runs once per harness on the step's own card list.
 *
 * RUNNER: NODE_ENV=test npx vitest run --configLoader runner <this file>
 */
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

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

import AgentConnectionsStep, { providerCards } from './AgentConnectionsStep';

afterEach(() => {
  cleanup();
  __resetHarnessAvailabilityStore();
});

const shown = () => screen.queryAllByTestId('card').map((card) => card.dataset.provider);

describe('AgentConnectionsStep — owner harness switch', () => {
  it.each(providerCards.map((card) => card.provider))('hides the %s card while it is off', (off) => {
    const enabled = ['claude', 'opencode', 'codex', 'antigravity', 'dsh'].filter((id) => id !== off);
    applyHarnessAvailabilityResponse({ enabled, default: enabled[0], revision: 1 });
    render(<AgentConnectionsStep providerStatuses={{} as ProviderAuthStatusMap} onOpenProviderLogin={vi.fn()} />);
    expect(shown()).not.toContain(off);
    expect(shown()).toEqual(providerCards.map((card) => card.provider).filter((id) => id !== off));
  });
});
