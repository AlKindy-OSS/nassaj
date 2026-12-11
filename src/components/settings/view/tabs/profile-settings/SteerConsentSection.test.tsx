/**
 * The personal consent is the only control over steering a member's turns;
 * there is no server-wide policy switch any more.
 */

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) => String(options?.defaultValue ?? key),
  }),
}));

const { getSteerConsent, putSteerConsent } = vi.hoisted(() => ({
  getSteerConsent: vi.fn(),
  putSteerConsent: vi.fn(),
}));
vi.mock('../../../../session-steer/sessionSteerApi', () => ({
  getSteerConsent,
  putSteerConsent,
}));

import ar from '../../../../../i18n/locales/ar/settings.json';
import en from '../../../../../i18n/locales/en/settings.json';

import SteerConsentSection from './SteerConsentSection';

afterEach(cleanup);
beforeEach(() => {
  getSteerConsent.mockReset();
  putSteerConsent.mockReset();
});

const ok = <T,>(data: T) => ({ ok: true, status: 200, data, code: null });

describe('SteerConsentSection — personal consent only', () => {
  it('is enabled and reflects the saved value', async () => {
    getSteerConsent.mockResolvedValue(ok({ allowSteerOnMyRuns: false, source: 'explicit' }));
    render(<SteerConsentSection />);

    const toggle = await waitFor(() => screen.getByRole('switch'));
    await waitFor(() => expect(toggle.hasAttribute('disabled')).toBe(false));
    expect(toggle.getAttribute('aria-checked')).toBe('false');
  });

  it('no longer carries the removed server-wide note', () => {
    expect('globallyDisabledNote' in ar.steer.consent).toBe(false);
    expect('globallyDisabledNote' in en.steer.consent).toBe(false);
  });

  it('explanation promises no approval step or next-turn delay (ADR-250)', () => {
    expect(en.steer.consent.explanation).not.toMatch(/approv|next turn/i);
    expect(ar.steer.consent.explanation).not.toMatch(/موافق|الدور التالي|دورك التالي/);
  });
});

describe('SteerConsentSection — T-2125 default on, honest saving', () => {
  it('shows one toggle, on by default with a badge, and the plain explanation', async () => {
    getSteerConsent.mockResolvedValue(ok({ allowSteerOnMyRuns: true, source: 'default' }));
    render(<SteerConsentSection />);

    const toggle = await waitFor(() => screen.getByRole('switch'));
    await waitFor(() => expect(toggle.hasAttribute('disabled')).toBe(false));
    expect(screen.getAllByRole('switch')).toHaveLength(1);
    expect(toggle.getAttribute('aria-label')).toBe('Allow others to steer my running turns');
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    expect(screen.getByText(/^Default$/)).not.toBeNull();
    const explanation = screen.getByText(/Project members can send Claude a note/);
    expect(explanation.textContent).toMatch(/exactly as on your own message/);
    expect(explanation.textContent).toMatch(/under your turn's permission mode/);
    expect(explanation.textContent).toMatch(/in your name and on your subscription/);
    expect(explanation.textContent).toMatch(/takes effect immediately/);
  });

  it('the locales carry the owner-approved explanation in both languages', () => {
    expect(ar.steer.consent.explanation).toBe('يستطيع أعضاء المشروع إرسال ملاحظة لكلود أثناء عمله على دورك، '
      + 'فيعمل بها كما يعمل برسالتك أنت تماماً، بوضع الأذونات المختار لدورك، وباسمك وعلى اشتراكك. '
      + 'وإذا أطفأت هذا الخيار توقّف السماح فوراً.');
    expect(en.steer.consent.explanation).toMatch(/^Project members can send Claude a note while it works on your turn\./);
    expect(ar.steer.consent.toggleLabel).toBe('السماح للآخرين بتوجيه أدواري الجارية');
    for (const stale of ['toggleDescription', 'billingNote', 'appliesNextTurn']) {
      expect(stale in ar.steer.consent).toBe(false);
      expect(stale in en.steer.consent).toBe(false);
    }
  });

  it('a failed load shows an error and keeps the toggle locked instead of guessing a value', async () => {
    getSteerConsent.mockResolvedValue({ ok: false, status: 500, data: null, code: null });
    render(<SteerConsentSection />);
    const alert = await waitFor(() => screen.getByRole('alert'));
    expect(alert.textContent).toMatch(/500/);
    expect(screen.getByRole('switch').hasAttribute('disabled')).toBe(true);
  });

  it('a failed save shows an error with the status and reverts the toggle', async () => {
    getSteerConsent.mockResolvedValue(ok({ allowSteerOnMyRuns: true, source: 'default' }));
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
