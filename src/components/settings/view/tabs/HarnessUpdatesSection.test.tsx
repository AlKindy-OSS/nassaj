import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { offersFor } from '../../../../hooks/__fixtures__/harnessInstallOffers';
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
/** The offers of this computer; null = the request fails. */
let offers: unknown = null;
vi.mock('../../../../utils/api', () => ({
  authenticatedFetch: async (url: string, ...rest: unknown[]) => (url.endsWith('/install-offers')
    ? { ok: Boolean(offers), status: offers ? 200 : 500, json: async () => offers }
    : fetchMock(url, ...rest)),
}));

vi.mock('../../../auth', () => ({ useAuth: () => ({ user: { role, id: 4 } }) }));
vi.mock('./PeerRelayBudgetSection', () => ({ default: () => null }));
vi.mock('./TmpfsCapSection', () => ({ default: () => null }));
vi.mock('./StoragePolicySection', () => ({ default: () => <div>قسم المالك</div> }));
vi.mock('./ModelRedactionSection', () => ({ default: () => null }));
vi.mock('./PermissionFencesSection', () => ({ default: () => null }));
vi.mock('../../hooks/useHarnessAvailability', () => ({
  useHarnessAvailability: () => ({
    snapshot: { enabled: ['codex', 'claude'], default: 'codex', revision: 1 },
    saving: false, save: vi.fn(),
  }),
}));
// B-2038: the Codex transport section fetches its own setting; it is tested on its own.
vi.mock('./CodexTransportSection', () => ({ default: () => null }));

import SystemSettingsTab from './SystemSettingsTab';

const version = (provider: string, extra = {}) => ({
  provider, installedVersion: '1.0.0', latestVersion: '2.0.0', upToDate: false, updatable: true,
  state: 'updatable', reason: 'update-available', updating: false, checkedAt: '2026-12-16T15:00:00Z', ...extra,
});
const versions = [
  version('claude'), version('codex'), version('opencode', { upToDate: true, latestVersion: '1.0.0' }),
  version('antigravity'),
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
  current = null; role = 'owner'; offers = offersFor('linux');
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
  it('puts the switch beside update options and keeps it for uninstalled agents', async () => {
    render(<SystemSettingsTab />);
    const options = await screen.findByRole('button', { name: /خيارات التحديث.*Codex/ });
    const toggle = screen.getByRole('switch', { name: /Codex/ });
    expect(options.closest('li')).toBe(toggle.closest('li'));
    expect((toggle as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByRole('heading', { name: 'DeepSeek Harness' }).closest('li')?.querySelector('[role="switch"]')).toBeTruthy();
    expect(screen.getAllByRole('switch')).toHaveLength(5);
  });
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
  it('allows admin maintenance and keeps owner-only settings hidden', async () => {
    role = 'admin';
    render(<SystemSettingsTab />);
    expect(await all()).toBeTruthy();
    expect(screen.queryByText('قسم المالك')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /خيارات التحديث.*Codex/ }));
    expect(await screen.findByRole('button', { name: 'تحديث' })).toBeTruthy();
  });
  it('does not fetch or render for ordinary members', () => {
    role = 'user';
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

describe('Compact harness rows (owner 2026-12-19)', () => {
  it('keeps each row to two lines and folds the static caveats into a details disclosure', async () => {
    const noticed = versions.map(entry => entry.provider === 'codex'
      ? { ...entry, notices: { dataNotBackedUp: true, selfUpdating: true } } : entry);
    fetchMock.mockImplementation(async (url: string) => reply(url.endsWith('/current') ? null : noticed));
    render(<SystemSettingsTab />);
    await all();
    const row = screen.getByRole('heading', { name: 'Codex' }).closest('li') as HTMLElement;
    const details = row.querySelector('details') as HTMLDetailsElement;
    expect(details.open).toBe(false);
    for (const text of [arSettings.harnessVersion.notices.dataNotBackedUp,
      arSettings.harnessVersion.notices.selfUpdating, arSettings.harnessBatch.vendor]) {
      expect(details.textContent).toContain(text);
    }
    expect(details.textContent).toContain(arSettings.harnessBatch.checked);
    const outside = [...row.querySelectorAll('p')].filter(line => !details.contains(line));
    expect(outside.length).toBeLessThanOrEqual(1);
    expect(row.textContent).toMatch(/1\.0\.0 → (المتاح )?2\.0\.0/);
  });
  it('shows the batch result on the second line and one short intro sentence', async () => {
    render(<SystemSettingsTab />);
    fireEvent.click(await all());
    await screen.findByRole('button', { name: 'إعادة محاولة الفاشل فقط' });
    const row = screen.getByRole('heading', { name: 'Claude Code' }).closest('li') as HTMLElement;
    const outside = [...row.querySelectorAll('p')].filter(line => !line.closest('details'));
    expect(outside).toHaveLength(1);
    expect(outside[0].textContent).toContain(arSettings.harnessBatch.state.updated);
    expect(screen.queryByText(/يعيد الاسترجاع ملف التشغيل فقط عادةً/)).toBeNull();
    expect(arSettings.harnessBatch.description.split(/[.؛]/).filter(Boolean)).toHaveLength(1);
  });
});

describe('Honest batch result (B-2076, owner 2026-12-19)', () => {
  it('names the version reached and the advertised one it did not reach', async () => {
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/version-status')) return reply(versions);
      if (url.endsWith('/current')) return reply(current);
      if (init?.method === 'POST') {
        current = { ...result(JSON.parse(String(init.body)).requestId), rows: [{
          provider: 'claude', status: 'updated', reason: 'target_not_reached',
          fromVersion: '1.19.5', toVersion: '1.19.6', targetVersion: '2.6.4',
        }] };
        return reply(current);
      }
      throw new Error(url);
    });
    render(<SystemSettingsTab />);
    fireEvent.click(await all());
    const row = (await screen.findByRole('heading', { name: 'Claude Code' })).closest('li') as HTMLElement;
    await waitFor(() => expect(row.textContent).toContain('2.6.4'));
    const line = [...row.querySelectorAll('p')].find(p => p.textContent?.includes('2.6.4'))!;
    expect(line.textContent).toContain('1.19.6');
    expect(line.className).toContain('text-warning');
  });
});

describe('Parallel batch progress (ADR-267)', () => {
  it('counts the rows running now instead of naming one harness', async () => {
    current = { ...result('r1'), status: 'running', rows: [
      { provider: 'claude', status: 'running' }, { provider: 'codex', status: 'running' },
      { provider: 'opencode', status: 'updated' }, { provider: 'antigravity', status: 'queued' },
    ] };
    render(<SystemSettingsTab />);
    const status = await screen.findByText('اكتمل 1 من 4 · يعمل الآن 2');
    expect(status.textContent).not.toMatch(/Claude Code|Codex/);
  });
});

describe('One harness order (owner 2026-12-19)', () => {
  it('lists the rows in the shared display order, not the server order', async () => {
    render(<SystemSettingsTab />);
    await all();
    const names = screen.getAllByRole('heading', { level: 4 }).map(node => node.textContent);
    expect(names).toEqual(['Antigravity', 'Codex', 'Claude Code', 'DeepSeek Harness', 'OpenCode']);
  });
});

describe('Section caveats (nothing removed)', () => {
  it('keeps per-agent review and data-restore caveats in one collapsed details block', async () => {
    render(<SystemSettingsTab />);
    await all();
    const notes = screen.getByTestId('harness-batch-notes') as HTMLDetailsElement;
    expect(notes.tagName).toBe('DETAILS');
    expect(notes.open).toBe(false);
    expect(notes.textContent).toContain(arSettings.harnessBatch.notes.reviewEach);
    expect(notes.textContent).toContain(arSettings.harnessBatch.notes.rollback);
    expect(arSettings.harnessBatch.notes.reviewEach).toContain('لكل وكيل على حدة');
    expect(arSettings.harnessBatch.notes.rollback).toContain('نسخة');
    expect(arSettings.harnessBatch.description).not.toContain('بدوره');
    expect(arSettings.harnessBatch.error.unknown).toContain('دون إعادة تشغيله');
  });
});

describe('update all follows the update offer (ADR-276 D10)', () => {
  it('Windows: no update-all button; the rows say that Nassaj does not update them', async () => {
    offers = offersFor('windows');
    render(<SystemSettingsTab />);
    expect(await screen.findByText(arSettings.harnessBatch.noneHere)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /تحديث الكل/ })).toBeNull();
    expect(screen.queryByText(arSettings.harnessBatch.none)).toBeNull();
    expect(calls()).toHaveLength(0);
  });

  it('counts only the agents that Nassaj can update here', async () => {
    offers = offersFor('linux', { claude: { update: { state: 'unavailable' } } });
    render(<SystemSettingsTab />);
    expect(await screen.findByRole('button', { name: 'تحديث الكل (2)' })).toBeTruthy();
  });

  it('offers not readable: update all stays off, says why, and "check all" reads them again', async () => {
    offers = null;
    render(<SystemSettingsTab />);
    expect(await screen.findByText(arSettings.harnessBatch.offersFailed)).toBeTruthy();
    expect((screen.getByRole('button', { name: /تحديث الكل/ }) as HTMLButtonElement).disabled).toBe(true);
    offers = offersFor('linux');
    fireEvent.click(screen.getByRole('button', { name: 'فحص الكل' }));
    await waitFor(() => expect((screen.getByRole('button', { name: 'تحديث الكل (3)' }) as HTMLButtonElement).disabled).toBe(false));
  });
});
