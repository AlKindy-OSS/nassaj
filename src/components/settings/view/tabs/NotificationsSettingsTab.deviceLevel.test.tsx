/**
 * T-2202 — the per-device push level row. Hidden until this browser is
 * subscribed and the server has answered with its level; choosing another level
 * PUTs it for this device's endpoint, and a refusal reverts the choice.
 * RUNNER: vitest (jsdom).
 */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import ar from '../../../../i18n/locales/ar/settings.json';
import en from '../../../../i18n/locales/en/settings.json';

import NotificationsSettingsTab from './NotificationsSettingsTab';

const lookup = (bundle: unknown, key: string): string | undefined => key.split('.')
  .reduce<unknown>((node, part) => (node && typeof node === 'object' ? (node as Record<string, unknown>)[part] : undefined), bundle) as
  string | undefined;

const fetchMock = vi.fn();
vi.mock('../../../../utils/api', () => ({
  authenticatedFetch: (...args: unknown[]) => fetchMock(...args),
}));

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => lookup(en, key) ?? (opts?.defaultValue as string) ?? key,
    i18n: { language: 'en' },
  }),
}));

const ENDPOINT = 'https://push.example/this-browser';
const json = (status: number, body: unknown) => ({ ok: status < 400, status, json: async () => body });

const preferences = {
  channels: { inApp: false, webPush: true, sound: true },
  events: { actionRequired: true, stop: true, error: true },
};

function renderTab(isPushSubscribed: boolean) {
  return render(
    <NotificationsSettingsTab
      notificationPreferences={preferences}
      onNotificationPreferencesChange={() => {}}
      pushPermission="granted"
      isPushSubscribed={isPushSubscribed}
      isPushLoading={false}
      pushError={null}
      onRetryPush={() => {}}
      onEnablePush={() => {}}
      onDisablePush={() => {}}
    />,
  );
}

beforeEach(() => {
  fetchMock.mockReset();
  Object.defineProperty(navigator, 'serviceWorker', {
    configurable: true,
    value: { ready: Promise.resolve({ pushManager: { getSubscription: async () => ({ endpoint: ENDPOINT }) } }) },
  });
});
afterEach(cleanup);

describe('per-device push level row', () => {
  it('is absent while this browser is not subscribed', async () => {
    renderTab(false);
    await act(async () => {});
    expect(screen.queryByRole('radiogroup', { name: en.notifications.deviceLevel.title })).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('shows the stored level and saves a new one for this endpoint', async () => {
    fetchMock.mockResolvedValueOnce(json(200, { level: 'all' }))
      .mockResolvedValueOnce(json(200, { level: 'important' }));
    renderTab(true);
    const group = await screen.findByRole('radiogroup', { name: en.notifications.deviceLevel.title });
    expect(screen.getByRole('radio', { name: 'All' }).getAttribute('aria-checked')).toBe('true');
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ endpoint: ENDPOINT });

    await act(async () => { fireEvent.click(screen.getByRole('radio', { name: 'Important only' })); });
    const [url, init] = fetchMock.mock.calls[1];
    expect(url).toBe('/api/settings/push/device-level');
    expect(init.method).toBe('PUT');
    expect(JSON.parse(init.body)).toEqual({ endpoint: ENDPOINT, level: 'important' });
    expect(group.querySelector('[aria-checked="true"]')?.textContent).toBe('Important only');
  });

  it('reverts when the server refuses', async () => {
    fetchMock.mockResolvedValueOnce(json(200, { level: 'all' })).mockResolvedValueOnce(json(404, {}));
    renderTab(true);
    await screen.findByRole('radiogroup', { name: en.notifications.deviceLevel.title });
    await act(async () => { fireEvent.click(screen.getByRole('radio', { name: 'Nothing' })); });
    expect(screen.getByRole('radio', { name: 'All' }).getAttribute('aria-checked')).toBe('true');
  });

  it('has Arabic strings for every level', () => {
    for (const level of ['all', 'important', 'none']) {
      expect(lookup(ar, `notifications.deviceLevel.levels.${level}`)).toBeTruthy();
    }
    expect(lookup(ar, 'notifications.deviceLevel.title')).toBeTruthy();
    expect(lookup(ar, 'notifications.deviceLevel.description')).toBeTruthy();
  });
});
