/**
 * CodexTransportSection.test.tsx — B-2038 stage 3: the owner's Codex transport
 * switch in the System tab (owner 2026-12-17: on by default).
 *
 *  - owner only; one switch, on = App Server (marked as the default);
 *  - turning it off sends `{ transport: 'sdk' }`, on sends `{ transport: 'app-server' }`;
 *  - a refused save is shown in words; a failed read offers a retry;
 *  - every key it uses exists in Arabic and English.
 *
 * RUNNER: NODE_ENV=test npx vitest run --configLoader runner <this file>
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import arSettings from '../../../../i18n/locales/ar/settings.json';
import enSettings from '../../../../i18n/locales/en/settings.json';

const { fetchMock, role } = vi.hoisted(() => ({ fetchMock: vi.fn(), role: { current: 'owner' } }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));
vi.mock('../../../../utils/api', () => ({
  authenticatedFetch: (...args: unknown[]) => fetchMock(...args),
}));
vi.mock('../../../auth', () => ({
  useAuth: () => ({ user: { id: 1, role: role.current } }),
}));

import CodexTransportSection from './CodexTransportSection';

const json = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
const ON = { transport: 'app-server', default: 'app-server', isDefault: true };
const OFF = { transport: 'sdk', default: 'app-server', isDefault: false };

function serve(get: unknown, put?: { status: number; body: unknown }) {
  fetchMock.mockImplementation(async (_url: string, init?: { method?: string }) => (
    init?.method === 'PUT' ? json(put?.status ?? 200, put?.body ?? {}) : json(200, get)));
}
const putBodies = () => fetchMock.mock.calls
  .filter(([, init]) => (init as { method?: string } | undefined)?.method === 'PUT')
  .map(([, init]) => JSON.parse((init as { body: string }).body));

beforeEach(() => { role.current = 'owner'; fetchMock.mockReset(); });
afterEach(cleanup);

describe('CodexTransportSection', () => {
  it('renders nothing for a non-owner', () => {
    role.current = 'admin';
    const { container } = render(<CodexTransportSection />);
    expect(container.innerHTML).toBe('');
  });

  it('shows the switch on, marked as the default, and turns it off', async () => {
    serve(ON, { status: 200, body: OFF });
    render(<CodexTransportSection />);
    const toggle = await screen.findByRole('switch', { name: 'codexTransport.toggleLabel' });
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    expect(screen.getByText('codexTransport.isDefault')).toBeTruthy();
    expect(screen.getByText('codexTransport.state.on')).toBeTruthy();
    fireEvent.click(toggle);
    await waitFor(() => expect(screen.getByRole('switch').getAttribute('aria-checked')).toBe('false'));
    expect(putBodies()).toEqual([{ transport: 'sdk' }]);
    expect(screen.getByText('codexTransport.state.off')).toBeTruthy();
    expect(screen.queryByText('codexTransport.isDefault')).toBeNull();
  });

  it('turning it on again sends app-server', async () => {
    serve(OFF, { status: 200, body: ON });
    render(<CodexTransportSection />);
    fireEvent.click(await screen.findByRole('switch'));
    await waitFor(() => expect(putBodies()).toEqual([{ transport: 'app-server' }]));
  });

  it('a refused save is shown in words and the switch keeps its state', async () => {
    serve(ON, { status: 403, body: { code: 'forbidden' } });
    render(<CodexTransportSection />);
    fireEvent.click(await screen.findByRole('switch'));
    expect(await screen.findByText('codexTransport.errors.forbidden')).toBeTruthy();
    expect(screen.getByRole('switch').getAttribute('aria-checked')).toBe('true');
  });

  it('a failed read offers a retry', async () => {
    fetchMock.mockResolvedValueOnce(json(503, {}));
    render(<CodexTransportSection />);
    expect(await screen.findByText('codexTransport.errors.loadFailed')).toBeTruthy();
    serve(ON);
    fireEvent.click(screen.getByText('codexTransport.retry'));
    expect(await screen.findByRole('switch')).toBeTruthy();
  });

  it('every key it uses exists in Arabic and English', () => {
    const keys = ['title', 'description', 'toggleLabel', 'isDefault', 'state.on', 'state.off', 'note', 'loading', 'retry',
      'errors.loadFailed', 'errors.saveFailed', 'errors.forbidden', 'errors.rateLimited'];
    for (const locale of [arSettings, enSettings]) {
      const block = (locale as Record<string, any>).codexTransport;
      for (const key of keys) expect(key.split('.').reduce((node, part) => node?.[part], block), key).toBeTypeOf('string');
    }
  });
});
