/**
 * PeerRelayBudgetSection — T-2214: owner-only cap (USD) for one turn woken by a
 * message from another session. Loads the stored value, saves a PUT with the
 * exact contract body, stays hidden for non-owners, and shows server failures.
 *
 * RUNNER: vitest (jsdom). `NODE_ENV=test` is mandatory in this repo.
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import arSettings from '../../../../i18n/locales/ar/settings.json';

type Dict = Record<string, unknown>;
function lookup(key: string): string | undefined {
  const value = key.split('.').reduce<unknown>((node, part) => (node as Dict | undefined)?.[part], arSettings);
  return typeof value === 'string' ? value : undefined;
}
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Dict) => (lookup(key) ?? key)
      .replace(/\{\{(\w+)\}\}/g, (whole, name: string) => (opts?.[name] === undefined ? whole : String(opts[name]))),
    i18n: { language: 'ar', resolvedLanguage: 'ar' },
  }),
}));

let role = 'owner';
vi.mock('../../../auth/context/AuthContext', () => ({
  useOptionalAuth: () => ({ user: { id: 1, username: 'u', role } }),
}));

const fetchMock = vi.fn();
vi.mock('../../../../utils/api', () => ({ authenticatedFetch: (...args: unknown[]) => fetchMock(...args) }));

import PeerRelayBudgetSection from './PeerRelayBudgetSection';

const body = (turnBudgetUsd = 5) => ({ turnBudgetUsd, defaultUsd: 5, minUsd: 0.5, maxUsd: 50 });
const reply = (status: number, json: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => json });

const LABEL = 'سقف كلفة دور المراسلة بين الجلسات (دولار)';
const budgetInput = () => screen.getByLabelText(LABEL) as HTMLInputElement;
const saveButton = () => screen.getByRole('button', { name: 'حفظ' }) as HTMLButtonElement;

async function renderLoaded(value = 5) {
  fetchMock.mockResolvedValueOnce(reply(200, body(value)));
  render(<PeerRelayBudgetSection />);
  await waitFor(() => expect(budgetInput().value).toBe(String(value)));
}

beforeEach(() => { role = 'owner'; fetchMock.mockReset(); });
afterEach(cleanup);

describe('PeerRelayBudgetSection', () => {
  it('renders nothing and fetches nothing for a non-owner', () => {
    role = 'admin';
    const { container } = render(<PeerRelayBudgetSection />);
    expect(container.innerHTML).toBe('');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('loads the stored value with bounds from the response and names the default', async () => {
    await renderLoaded(7.5);
    expect(fetchMock).toHaveBeenCalledWith('/api/peer-relay/settings');
    const input = budgetInput();
    expect(input.min).toBe('0.5');
    expect(input.max).toBe('50');
    expect(input.step).toBe('0.5');
    expect(screen.getByText(/الافتراضي 5/)).toBeTruthy();
    expect(saveButton().disabled).toBe(true);
  });

  it('saves a PUT with exactly { turnBudgetUsd } and confirms', async () => {
    await renderLoaded(5);
    fireEvent.change(budgetInput(), { target: { value: '12.5' } });
    fetchMock.mockResolvedValueOnce(reply(200, body(12.5)));
    fireEvent.click(saveButton());
    await screen.findByText('حُفظ الإعداد.');
    const [url, init] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(url).toBe('/api/peer-relay/settings');
    expect(init.method).toBe('PUT');
    expect(JSON.parse(String(init.body))).toStrictEqual({ turnBudgetUsd: 12.5 });
  });

  it('blocks an out-of-range value inline without calling the server', async () => {
    await renderLoaded(5);
    fireEvent.change(budgetInput(), { target: { value: '80' } });
    expect(screen.getByRole('alert').textContent).toContain('0.5');
    expect(saveButton().disabled).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('shows an inline error when the save fails and keeps the draft', async () => {
    await renderLoaded(5);
    fireEvent.change(budgetInput(), { target: { value: '3' } });
    fetchMock.mockResolvedValueOnce(reply(500, { code: 'X' }));
    fireEvent.click(saveButton());
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toBe('تعذّر حفظ الإعداد. بقيت تعديلاتك ويمكنك إعادة الحفظ.');
    expect(budgetInput().value).toBe('3');
  });

  it('shows a retry when the load fails', async () => {
    fetchMock.mockResolvedValueOnce(reply(500, {}));
    render(<PeerRelayBudgetSection />);
    expect((await screen.findByRole('alert')).textContent).toBe('تعذّر تحميل سقف كلفة المراسلة.');
    expect(screen.getByRole('button', { name: 'إعادة المحاولة' })).toBeTruthy();
  });
});
