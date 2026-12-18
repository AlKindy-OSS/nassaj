/**
 * ADR-259 D8 (F6): removing a member removes their stars. The confirmation names
 * how many conversations only that member's stars keep past the retention
 * period, and the delete carries `acknowledgeStarExpiry` only when it did.
 */
// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => (opts && 'count' in opts ? `${key}:${String(opts.count)}` : key),
    i18n: { language: 'en' },
  }),
}));

vi.mock('../../../../auth', () => ({ useAuth: () => ({ user: { id: 1, role: 'owner' } }) }));
vi.mock('../../../../auth/hooks/useOidcAvailability', () => ({ useOidcAvailability: () => false }));

const admin = vi.hoisted(() => ({
  deleteUser: vi.fn(),
  removalPreview: vi.fn(),
}));

vi.mock('../../../hooks/useUsersAdmin', () => ({
  useUsersAdmin: () => ({
    users: [{ id: 2, username: 'alice', role: 'user', status: 'active', created_at: '2026-01-01T00:00:00Z' }],
    invites: [],
    isLoading: false,
    loadError: null,
    invitesError: null,
    refresh: vi.fn(),
    updateRole: vi.fn(),
    updateStatus: vi.fn(),
    createInvite: vi.fn(),
    revokeInvite: vi.fn(),
    resetPassword: vi.fn(),
    unlinkSsoIdentity: vi.fn(),
    unlinkOwnSsoIdentity: vi.fn(),
    ...admin,
  }),
}));

import UsersSettingsTab from './UsersSettingsTab';

beforeEach(() => {
  vi.clearAllMocks();
  admin.deleteUser.mockResolvedValue({ success: true });
});

afterEach(cleanup);

async function openConfirmation() {
  render(<UsersSettingsTab />);
  fireEvent.click(screen.getByRole('button', { name: 'users.rowActions' }));
  await act(async () => {
    fireEvent.click(screen.getByRole('menuitem', { name: 'users.deleteUser' }));
  });
}

function confirmButton() {
  return screen.getAllByRole('button', { name: 'users.deleteUser' }).at(-1)!;
}

describe('member removal and expiring stars', () => {
  it('names the count and acknowledges it on delete', async () => {
    admin.removalPreview.mockResolvedValue(2);
    await openConfirmation();

    expect(admin.removalPreview).toHaveBeenCalledWith(2);
    expect(await screen.findByText('users.removalStarsExpire:2')).toBeTruthy();
    await act(async () => { fireEvent.click(confirmButton()); });
    expect(admin.deleteUser).toHaveBeenCalledWith(2, { acknowledgeStarExpiry: true });
  });

  it('shows no line and sends no acknowledgement when nothing would expire', async () => {
    admin.removalPreview.mockResolvedValue(0);
    await openConfirmation();

    expect(screen.queryByText(/users.removalStarsExpire/)).toBeNull();
    await act(async () => { fireEvent.click(confirmButton()); });
    expect(admin.deleteUser).toHaveBeenCalledWith(2, { acknowledgeStarExpiry: false });
  });

  it('keeps the confirmation open with the fresh count when the server refuses', async () => {
    admin.removalPreview.mockResolvedValueOnce(0).mockResolvedValueOnce(3);
    admin.deleteUser.mockResolvedValueOnce({ success: false, error: 'raw server text', code: 'MEMBER_STARS_WOULD_EXPIRE' });
    await openConfirmation();

    await act(async () => { fireEvent.click(confirmButton()); });
    expect(await screen.findByText('users.removalStarsExpire:3')).toBeTruthy();
    expect(screen.queryByText('raw server text')).toBeNull();
    await act(async () => { fireEvent.click(confirmButton()); });
    expect(admin.deleteUser).toHaveBeenLastCalledWith(2, { acknowledgeStarExpiry: true });
  });

  it('an unreadable count leaves the decision to the server, which refuses unacknowledged expiry', async () => {
    admin.removalPreview.mockResolvedValue(null);
    await openConfirmation();

    await act(async () => { fireEvent.click(confirmButton()); });
    expect(admin.deleteUser).toHaveBeenCalledWith(2, { acknowledgeStarExpiry: false });
  });

  it('shows the count the 409 itself carries, so an unreadable preview cannot block the removal', async () => {
    admin.removalPreview.mockResolvedValue(null);
    admin.deleteUser.mockResolvedValueOnce({
      success: false, error: 'raw server text', code: 'MEMBER_STARS_WOULD_EXPIRE', keptOnlyByStar: 4,
    });
    await openConfirmation();

    await act(async () => { fireEvent.click(confirmButton()); });
    expect(await screen.findByText('users.removalStarsExpire:4')).toBeTruthy();
    await act(async () => { fireEvent.click(confirmButton()); });
    expect(admin.deleteUser).toHaveBeenLastCalledWith(2, { acknowledgeStarExpiry: true });
  });

  it('does not offer a delete it cannot qualify while the count is loading', async () => {
    admin.removalPreview.mockReturnValue(new Promise(() => undefined));
    await openConfirmation();

    expect((confirmButton() as HTMLButtonElement).disabled).toBe(true);
  });
});
