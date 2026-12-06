/**
 * T-2146 — the self-service password form offers «also revoke all my API
 * keys», ticked by default. Its state is sent as `revokeApiKeys`, and a
 * positive `revokedApiKeys` count adds one line under the success message.
 */

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) => (
      options && 'count' in options ? `${key}:${String(options.count)}` : key
    ),
  }),
}));

const changePassword = vi.hoisted(() => vi.fn());
vi.mock('../../../../auth', () => ({
  useAuth: () => ({ user: { username: 'me' }, changeUsername: vi.fn(), changePassword }),
}));
vi.mock('./AvatarIdentitySection', () => ({ default: () => null }));
vi.mock('./PasskeysSection', () => ({ default: () => null }));
vi.mock('./SsoSelfLinkSection', () => ({ default: () => null }));
vi.mock('./SteerConsentSection', () => ({ default: () => null }));
vi.mock('./OutboxCleanupSection', () => ({ default: () => null }));
vi.mock('../../../../session-sharing/MySharesPanel', () => ({ default: () => null }));

import ar from '../../../../../i18n/locales/ar/settings.json';
import en from '../../../../../i18n/locales/en/settings.json';

import ProfileSettingsTab from './ProfileSettingsTab';

afterEach(() => { cleanup(); changePassword.mockReset(); });

function fillAndSubmit() {
  fireEvent.change(screen.getByLabelText('profile.password.currentLabel'), { target: { value: 'old-password' } });
  fireEvent.change(screen.getByLabelText('profile.password.newLabel'), { target: { value: 'new-long-password' } });
  fireEvent.change(screen.getByLabelText('profile.password.confirmLabel'), { target: { value: 'new-long-password' } });
  fireEvent.click(screen.getByRole('button', { name: 'profile.password.save', hidden: true }));
}

const checkbox = () => screen.getByRole('checkbox', {
  name: 'profile.password.revokeApiKeys.label', hidden: true,
}) as HTMLInputElement;

describe('ProfileSettingsTab — revoke API keys on password change (T-2146)', () => {
  it('is ticked by default, described by its helper line, and sends revokeApiKeys: true', async () => {
    changePassword.mockResolvedValue({ success: true, revokedApiKeys: 3 });
    render(<ProfileSettingsTab />);

    const box = checkbox();
    expect(box.checked).toBe(true);
    const describedBy = box.getAttribute('aria-describedby');
    expect(describedBy).toBeTruthy();
    expect(document.getElementById(describedBy!)?.textContent).toBe('profile.password.revokeApiKeys.hint');

    fillAndSubmit();
    await waitFor(() => expect(changePassword).toHaveBeenCalledWith('old-password', 'new-long-password', true));
    expect(await screen.findByText('profile.password.success')).toBeTruthy();
    expect(screen.getByText('profile.password.revokeApiKeys.revoked:3')).toBeTruthy();
  });

  it('sends revokeApiKeys: false when unticked and shows no extra line for zero', async () => {
    changePassword.mockResolvedValue({ success: true, revokedApiKeys: 0 });
    render(<ProfileSettingsTab />);

    fireEvent.click(checkbox());
    expect(checkbox().checked).toBe(false);
    fillAndSubmit();
    await waitFor(() => expect(changePassword).toHaveBeenCalledWith('old-password', 'new-long-password', false));
    expect(await screen.findByText('profile.password.success')).toBeTruthy();
    expect(screen.queryByText(/profile\.password\.revokeApiKeys\.revoked/)).toBeNull();
  });

  it('has ar and en strings for every new key', () => {
    for (const locale of [ar, en]) {
      const keys = (locale as { profile: { password: { revokeApiKeys: Record<string, string> } } })
        .profile.password.revokeApiKeys;
      expect(keys.label).toBeTruthy();
      expect(keys.hint).toBeTruthy();
      expect(keys.revoked_one).toBeTruthy();
      expect(keys.revoked_other).toContain('{{count}}');
    }
  });
});
