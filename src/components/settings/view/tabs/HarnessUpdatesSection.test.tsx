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

vi.mock('../../../auth', () => ({ useAuth: () => ({ user: { role, id: 4 } }) }));
vi.mock('./PeerRelayBudgetSection', () => ({ default: () => null }));
vi.mock('./TmpfsCapSection', () => ({ default: () => null }));
vi.mock('./StoragePolicySection', () => ({ default: () => null }));
vi.mock('./ModelRedactionSection', () => ({ default: () => null }));
vi.mock('./PermissionFencesSection', () => ({ default: () => null }));
vi.mock('./HarnessAvailabilitySection', () => ({ default: () => null }));
// B-2038: the Codex transport section fetches its own setting; it is tested on its own.
vi.mock('./CodexTransportSection', () => ({ default: () => null }));

vi.mock('./PrestageSettingsSection', () => ({ default: () => <div>نسّاج</div> }));
import SystemSettingsTab from './SystemSettingsTab';

const version = (provider: string, extra = {}) => ({
  provider, installedVersion: '1.0.0', latestVersion: '2.0.0', upToDate: false, updatable: true,
  state: 'updatable', reason: 'update-available', updating: false, checkedAt: '2026-12-16T15:00:00Z', ...extra,
});
const versions = [
  version('claude'), version('codex'), version('opencode', { upToDate: true, latestVersion: '1.0.0' }),
  version('antigravity', { latestVersion: null, upToDate: null, reason: 'no-latest-probe' }),
  version('dsh', { installedVersion: null, state: 'no-cli', reason: 'not-installed' }),
  version('cursor'),
];
const result = (requestId: string) => ({
  batchId: 'batch1', requestId, status: 'finished', rows: [
    { provider: 'claude', status: 'updated' }, { provider: 'codex', status: 'failed', reason: 'failed', retryable: true },
    { provider: 'opencode', status: 'unchanged' }, { provider: 'antigravity', status: 'confirmation_required' },
    { provider: 'dsh', status: 'skipped', reason: 'missing' },
  ],
});
const reply = (data: unknown) => ({ ok: true, status: 200, json: async () => data });
const calls = () => fetchMock.mock.calls.filter(([, opts]) => opts?.method === 'POST');
const all = () => screen.findByRole('button', { name: 'تحديث الكل (3)' }, { timeout: 350 });
let current: unknown = null;
beforeEach(() => {
  sessionStorage.clear();
  current = null; role = 'owner';
  fetchMock.mockReset().mockImplementation(async (url: string, init?: RequestInit) => {
    if (url.endsWith('/codex/version-status')) return reply(version('codex'));
    if (url.endsWith('/codex/update')) return { ...reply({}), status: 403, ok: false };
    if (url.endsWith('/version-status')) return reply(versions);
    if (url.endsWith('/current')) return reply(current);
    if (init?.method === 'POST') {
      current = result(JSON.parse(String(init.body)).requestId);
      return reply(current);
    }
    throw new Error(url);
  });
});
afterEach(cleanup);

describe('System owner updates', () => {
  it.each(['2.0.0', '3.0.0'])('uses the DSH lock as a reference when installed at %s', async installedVersion => {
    const dsh = version('dsh', { installedVersion, upToDate: true, reason: null });
    fetchMock.mockImplementation(async (url: string) => reply(url.endsWith('/current') ? null
      : url.endsWith('/dsh/version-status') ? dsh : [dsh]));
    render(<SystemSettingsTab />);
    expect(await screen.findByText('إصدار القفل')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'تحديث الكل (1)' }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: /خيارات التحديث.*DeepSeek Harness/ }));
    expect(await screen.findByRole('button', { name: 'تحديث' })).toBeTruthy();
    expect(screen.queryByText(arSettings.harnessVersion.current)).toBeNull();
    expect(screen.queryByText(/^→/)).toBeNull();
  });
  it('opens recovery actions even when the installed version cannot be read', async () => {
    const broken = version('codex', { installedVersion: null, state: 'unknown', updatable: false, reason: 'recovery_failed' });
    fetchMock.mockImplementation(async (url: string) => reply(url.endsWith('/current') ? null
      : url.endsWith('/codex/version-status') ? broken : [broken]));
    render(<SystemSettingsTab />);
    fireEvent.click(await screen.findByRole('button', { name: /خيارات التحديث.*Codex/ }));
    expect(await screen.findByRole('button', { name: arSettings.harnessVersion.recovery.retry })).toBeTruthy();
    expect(calls()).toHaveLength(0);
  });
  it('does not fetch or render for non-owners', () => {
    role = 'admin';
    const { container } = render(<SystemSettingsTab />);
    expect(container.textContent).toBe('');
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it('lists only active harnesses, starts once and retries only failed jobs by batch id', async () => {
    render(<SystemSettingsTab />);
    const action = await all();
    expect(screen.queryByText('Cursor')).toBeNull();
    expect(screen.getByText('DeepSeek Harness')).toBeTruthy();
    expect(calls()).toHaveLength(0);
    fireEvent.click(action);
    const retry = await screen.findByRole('button', { name: 'إعادة محاولة الفاشل فقط' });
    expect(calls()).toHaveLength(1);
    expect(calls()[0][0]).toBe('/api/providers/update-batches');
    expect(JSON.parse(calls()[0][1].body)).toEqual({ requestId: expect.any(String) });
    expect(screen.getByText('مراجعة التأكيد')).toBeTruthy();
    fireEvent.click(retry);
    await waitFor(() => expect(calls()).toHaveLength(2));
    expect(JSON.parse(calls()[1][1].body)).toEqual({ requestId: expect.any(String), retryOf: 'batch1' });
  });
  it('restores monitoring, blocks overlap and never replays a lost batch on reload', async () => {
    current = { ...result('r1'), status: 'running', rows: [{ provider: 'codex', status: 'running' }] };
    const view = render(<SystemSettingsTab />);
    expect((await all() as HTMLButtonElement).disabled).toBe(true);
    view.unmount();
    current = null;
    render(<SystemSettingsTab />);
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(calls()).toHaveLength(0);
  });
  it('routes one update through the individual owner flow and never through the batch', async () => {
    render(<SystemSettingsTab />);
    const group = await all() as HTMLButtonElement;
    fireEvent.click(screen.getByRole('button', { name: /خيارات التحديث.*Codex/ }));
    expect(group.disabled).toBe(true);
    fireEvent.click(await screen.findByRole('button', { name: 'تحديث' }));
    await waitFor(() => expect(calls()).toHaveLength(1));
    expect(calls()[0][0]).toBe('/api/providers/codex/update');
    expect(JSON.parse(calls()[0][1].body)).toEqual({});
    expect(await screen.findByRole('alert')).toBeTruthy();
  });
  it('checks without replaying after losing the POST receipt', async () => {
    render(<SystemSettingsTab />);
    const button = await all() as HTMLButtonElement;
    fetchMock.mockRejectedValueOnce(new Error('offline'));
    fireEvent.click(button);
    expect(await screen.findByRole('alert')).toBeTruthy();
    const request = JSON.parse(calls()[0][1].body);
    current = result(request.requestId);
    fireEvent.click(screen.getByRole('button', { name: 'إعادة التحقق' }));
    expect(await screen.findByRole('button', { name: 'إعادة محاولة الفاشل فقط' })).toBeTruthy();
    expect(calls()).toHaveLength(1);
  });
  it('does not interpret an inaccessible batch as ready', async () => {
    fetchMock.mockRejectedValue(new Error('offline'));
    render(<SystemSettingsTab />);
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(calls()).toHaveLength(0);
  });
});
