/**
 * ADR-258 M1 / A14 (T-2231): the agents bar drops a harness the owner turned
 * off, and a link to that harness's settings lands on the agents list at the
 * node default instead — including when the switch flips while the tab is open.
 *
 * RUNNER: NODE_ENV=test npx vitest run --configLoader runner <this file>
 */
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => (opts?.defaultValue as string) ?? key,
    i18n: { language: 'en' },
  }),
  Trans: ({ children }: { children?: React.ReactNode }) => children ?? null,
}));

vi.mock('./sections/AgentSelectorSection', () => ({
  default: ({ selectedAgent, agents }: { selectedAgent: string; agents: string[] }) => (
    <div data-testid="agent-selector" data-agent={selectedAgent} data-agents={agents.join(',')} />
  ),
}));

vi.mock('./sections/AgentCategoryTabsSection', () => ({
  default: () => <div data-testid="category-tabs" />,
}));

vi.mock('./sections/AgentCategoryContentSection', () => ({
  default: () => <div data-testid="category-content" />,
}));

import { OWNER_TOGGLEABLE_HARNESS_IDS } from '../../../../../../shared/harness-availability.contract';
import { __resetUiPreferencesStoreForTests } from '../../../../../hooks/useUiPreferences';
import {
  __resetHarnessAvailabilityStore,
  applyHarnessAvailabilityResponse,
} from '../../../../../stores/harnessAvailabilityStore';

import AgentsSettingsTab from './AgentsSettingsTab';
import type { AgentsSettingsTabProps } from './types';

const baseProps: AgentsSettingsTabProps = {
  providerAuthStatus: {} as AgentsSettingsTabProps['providerAuthStatus'],
  onProviderLogin: vi.fn(),
  onRefreshAuthStatus: vi.fn(),
  claudePermissions: {
    allowedTools: [],
    disallowedTools: [],
    skipPermissions: false,
    allowVendorDelegation: false,
  },
  onClaudePermissionsChange: vi.fn(),
  codexPermissionMode: 'default',
  onCodexPermissionModeChange: vi.fn(),
  projects: [],
};

const selector = () => screen.getByTestId('agent-selector').dataset;

beforeEach(() => {
  localStorage.clear();
  __resetUiPreferencesStoreForTests();
  __resetHarnessAvailabilityStore();
});

afterEach(cleanup);

describe('AgentsSettingsTab — owner harness switch', () => {
  it.each(OWNER_TOGGLEABLE_HARNESS_IDS)('a link to switched-off %s opens the agents list at the node default', (off) => {
    const enabled = OWNER_TOGGLEABLE_HARNESS_IDS.filter((id) => id !== off);
    applyHarnessAvailabilityResponse({ enabled, default: enabled[0], revision: 1 });
    render(<AgentsSettingsTab {...baseProps} initialAgent={off} />);
    expect(selector().agent).toBe(enabled[0]);
    expect(selector().agents?.split(',')).not.toContain(off);
  });

  it('turning the open agent off while the tab is open moves to the default and rewrites the link', async () => {
    const onDestinationChange = vi.fn();
    render(<AgentsSettingsTab {...baseProps} initialAgent="codex" onDestinationChange={onDestinationChange} />);
    expect(selector().agent).toBe('codex');

    act(() => applyHarnessAvailabilityResponse({ enabled: ['claude', 'opencode'], default: 'opencode', revision: 2 }));

    await waitFor(() => expect(selector().agent).toBe('opencode'));
    expect(selector().agents?.split(',')).not.toContain('codex');
    expect(onDestinationChange).toHaveBeenCalledWith('opencode', 'account', { replace: true });
  });
});
