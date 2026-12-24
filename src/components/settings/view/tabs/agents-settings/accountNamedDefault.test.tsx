/**
 * accountNamedDefault.test.tsx — T-2260: with an extra key as the default, the Account tab
 * must not show the member's subscription limits as if they were the key's (ADR-273 §3.8).
 *
 * RUNNER: vitest (jsdom).
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import type { AgentProvider } from '../../../types/types';

import AgentCategoryContentSection from './sections/AgentCategoryContentSection';
import type { AgentContext } from './types';

const calls = vi.hoisted(() => ({ named: vi.fn(), setDefault: vi.fn(), grants: vi.fn(), usage: vi.fn() }));
vi.mock('../../../../../utils/api', () => ({
  api: {
    credentials: { overview: calls.named, setDefault: calls.setDefault },
    credentialGrants: { overview: calls.grants },
    providers: { providerQuota: calls.usage, claudeUsage: calls.usage },
  },
}));
vi.mock('../../../../auth', () => ({ useAuth: () => ({ user: { id: 1 } }) }));
vi.mock('../../../../auth/context/AuthContext', () => ({
  useAuth: () => ({ user: { id: 1 } }), useOptionalAuth: () => ({ user: { id: 1 } }),
}));
vi.mock('../../../../mcp', () => ({ McpServers: () => null }));
vi.mock('../../../../skills', () => ({ ProviderSkills: () => null }));
vi.mock('./sections/content/AccountContent', () => ({ default: () => <div /> }));
vi.mock('./sections/content/ClaudeConnectionSection', () => ({ default: () => <div /> }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ i18n: { language: 'en' }, t: (key: string, opts?: Record<string, unknown>) => key + (opts?.name ?? '') }),
}));

afterEach(cleanup);

const KEY = 'caaaaaaaaaaaaaaaaaaaa';
const overview = (provider: string, inUse: string) => ({ data: {
  enabled: true,
  own: [
    { id: `p1-${provider}`, unit: provider, isPrimary: true, kind: 'subscription', label: 'me@example.com' },
    { id: KEY, unit: provider === 'claude' ? 'vendor:anthropic' : provider, isPrimary: false, kind: 'api_key', label: 'Work key' },
  ].map((row) => ({ ...row, requirementUnit: provider, linked: true, inUse: row.id === inUse, grantees: [] })),
  shared: [], members: [], defaults: {}, creatable: [],
} });

const accountPage = (provider: 'codex' | 'claude', authStatus: Record<string, unknown>) => (<AgentCategoryContentSection selectedAgent={provider} selectedCategory="account"
    agentContextById={{ [provider]: { authStatus, onLogin: vi.fn() } } as unknown as Record<AgentProvider, AgentContext>}
    claudePermissions={{ allowedTools: [], disallowedTools: [], skipPermissions: false, allowVendorDelegation: false }}
    onClaudePermissionsChange={vi.fn()} codexPermissionMode="default" onCodexPermissionModeChange={vi.fn()}
    onRefreshAuthStatus={vi.fn()} projects={[]} />);

const mountAccount = (provider: 'codex' | 'claude') => render(accountPage(provider, {}));

it('an unread choice of credential: no limits are shown as if they were known', async () => {
  calls.grants.mockImplementation(async () => Response.json({ data: { selections: {}, received: [] } }));
  calls.named.mockImplementation(async () => new Response('', { status: 503 }));
  calls.usage.mockReset();
  mountAccount('claude');
  expect(await screen.findByText('agentUsage.unverified')).toBeTruthy();
  expect(calls.usage).not.toHaveBeenCalled();
});

it.each(['codex', 'claude'] as const)('%s: the subscription limits leave with the subscription and return with it', async (provider) => {
  calls.grants.mockImplementation(async () => Response.json({ data: { selections: {}, received: [] } }));
  calls.named.mockImplementation(async () => Response.json(overview(provider, KEY)));
  calls.setDefault.mockImplementation(async (_unit: string, id: string) => Response.json(overview(provider, id)));
  calls.usage.mockReset().mockImplementation(async () => Response.json({
    credentialSource: { kind: 'own' }, source: { kind: 'own' }, session: { utilization: 7 }, windows: [{ key: 'weekly', usedPercent: 7, resetsAt: new Date(Date.now() + 1_000_000).toISOString() }],
  }));
  mountAccount(provider);

  expect(await screen.findByText(/credentialGrants\.named\.extraInUse.*Work key/)).toBeTruthy();
  expect(screen.queryByRole('progressbar')).toBeNull();
  expect(screen.queryByText('agentUsage.own')).toBeNull();
  expect(calls.usage).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole('radio', { name: 'me@example.com' }));
  expect((await screen.findByRole('progressbar')).getAttribute('aria-valuenow')).toBe('7');
  expect(screen.getByText('agentUsage.own')).toBeTruthy();
  await waitFor(() => expect(screen.queryByText(/extraInUse/)).toBeNull());
});

it('the first account is read again once its main key is saved', async () => {
  calls.grants.mockImplementation(async () => Response.json({ data: { selections: {}, received: [] } }));
  calls.named.mockReset().mockImplementation(async () => Response.json(overview('claude', KEY)));
  const unlinked = { authenticated: true, ownAccount: { linked: false, kind: null } };
  const view = render(accountPage('claude', unlinked));
  await waitFor(() => expect(calls.named).toHaveBeenCalledOnce());
  view.rerender(accountPage('claude', { ...unlinked }));
  expect(calls.named).toHaveBeenCalledOnce();
  view.rerender(accountPage('claude', { ...unlinked, ownAccount: { linked: true, kind: 'api_key' } }));
  await waitFor(() => expect(calls.named).toHaveBeenCalledTimes(2));
});
