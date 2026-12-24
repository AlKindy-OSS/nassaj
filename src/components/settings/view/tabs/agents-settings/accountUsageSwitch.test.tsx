import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useProviderAuthStatus } from '../../../../provider-auth/hooks/useProviderAuthStatus';
import AgentCategoryContentSection from './sections/AgentCategoryContentSection';
import type { AgentContext } from './types';
import type { AgentProvider } from '../../../types/types';

const calls = vi.hoisted(() => ({
  overview: vi.fn(), use: vi.fn(), usage: vi.fn(), auth: vi.fn(),
}));
vi.mock('../../../../../utils/api', () => ({
  authenticatedFetch: calls.auth,
  // A server without named credentials (ADR-273): the one-credential screen.
  api: { credentials: { overview: async () => new Response('', { status: 404 }) }, credentialGrants: calls, providers: { providerQuota: calls.usage, claudeUsage: calls.usage } },
}));
vi.mock('../../../../auth', () => ({ useAuth: () => ({ user: { id: 1 } }) }));
vi.mock('../../../../auth/context/AuthContext', () => ({
  useAuth: () => ({ user: { id: 1 } }), useOptionalAuth: () => ({ user: { id: 1 } }),
}));
vi.mock('../../../../mcp', () => ({ McpServers: () => null }));
vi.mock('../../../../skills', () => ({ ProviderSkills: () => null }));
vi.mock('../../../hooks/useGrantQuotas', () => ({ useGrantQuotas: () => new Map() }));
vi.mock('./sections/content/GrantUsageLog', () => ({ default: () => null }));
vi.mock('./sections/content/AccountContent', () => ({ default: () => <div /> }));
vi.mock('./sections/content/ClaudeConnectionSection', () => ({ default: () => <div /> }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    i18n: { language: 'en' },
    t: (key: string, opts?: Record<string, unknown>) =>
      key + (opts?.name ?? opts?.formattedCount ?? ''),
  }),
}));

afterEach(() => { cleanup(); vi.resetAllMocks(); });

function mount(provider: 'codex' | 'claude') {
  const overview = (id: number | null) => Response.json({ data: {
    selections: id ? { [provider]: { ownerUserId: id, lost: false } } : {},
    received: [2, 3].map(ownerUserId => ({
      provider, ownerUserId, ownerUsername: 'User' + ownerUserId, inUse: id === ownerUserId,
    })),
  } });
  calls.overview.mockResolvedValue(overview(null));
  calls.use.mockImplementation(async (_, id) => overview(id));
  const refresh = vi.fn();
  render(<AgentCategoryContentSection selectedAgent={provider} selectedCategory="account"
    agentContextById={{ [provider]: { authStatus: {}, onLogin: vi.fn() } } as unknown as Record<AgentProvider, AgentContext>}
    claudePermissions={{ allowedTools: [], disallowedTools: [], skipPermissions: false, allowVendorDelegation: false }}
    onClaudePermissionsChange={vi.fn()} codexPermissionMode="default" onCodexPermissionModeChange={vi.fn()}
    onRefreshAuthStatus={refresh} projects={[]} />);
  return refresh;
}

function usage(id: number | null, value: number) {
  const source = id ? { kind: 'grant', ownerUserId: id } : { kind: 'own' };
  const resetsAt = new Date(Date.now() + 1000000).toISOString();
  return Response.json({
    credentialSource: source, source, session: { utilization: value, resetsAt },
    windows: [{ key: 'weekly', usedPercent: value, resetsAt }],
    extraUsageCredits: { balance: value, unlimited: false },
  });
}

it.each(['codex', 'claude'] as const)('%s switches in place, dropping stale windows and credits', async provider => {
  let late!: (res: Response) => void;
  calls.usage.mockResolvedValueOnce(usage(null, 4))
    .mockReturnValueOnce(new Promise(resolve => { late = resolve; }))
    .mockResolvedValueOnce(usage(3, 61)).mockResolvedValueOnce(usage(null, 8));
  const refresh = mount(provider);
  const radios = await screen.findAllByRole('radio');
  expect((await screen.findByRole('progressbar')).getAttribute('aria-valuenow')).toBe('4');
  fireEvent.click(radios[1]);
  await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
  expect(screen.queryByRole('progressbar')).toBeNull();
  expect(screen.queryByText('agentUsage.creditUnits4')).toBeNull();
  expect(screen.getByText(/agentUsage.shared.*User2/)).toBeTruthy();
  fireEvent.click(radios[2]);
  await waitFor(() => expect(calls.usage).toHaveBeenCalledTimes(3));
  expect((await screen.findByRole('progressbar')).getAttribute('aria-valuenow')).toBe('61');
  await act(async () => late(usage(2, 22)));
  expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('61');
  expect(screen.getByText(/agentUsage.shared.*User3/)).toBeTruthy();
  if (provider === 'codex') expect(screen.getByText('agentUsage.creditUnits61')).toBeTruthy();
  fireEvent.click(radios[0]);
  await waitFor(() => expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('8'));
  expect(screen.getByText('agentUsage.own')).toBeTruthy();
  expect(refresh).toHaveBeenCalledTimes(3);
});

it('ignores an earlier connection check that arrives after the new account', async () => {
  const { renderHook } = await import('@testing-library/react');
  const { result } = renderHook(() => useProviderAuthStatus());
  let late!: (res: Response) => void;
  calls.auth.mockReturnValueOnce(new Promise(resolve => { late = resolve; }))
    .mockResolvedValueOnce(Response.json({ data: { authenticated: true, grantedBy: { userId: 2, username: 'User2' } } }));
  await act(async () => {
    const prior = result.current.checkProviderAuthStatus('codex');
    await result.current.checkProviderAuthStatus('codex');
    late(Response.json({ data: { authenticated: true } }));
    await prior;
  });
  expect(result.current.providerAuthStatus.codex.grantedBy?.userId).toBe(2);
});

it.each(['codex', 'claude'] as const)('%s hides readings when the source is missing or belongs to another account', async provider => {
  const unverified = await usage(2, 55).json();
  delete unverified.credentialSource;
  delete unverified.source;
  calls.usage.mockResolvedValueOnce(usage(null, 4))
    .mockResolvedValueOnce(Response.json(unverified))
    .mockResolvedValueOnce(usage(2, 55));
  mount(provider);
  const radios = await screen.findAllByRole('radio');
  await screen.findByRole('progressbar');
  for (const index of [1, 2]) {
    fireEvent.click(radios[index]);
    await waitFor(() => expect(calls.usage).toHaveBeenCalledTimes(index + 1));
    await screen.findByText('agentUsage.unverified');
    expect(screen.queryByRole('progressbar')).toBeNull();
    expect(screen.queryByText(/agentUsage.creditUnits/)).toBeNull();
  }
});

it('keeps the confirmed credential when the switch is rejected', async () => {
  calls.usage.mockResolvedValueOnce(usage(null, 4));
  const refresh = mount('codex');
  calls.use.mockResolvedValueOnce(Response.json({ error: 'Rejected' }, { status: 403 }));
  const radios = await screen.findAllByRole('radio');
  await screen.findByRole('progressbar');
  fireEvent.click(radios[1]);
  await screen.findByText('Rejected');
  expect(refresh).not.toHaveBeenCalled();
  expect(screen.getByText('agentUsage.own')).toBeTruthy();
  expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('4');
});
