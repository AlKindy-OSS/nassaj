/**
 * ADR-252 S6 (T-2193): a job waiting for open sessions, terminals or scheduled
 * messages reads as "scheduled", with no progress percentage; and once the
 * activation actually runs, the elapsed clock counts from T0 (idle), not from
 * the click. Real en and ar copy.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';

import enCommon from '../../../i18n/locales/en/common.json';
import arCommon from '../../../i18n/locales/ar/common.json';
import { UPDATE_ATTEMPT_STORAGE_KEY } from '../updateJobClient';

function lookup(obj: unknown, key: string): string | undefined {
  const value = key.split('.').reduce<unknown>(
    (node, part) => node && typeof node === 'object' ? (node as Record<string, unknown>)[part] : undefined,
    obj,
  );
  return typeof value === 'string' ? value : undefined;
}

// Real ar-locale interpolation (T-1553, م2) needs the actual ar/common.json
// text, not the English mock's fallback — switchable per test, reset in
// afterEach so it never leaks into an unrelated test.
let activeLocale: 'en' | 'ar' = 'en';

const tMock = (key: string, options?: Record<string, unknown>) => {
  const source = activeLocale === 'ar' ? arCommon : enCommon;
  const template = lookup(source, key) ?? (typeof options?.defaultValue === 'string' ? options.defaultValue : key);
  return template.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(options?.[name] ?? `{{${name}}}`));
};

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: tMock, i18n: { language: 'en' } }) }));

const authenticatedFetch = vi.fn();
vi.mock('../../../utils/api', () => ({
  authenticatedFetch: (...args: unknown[]) => authenticatedFetch(...args),
}));

// B-1448 slice 2: the close-terminals action is owner-only; the role is switchable per test.
const authRole: string | null = 'owner';
vi.mock('../../auth/context/AuthContext', () => ({
  useOptionalAuth: () => (authRole ? { user: { id: 1, username: 'owner', role: authRole } } : null),
}));

const { VersionUpgradeModal } = await import('./VersionUpgradeModal');

const response = (status: number, body: Record<string, unknown>) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
}) as Response;

function renderModal() {
  return render(<VersionUpgradeModal
    isOpen
    onClose={vi.fn()}
    releaseInfo={null}
    currentVersion="1.44.0.1"
    latestVersion="1.45.0.0"
    installMode="git"
  />);
}

const T0 = Date.UTC(2026, 11, 12, 9, 0, 0);
const CLICKED_AT = T0 - 10 * 60_000;

function serveJob(body: Record<string, unknown>) {
  authenticatedFetch.mockImplementation(async (url: string) => {
    if (url === '/api/system/update/jobs/s6') return response(200, { targetVersion: '1.45.0.0', strategy: 'git-checkout-v2', ...body });
    if (url === '/api/system/update/preflight') return response(200, { ok: true, blocker: null, checks: [] });
    return response(200, { job: null });
  });
}

describe('VersionUpgradeModal scheduled state and T0 clock (ADR-252 S6)', () => {
  beforeEach(() => {
    localStorage.clear();
    authenticatedFetch.mockReset();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response(200, {
      systemUpdate: { updaterProtocol: 'async-v2', updaterStrategy: 'atomic-release', updateReady: true },
    })));
    localStorage.setItem(UPDATE_ATTEMPT_STORAGE_KEY, JSON.stringify({
      idempotencyKey: '7c844646-ff69-4db1-9fbc-bccb7688cccb', jobId: 's6',
      statusUrl: '/api/system/update/jobs/s6', targetVersion: '1.45.0.0', createdAt: CLICKED_AT,
    }));
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    activeLocale = 'en';
  });

  it('reads as scheduled while live sessions hold the activation, with their count and no percentage', async () => {
    serveJob({ state: 'restart_queued', autoActivate: true,
      autoActivation: { state: 'waiting_sessions', code: 'live_sessions', liveSessions: 2 } });
    renderModal();
    expect(await screen.findByRole('heading', { name: enCommon.versionUpdate.heading.scheduled })).not.toBeNull();
    const step = screen.getByText('Waiting for 2 open sessions').closest('li') as HTMLElement;
    expect(step.getAttribute('aria-current')).toBe('step');
    expect(step.textContent).toContain(enCommon.versionUpdate.wait.sessionsBody);
    expect(screen.queryByRole('progressbar')).toBeNull();
    expect(screen.queryByText(/\d+%/)).toBeNull();
    expect(screen.queryByText(/Step \d+ of \d+/)).toBeNull();
  });

  it('names terminals as the holder while open terminals hold it', async () => {
    serveJob({ state: 'restart_queued', autoActivate: true, autoActivation: { state: 'waiting_terminals',
      code: 'open_terminals', liveSessions: 0,
      openTerminals: { count: 1, attached: 1, detached: 0, usernames: ['sara'], detachedClosesAt: null } } });
    renderModal();
    expect(await screen.findByRole('heading', { name: enCommon.versionUpdate.heading.scheduled })).not.toBeNull();
    const step = screen.getByText('Waiting for 1 open terminals').closest('li') as HTMLElement;
    expect(step.textContent).toContain(enCommon.versionUpdate.wait.terminalsBody);
    expect(step.textContent).toContain('Held by: sara');
    expect(screen.queryByRole('progressbar')).toBeNull();
    expect(screen.queryByText(/\d+%/)).toBeNull();
  });

  it('reads as scheduled while the job is parked in awaiting_sessions, in plain Arabic', async () => {
    activeLocale = 'ar';
    serveJob({ state: 'awaiting_sessions', deferral: { deadlineAt: null, sessionCount: 3, gateReason: null, rearmCount: 0 } });
    renderModal();
    expect(await screen.findByRole('heading', { name: arCommon.versionUpdate.heading.scheduled })).not.toBeNull();
    const step = screen.getByText('بانتظار 3 جلسات مفتوحة').closest('li') as HTMLElement;
    expect(step.textContent).toContain(arCommon.versionUpdate.wait.sessionsBodyPrepare);
    expect(screen.queryByRole('progressbar')).toBeNull();
    expect(document.body.textContent).not.toMatch(/الخطوة \d+ من \d+/);
  });

  it('keeps the normal progress for a lock wait, which is not a session wait', async () => {
    serveJob({ state: 'restart_queued', autoActivate: true,
      autoActivation: { state: 'waiting_sessions', code: 'update_lock_contended', liveSessions: null } });
    renderModal();
    expect(await screen.findByRole('progressbar')).not.toBeNull();
    expect(screen.queryByRole('heading', { name: enCommon.versionUpdate.heading.scheduled })).toBeNull();
  });

  it('counts the activation step from when it began, not from the click', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(T0 + 75_000);
    serveJob({
      state: 'activating', autoActivate: true, activationIdleAtMs: T0, createdAtMs: CLICKED_AT,
      stageTimeline: [{ state: 'accepted', enteredAtMs: CLICKED_AT }, { state: 'activating', enteredAtMs: T0 }],
    });
    renderModal();
    expect(await screen.findByText(/^1:15$/)).not.toBeNull();
    expect(screen.getByRole('timer', { name: 'Total' }).textContent).toBe('11:15');
    // The step's time is shown once, on its own row (T-2216).
    expect(screen.getAllByText(/^1:15$/)).toHaveLength(1);
    expect(screen.queryByRole('heading', { name: enCommon.versionUpdate.heading.scheduled })).toBeNull();
  });

  it('shows no clock while the update is only scheduled and the server timed no stage', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(T0 + 75_000);
    serveJob({ state: 'restart_queued', autoActivate: true, activationIdleAtMs: T0,
      autoActivation: { state: 'waiting_sessions', code: 'live_sessions', liveSessions: 1 } });
    renderModal();
    await screen.findByRole('heading', { name: enCommon.versionUpdate.heading.scheduled });
    expect(screen.queryByText(/\d+:\d\d/)).toBeNull();
  });
});
