import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useCredentialsSettings } from '../../hooks/useCredentialsSettings';

import CredentialsSettingsTab from './api-settings/CredentialsSettingsTab';
import GitSettingsTab from './git-settings/GitSettingsTab';
import TmpfsCapSection from './TmpfsCapSection';
import UsersSettingsTab from './users-settings/UsersSettingsTab';

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(), copy: vi.fn(), invites: vi.fn(), users: vi.fn(), t: (key: string) => key,
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: mocks.t, i18n: { language: 'en' } }) }));
vi.mock('../../../../utils/api', () => ({
  authenticatedFetch: mocks.fetch,
  api: { auth: { listUsers: mocks.users, listInvites: mocks.invites } },
}));
vi.mock('../../../../utils/clipboard', () => ({ copyTextToClipboard: mocks.copy }));
vi.mock('../../../auth', () => ({ useAuth: () => ({ user: { id: 1, role: 'owner' } }) }));
vi.mock('../../../auth/hooks/useOidcAvailability', () => ({ useOidcAvailability: () => false }));
vi.mock('../../hooks/useGitSettings', () => ({ useGitSettings: () => ({ gitName: '', gitEmail: '' }) }));
vi.mock('../../hooks/useApiKeyStepUp', () => ({ useApiKeyStepUp: () => ({}) }));

const failure = () => Response.json({}, { status: 503 });
beforeEach(() => {
  vi.resetAllMocks();
  mocks.copy.mockResolvedValue(false);
  mocks.users.mockImplementation(async () => Response.json({ users: [] }));
});
afterEach(cleanup);

describe('settings distinguish unverified state from empty or disabled', () => {
  it('offers retry instead of announcing closed access', async () => {
    let offline = true;
    mocks.fetch.mockImplementation(async (url: string) =>
      url.endsWith('api-keys') ? Response.json({ apiKeys: [] })
        : offline ? failure() : Response.json({ enabled: false, canManage: false }));
    render(<CredentialsSettingsTab />);
    await screen.findByText('readFailure.access');
    expect(screen.queryByText('externalApi.stateOff')).toBeNull();
    offline = false;
    fireEvent.click(screen.getByText('readFailure.retry'));
    await screen.findByText('externalApi.stateOff');
  });

  it('does not claim there are no keys on malformed data', async () => {
    mocks.fetch.mockImplementation(async (url: string) =>
      url.endsWith('api-keys') ? Response.json({}) : Response.json({ enabled: true, canManage: false }));
    render(<CredentialsSettingsTab />);
    await screen.findByText('readFailure.keys');
    expect(screen.queryByText('apiKeys.empty')).toBeNull();
    mocks.fetch.mockResolvedValueOnce(Response.json({ apiKeys: [] }));
    fireEvent.click(screen.getByText('readFailure.retry'));
    await screen.findByText('apiKeys.empty');
  });

  it('retries a failed GitHub token list', async () => {
    mocks.fetch.mockResolvedValueOnce(failure()).mockResolvedValueOnce(Response.json({ credentials: [] }));
    render(<GitSettingsTab />);
    await screen.findByText('readFailure.github');
    fireEvent.click(screen.getByText('readFailure.retry'));
    await waitFor(() => expect(screen.queryByText('readFailure.github')).toBeNull());
    expect(mocks.fetch).toHaveBeenCalledTimes(2);
  });

  it('keeps members available while pending invitations are unavailable', async () => {
    mocks.invites.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(Response.json({ invites: [] }));
    render(<UsersSettingsTab />);
    await screen.findByText('readFailure.invites');
    expect(screen.queryByText('users.noPendingInvites')).toBeNull();
    expect(screen.getByText('users.empty')).toBeTruthy();
    fireEvent.click(screen.getByText('readFailure.retry'));
    await screen.findByText('users.noPendingInvites');
  });

  it('does not mark an uncopied API key as copied', async () => {
    mocks.fetch.mockResolvedValueOnce(Response.json({ apiKeys: [] }));
    const { result } = renderHook(() => useCredentialsSettings({ confirmDeleteApiKeyText: '' }));
    await act(() => result.current.copyToClipboard('example', 'new'));
    expect(result.current.copiedKey).toBeNull();
    expect(result.current.copyFailed).toBe(true);
    mocks.copy.mockResolvedValueOnce(true);
    await act(() => result.current.copyToClipboard('example', 'new'));
    expect(result.current.copiedKey).toBe('new');
    expect(result.current.copyFailed).toBe(false);
  });

  it('confirms the command copy only when the clipboard accepted it', async () => {
    mocks.fetch.mockResolvedValueOnce(Response.json({ command: 'example', mounts: [], desiredMb: null }));
    render(<TmpfsCapSection />);
    fireEvent.click(await screen.findByLabelText('tmpfsCap.copy'));
    await screen.findByText('readFailure.copy');
    expect(screen.queryByLabelText('tmpfsCap.copied')).toBeNull();
    mocks.copy.mockResolvedValueOnce(true);
    fireEvent.click(screen.getByLabelText('tmpfsCap.copy'));
    await screen.findByLabelText('tmpfsCap.copied');
    expect(screen.queryByText('readFailure.copy')).toBeNull();
  });
});

it('requires rechecking access if the switch request loses its reply', async () => {
  mocks.fetch.mockImplementation(async (url: string, options?: RequestInit) => {
    if (options?.method === 'PUT') throw new Error('lost response');
    return url.endsWith('api-keys') ? Response.json({ apiKeys: [] }) : Response.json({ enabled: false, canManage: true });
  });
  render(<CredentialsSettingsTab />);
  fireEvent.click(await screen.findByLabelText('externalApi.toggleLabel'));
  await screen.findByText('readFailure.access');
  expect(screen.queryByText('externalApi.stateOff')).toBeNull();
});
