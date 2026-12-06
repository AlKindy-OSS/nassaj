/**
 * T-2126 stage 2 (ADR-237 D1) — the system steering switch is on/off; the
 * ADR-235 `per_user` option is gone (the server reads a stored per_user as on).
 */

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) => String(options?.defaultValue ?? key),
  }),
}));

const { getSteerPolicy, putSteerPolicy } = vi.hoisted(() => ({
  getSteerPolicy: vi.fn(),
  putSteerPolicy: vi.fn(),
}));
vi.mock('../../../session-steer/sessionSteerApi', () => ({ getSteerPolicy, putSteerPolicy }));

import ar from '../../../../i18n/locales/ar/settings.json';
import en from '../../../../i18n/locales/en/settings.json';

import SteerPolicySection from './SteerPolicySection';

const ok = <T,>(data: T) => ({ ok: true, status: 200, data, code: null });

afterEach(cleanup);
beforeEach(() => {
  getSteerPolicy.mockReset();
  putSteerPolicy.mockReset();
});

async function loadedSelect(): Promise<HTMLSelectElement> {
  const select = await waitFor(() => screen.getByRole('combobox') as HTMLSelectElement);
  await waitFor(() => expect(select.disabled).toBe(false));
  return select;
}

describe('SteerPolicySection — on/off', () => {
  it('offers exactly on and off, with the per-member hint', async () => {
    getSteerPolicy.mockResolvedValue(ok({ mode: 'on' }));
    render(<SteerPolicySection />);
    const select = await loadedSelect();
    expect([...select.options].map((o) => o.value)).toEqual(['on', 'off']);
    expect(select.value).toBe('on');
    expect(select.getAttribute('aria-label')).toBe('Mode');
    expect(screen.getByText(/each member can turn it off for themselves in Settings → Profile/)).not.toBeNull();
  });

  it('a legacy per_user value from an older server shows as on', async () => {
    getSteerPolicy.mockResolvedValue(ok({ mode: 'per_user' }));
    render(<SteerPolicySection />);
    expect((await loadedSelect()).value).toBe('on');
  });

  it('saves the chosen mode and reverts on failure', async () => {
    getSteerPolicy.mockResolvedValue(ok({ mode: 'on' }));
    putSteerPolicy.mockResolvedValue({ ok: false, status: 403, data: null, code: null });
    render(<SteerPolicySection />);
    const select = await loadedSelect();
    fireEvent.change(select, { target: { value: 'off' } });
    expect(putSteerPolicy).toHaveBeenCalledWith({ mode: 'off' });
    await waitFor(() => expect((screen.getByRole('combobox') as HTMLSelectElement).value).toBe('on'));
  });

  it('the locales name the two modes plainly and drop the per-user wording', () => {
    expect(ar.systemSettings.steer.modeOn).toBe('مفعّل');
    expect(ar.systemSettings.steer.modeOff).toBe('معطّل');
    expect(en.systemSettings.steer.modeOn).toBe('On');
    expect(en.systemSettings.steer.modeOff).toBe('Off');
    for (const stale of ['modePerUser', 'perUserHint']) {
      expect(stale in ar.systemSettings.steer).toBe(false);
      expect(stale in en.systemSettings.steer).toBe(false);
    }
  });
});
