/**
 * T-1904 e2e (bug 4) — when the server-wide steer policy is `off`, the
 * personal consent toggle must show disabled with an explicit note instead
 * of silently rendering "on" with no hint that it has no effect.
 */

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) => String(options?.defaultValue ?? key),
  }),
}));

const { getSteerConsent, getSteerPolicy, putSteerConsent } = vi.hoisted(() => ({
  getSteerConsent: vi.fn(),
  getSteerPolicy: vi.fn(),
  putSteerConsent: vi.fn(),
}));
vi.mock('../../../../session-steer/sessionSteerApi', () => ({
  getSteerConsent,
  getSteerPolicy,
  putSteerConsent,
}));

import ar from '../../../../../i18n/locales/ar/settings.json';
import en from '../../../../../i18n/locales/en/settings.json';

import SteerConsentSection from './SteerConsentSection';

afterEach(cleanup);
beforeEach(() => {
  getSteerConsent.mockReset();
  getSteerPolicy.mockReset();
  putSteerConsent.mockReset();
});

const ok = <T,>(data: T) => ({ ok: true, status: 200, data, code: null });

describe('SteerConsentSection — global policy off', () => {
  it('is enabled and reflects the saved value when the global policy is on', async () => {
    getSteerConsent.mockResolvedValue(ok({ allowSteerOnMyRuns: true, source: 'explicit' }));
    getSteerPolicy.mockResolvedValue(ok({ mode: 'on' }));
    render(<SteerConsentSection />);

    const toggle = await waitFor(() => screen.getByRole('switch'));
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    expect(toggle.hasAttribute('disabled')).toBe(false);
    expect(screen.queryByText(/owner\/admin turned this feature off/i)).toBeNull();
  });

  it('shows disabled and a note when the global policy is off, even if consent was on', async () => {
    getSteerConsent.mockResolvedValue(ok({ allowSteerOnMyRuns: true, source: 'explicit' }));
    getSteerPolicy.mockResolvedValue(ok({ mode: 'off' }));
    render(<SteerConsentSection />);

    await waitFor(() => expect(screen.getByText(/owner\/admin turned this feature off/i)).not.toBeNull());
    const toggle = screen.getByRole('switch');
    expect(toggle.hasAttribute('disabled')).toBe(true);
    expect(toggle.getAttribute('aria-checked')).toBe('false');
  });
});

describe('SteerConsentSection — T-2125 default on, honest saving', () => {
  it('shows one toggle, on by default with a badge, and the plain explanation', async () => {
    getSteerConsent.mockResolvedValue(ok({ allowSteerOnMyRuns: true, source: 'default' }));
    getSteerPolicy.mockResolvedValue(ok({ mode: 'on' }));
    render(<SteerConsentSection />);

    const toggle = await waitFor(() => screen.getByRole('switch'));
    await waitFor(() => expect(toggle.hasAttribute('disabled')).toBe(false));
    expect(screen.getAllByRole('switch')).toHaveLength(1);
    expect(toggle.getAttribute('aria-label')).toBe('Allow others to steer my running turns');
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    expect(screen.getByText(/^Default$/)).not.toBeNull();
    const explanation = screen.getByText(/Project members can send Claude a note/);
    expect(explanation.textContent).toMatch(/Reading and searching happen right away/);
    expect(explanation.textContent).toMatch(/waits for your approval/);
    expect(explanation.textContent).toMatch(/in your name and on your subscription/);
    expect(explanation.textContent).toMatch(/from your next turn/);
  });

  it('the locales carry the owner-approved explanation in both languages', () => {
    expect(ar.steer.consent.explanation).toBe('يستطيع أعضاء المشروع إرسال ملاحظة لكلود أثناء عمله على دورك. '
      + 'القراءة والبحث تتمّ مباشرة، وأي تغيير (تعديل ملف، تشغيل أمر، موصل) ينتظر موافقتك أنت. '
      + 'يعمل ذلك باسمك وعلى اشتراكك. يسري من دورك التالي.');
    expect(en.steer.consent.explanation).toMatch(/^Project members can send Claude a note while it works on your turn\./);
    expect(ar.steer.consent.toggleLabel).toBe('السماح للآخرين بتوجيه أدواري الجارية');
    for (const stale of ['toggleDescription', 'billingNote', 'appliesNextTurn']) {
      expect(stale in ar.steer.consent).toBe(false);
      expect(stale in en.steer.consent).toBe(false);
    }
  });

  it('a failed load shows an error and keeps the toggle locked instead of guessing a value', async () => {
    getSteerConsent.mockResolvedValue({ ok: false, status: 500, data: null, code: null });
    getSteerPolicy.mockResolvedValue(ok({ mode: 'on' }));
    render(<SteerConsentSection />);
    const alert = await waitFor(() => screen.getByRole('alert'));
    expect(alert.textContent).toMatch(/500/);
    expect(screen.getByRole('switch').hasAttribute('disabled')).toBe(true);
  });

  it('a failed save shows an error with the status and reverts the toggle', async () => {
    getSteerConsent.mockResolvedValue(ok({ allowSteerOnMyRuns: true, source: 'default' }));
    getSteerPolicy.mockResolvedValue(ok({ mode: 'on' }));
    putSteerConsent.mockResolvedValue({ ok: false, status: 429, data: null, code: 'SESSION_STEER_SETTINGS_RATE_LIMITED' });
    render(<SteerConsentSection />);
    const toggle = await waitFor(() => screen.getByRole('switch'));
    await waitFor(() => expect(toggle.hasAttribute('disabled')).toBe(false));

    fireEvent.click(toggle);

    const alert = await waitFor(() => screen.getByRole('alert'));
    expect(alert.textContent).toMatch(/429/);
    await waitFor(() => expect(screen.getByRole('switch').getAttribute('aria-checked')).toBe('true'));
    expect(screen.getByRole('switch').hasAttribute('disabled')).toBe(false);
  });

  it('a thrown save error also reverts and unlocks the toggle', async () => {
    getSteerConsent.mockResolvedValue(ok({ allowSteerOnMyRuns: true, source: 'default' }));
    getSteerPolicy.mockResolvedValue(ok({ mode: 'on' }));
    putSteerConsent.mockRejectedValue(new Error('network down'));
    render(<SteerConsentSection />);
    const toggle = await waitFor(() => screen.getByRole('switch'));
    await waitFor(() => expect(toggle.hasAttribute('disabled')).toBe(false));

    fireEvent.click(toggle);

    await waitFor(() => expect(screen.getByRole('alert')).not.toBeNull());
    expect(screen.getByRole('switch').getAttribute('aria-checked')).toBe('true');
    expect(screen.getByRole('switch').hasAttribute('disabled')).toBe(false);
  });

  it('a successful save drops the default badge', async () => {
    getSteerConsent.mockResolvedValue(ok({ allowSteerOnMyRuns: true, source: 'default' }));
    getSteerPolicy.mockResolvedValue(ok({ mode: 'on' }));
    putSteerConsent.mockResolvedValue(ok({ allowSteerOnMyRuns: false, source: 'explicit' }));
    render(<SteerConsentSection />);
    const toggle = await waitFor(() => screen.getByRole('switch'));
    await waitFor(() => expect(toggle.hasAttribute('disabled')).toBe(false));

    fireEvent.click(toggle);

    await waitFor(() => expect(screen.getByRole('switch').getAttribute('aria-checked')).toBe('false'));
    expect(screen.queryByText(/^Default$/)).toBeNull();
    expect(putSteerConsent).toHaveBeenCalledWith({ allowSteerOnMyRuns: false });
  });
});
