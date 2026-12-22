/**
 * serverDefaultAgent.test.tsx — owner 2026-12-19, T-2236.
 *
 * The Agents tab follows the ONE server default («الوكيل الافتراضي للمحادثات
 * الجديدة»): it opens on it and marks it. The per-member «جعله الافتراضي» button
 * is gone. A deep link still opens the agent it names.
 *
 * RUNNER: NODE_ENV=test npx vitest run src/components/settings/view/tabs/agents-settings/serverDefaultAgent.test.tsx
 */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => (opts?.defaultValue as string) ?? key,
    i18n: { language: 'en' },
  }),
  Trans: ({ children }: { children?: React.ReactNode }) => children ?? null,
}));

vi.mock('./sections/AgentSelectorSection', () => ({
  default: ({ selectedAgent, defaultAgent, onSelectAgent }: {
    selectedAgent: string; defaultAgent?: string | null; onSelectAgent?: (id: string) => void;
  }) => (
    <div data-testid="agent-selector" data-agent={selectedAgent} data-default={defaultAgent ?? ''}>
      <button type="button" data-testid="pick-opencode" onClick={() => onSelectAgent?.('opencode')} />
    </div>
  ),
}));

vi.mock('./sections/AgentCategoryTabsSection', () => ({
  default: () => <div data-testid="category-tabs" />,
}));

vi.mock('./sections/AgentCategoryContentSection', () => ({
  default: () => <div data-testid="category-content" />,
}));

import { __resetUiPreferencesStoreForTests } from '../../../../../hooks/useUiPreferences';
import {
  __resetHarnessAvailabilityStore,
  applyHarnessAvailabilityResponse,
} from '../../../../../stores/harnessAvailabilityStore';

import AgentsSettingsTab from './AgentsSettingsTab';
import DelegationModeSection from './sections/content/DelegationModeSection';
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

const selector = () => screen.getByTestId('agent-selector');

beforeEach(() => {
  localStorage.clear();
  __resetUiPreferencesStoreForTests();
  __resetHarnessAvailabilityStore();
  applyHarnessAvailabilityResponse({ enabled: ['antigravity', 'claude', 'codex', 'opencode'], default: 'codex', revision: 3 });
});

afterEach(cleanup);

describe('Agents tab follows the server default agent', () => {
  it('opens on the server default (codex) and marks it as the default', () => {
    render(<AgentsSettingsTab {...baseProps} />);
    expect(selector().dataset.agent).toBe('codex');
    expect(selector().dataset.default).toBe('codex');
  });

  it("a member's old stored «make default» choice no longer moves the tab", () => {
    localStorage.setItem('uiPreferences', JSON.stringify({ defaultSettingsAgent: 'opencode' }));
    __resetUiPreferencesStoreForTests();
    render(<AgentsSettingsTab {...baseProps} />);
    expect(selector().dataset.agent).toBe('codex');
    expect(selector().dataset.default).toBe('codex');
  });

  it('the «make default» button is gone', () => {
    render(<AgentsSettingsTab {...baseProps} initialAgent="opencode" />);
    expect(screen.queryByRole('button', { name: 'agents.defaults.agent.makeDefault' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'agents.defaults.agent.current' })).toBeNull();
  });

  it('a deep link still opens the agent it names; the marker stays on the server default', () => {
    render(<AgentsSettingsTab {...baseProps} initialAgent="opencode" />);
    expect(selector().dataset.agent).toBe('opencode');
    expect(selector().dataset.default).toBe('codex');
  });

  it('M4: the live server default arriving after the tab opened moves the tab to it', () => {
    __resetHarnessAvailabilityStore();
    render(<AgentsSettingsTab {...baseProps} />);
    expect(selector().dataset.agent).toBe('claude');
    act(() => { applyHarnessAvailabilityResponse({ enabled: ['claude', 'codex'], default: 'codex', revision: 4 }); });
    expect(selector().dataset.agent).toBe('codex');
    expect(selector().dataset.default).toBe('codex');
  });

  it('M4: once the member clicked another agent, a late server default does not move the tab', () => {
    __resetHarnessAvailabilityStore();
    render(<AgentsSettingsTab {...baseProps} />);
    act(() => { fireEvent.click(screen.getByTestId('pick-opencode')); });
    expect(selector().dataset.agent).toBe('opencode');
    act(() => { applyHarnessAvailabilityResponse({ enabled: ['claude', 'codex', 'opencode'], default: 'codex', revision: 4 }); });
    expect(selector().dataset.agent).toBe('opencode');
  });

  it('M4: a deep link is not moved by a late server default', () => {
    __resetHarnessAvailabilityStore();
    render(<AgentsSettingsTab {...baseProps} initialAgent="opencode" />);
    act(() => { applyHarnessAvailabilityResponse({ enabled: ['claude', 'codex', 'opencode'], default: 'codex', revision: 4 }); });
    expect(selector().dataset.agent).toBe('opencode');
  });

  it('the global delegation mode appears once before the agent selector', () => {
    render(<AgentsSettingsTab {...baseProps} />);
    const direct = screen.getByRole('radio', { name: 'chat:coordinationLevel.levels.direct.full' });
    expect(direct.compareDocumentPosition(selector()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});

describe('DelegationModeSection — shared by all agents', () => {
  it('saves the picked delegation mode as the new default', () => {
    render(<DelegationModeSection />);
    const direct = screen.getByRole('radio', { name: 'chat:coordinationLevel.levels.direct.full' });
    act(() => { fireEvent.click(direct); });
    const stored = JSON.parse(localStorage.getItem('uiPreferences') ?? '{}');
    expect(stored.defaultCoordinationLevel).toBe('direct');
  });
});
