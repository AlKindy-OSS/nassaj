/**
 * ADR-253 (T-2195): a pending update to 2.3.3.15 while 2.3.3.17 is out. The
 * dialog names both versions, offers "update to 2.3.3.17" only when the server
 * says the old job is replaceable, sends the replacement with consent for the
 * version on the button, then follows the new job. Real ar copy.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

import arCommon from '../../../i18n/locales/ar/common.json';
import enCommon from '../../../i18n/locales/en/common.json';
import { UPDATE_ATTEMPT_STORAGE_KEY } from '../updateJobClient';

function lookup(obj: unknown, key: string): string | undefined {
  const value = key.split('.').reduce<unknown>(
    (node, part) => node && typeof node === 'object' ? (node as Record<string, unknown>)[part] : undefined,
    obj,
  );
  return typeof value === 'string' ? value : undefined;
}

const tMock = (key: string, options?: Record<string, unknown>) => {
  const template = lookup(arCommon, key) ?? (typeof options?.defaultValue === 'string' ? options.defaultValue : key);
  return template.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(options?.[name] ?? `{{${name}}}`));
};

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: tMock, i18n: { language: 'ar' } }) }));

const authenticatedFetch = vi.fn();
vi.mock('../../../utils/api', () => ({
  authenticatedFetch: (...args: unknown[]) => authenticatedFetch(...args),
}));
vi.mock('../../auth/context/AuthContext', () => ({
  useOptionalAuth: () => ({ user: { id: 1, username: 'owner', role: 'owner' } }),
}));

const { VersionUpgradeModal } = await import('./VersionUpgradeModal');

const OLD_ID = '0b6a3c1e-1d2f-4a5b-8c7d-9e0f1a2b3c4d';
const NEW_ID = '5f4e3d2c-1b0a-4f9e-8d7c-6b5a4f3e2d1c';
const OLD_URL = `/api/system/update/jobs/${OLD_ID}`;
const NEW_URL = `/api/system/update/jobs/${NEW_ID}`;
const DIGEST = 'a'.repeat(64);

const response = (status: number, body: Record<string, unknown>) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
}) as Response;

/** The owner's incident: 15 waits for a renewed consent, 17 is the latest. */
const expiredOld = (extra: Record<string, unknown> = {}) => ({
  jobId: OLD_ID, statusUrl: OLD_URL, targetVersion: '2.3.3.15', state: 'restart_queued',
  strategy: 'git-checkout-v2', activationTargetDigest: DIGEST, autoActivate: true,
  autoActivation: { state: 'expired', code: null, liveSessions: 0 },
  latestVersion: '2.3.3.17', replaceable: { ok: true }, ...extra,
});

let oldJob: Record<string, unknown>;
let postReply: { status: number; body: Record<string, unknown> };
const newJob = {
  jobId: NEW_ID, statusUrl: NEW_URL, targetVersion: '2.3.3.17', state: 'awaiting_sessions',
  strategy: 'git-checkout-v2', autoActivate: true, latestVersion: '2.3.3.17', replaceable: { ok: false, reason: 'not_newer' },
  deferral: { deadlineAt: null, sessionCount: 1, gateReason: null, rearmCount: 0 },
};

function serve() {
  authenticatedFetch.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url === '/api/system/update/jobs/active') return response(200, { job: oldJob });
    if (url === OLD_URL) return response(200, oldJob);
    if (url === NEW_URL) return response(200, newJob);
    if (url === '/api/system/update/jobs' && init?.method === 'POST') return response(postReply.status, postReply.body);
    if (url === '/api/system/update/preflight') return response(200, { ok: true, blocker: null, checks: [] });
    return response(200, {});
  });
}

function renderModal() {
  return render(<VersionUpgradeModal isOpen onClose={vi.fn()} releaseInfo={null}
    currentVersion="2.3.3.14" latestVersion="2.3.3.17" installMode="git" />);
}

const st = arCommon.versionUpdate.staleTarget;
const fill = (text: string, values: Record<string, string>) =>
  text.replace(/\{\{(\w+)\}\}/g, (_, name: string) => values[name] ?? '');

describe('stale pending update, newer release out (ADR-253)', () => {
  beforeEach(() => {
    localStorage.clear();
    authenticatedFetch.mockReset();
    oldJob = expiredOld();
    postReply = { status: 202, body: { jobId: NEW_ID, state: 'accepted', statusUrl: NEW_URL, reused: false, replacedJobId: OLD_ID } };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response(200, {
      systemUpdate: { updaterProtocol: 'async-v2', updaterStrategy: 'git-checkout-v2', updateReady: true },
    })));
    serve();
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('names the pending and the latest version instead of the resumed-attempt line and the plain reconfirm', async () => {
    renderModal();
    expect(await screen.findByText(fill(st.title, { pending: '2.3.3.15', latest: '2.3.3.17' }))).not.toBeNull();
    expect(screen.getByRole('button', { name: fill(st.replace, { version: '2.3.3.17' }) })).not.toBeNull();
    expect(screen.getByRole('button', { name: fill(st.continue, { version: '2.3.3.15' }) })).not.toBeNull();
    expect(screen.getByText(fill(st.canReplace, { pending: '2.3.3.15', latest: '2.3.3.17' }))).not.toBeNull();
    expect(fill(st.canReplace, { pending: '2.3.3.15', latest: '2.3.3.17' })).toContain(
      'ستُعاد تشغيل العقدة تلقائياً عند خلوّها لتفعيل 2.3.3.17.',
    );
    expect(enCommon.versionUpdate.staleTarget.canReplace).toContain(
      'The node will restart automatically when idle to activate {{latest}}.',
    );
    expect(screen.queryByText(arCommon.versionUpdate.reusedAttempt)).toBeNull();
    expect(screen.queryByRole('button', { name: arCommon.versionUpdate.local.activate })).toBeNull();
    expect(screen.queryByText(arCommon.versionUpdate.autoActivate.expired)).toBeNull();
  });

  it('replaces 15 with 17 in one click, with consent for 17, then follows the new job', async () => {
    renderModal();
    fireEvent.click(await screen.findByRole('button', { name: fill(st.replace, { version: '2.3.3.17' }) }));
    await waitFor(() => expect(authenticatedFetch.mock.calls.some(([url]) => url === NEW_URL)).toBe(true));
    const post = authenticatedFetch.mock.calls.find(([url, init]) => url === '/api/system/update/jobs' && init?.method === 'POST');
    expect(post).toBeDefined();
    const init = post![1] as RequestInit;
    expect(JSON.parse(String(init.body))).toEqual({
      expectedVersion: '2.3.3.17', replaceJobId: OLD_ID, consent: { version: '2.3.3.17' },
      activateWhenIdle: true, deferUntilIdle: true,
    });
    expect((init.headers as Record<string, string>)['Idempotency-Key']).toMatch(/^[0-9a-f-]{36}$/);
    await waitFor(() => expect(screen.queryByText(fill(st.title, { pending: '2.3.3.15', latest: '2.3.3.17' }))).toBeNull());
    expect(screen.getByText(arCommon.versionUpdate.wait.sessionsBodyPrepare)).not.toBeNull();
    expect(JSON.parse(localStorage.getItem(UPDATE_ATTEMPT_STORAGE_KEY) || '{}')).toMatchObject({
      jobId: NEW_ID, statusUrl: NEW_URL, targetVersion: '2.3.3.17',
    });
  });

  it('offers only "continue 2.3.3.15" with the reason when the server refuses a replacement', async () => {
    oldJob = expiredOld({ replaceable: { ok: false, reason: 'restart_claimed' } });
    renderModal();
    expect(await screen.findByText(fill(st.reasons.restart_claimed, { pending: '2.3.3.15', latest: '2.3.3.17' }))).not.toBeNull();
    expect(screen.getByRole('button', { name: fill(st.continue, { version: '2.3.3.15' }) })).not.toBeNull();
    expect(screen.queryByRole('button', { name: fill(st.replace, { version: '2.3.3.17' }) })).toBeNull();
  });

  it('"continue 2.3.3.15" renews consent for 15 only, without creating another update', async () => {
    renderModal();
    fireEvent.click(await screen.findByRole('button', { name: fill(st.continue, { version: '2.3.3.15' }) }));
    const confirmCall = () => authenticatedFetch.mock.calls.find(([url, init]) => url === `${OLD_URL}/confirm` && init?.method === 'POST');
    await waitFor(() => expect(confirmCall()).toBeDefined());
    expect(JSON.parse(String((confirmCall()![1] as RequestInit).body))).toEqual({ expectedVersion: '2.3.3.15', targetDigest: DIGEST });
    expect(authenticatedFetch.mock.calls.some(([url, init]) => url === '/api/system/update/jobs' && init?.method === 'POST')).toBe(false);
    // The owner chose 15: the newer release is no longer offered over it.
    await waitFor(() => expect(screen.queryByRole('button', { name: fill(st.replace, { version: '2.3.3.17' }) })).toBeNull());
  });

  it('falls back to continue-only when the POST says the job is not replaceable', async () => {
    postReply = { status: 409, body: { success: false, code: 'update_not_replaceable', reason: 'in_flight_restart' } };
    renderModal();
    fireEvent.click(await screen.findByRole('button', { name: fill(st.replace, { version: '2.3.3.17' }) }));
    expect(await screen.findByText(fill(st.reasons.in_flight_restart, { pending: '2.3.3.15', latest: '2.3.3.17' }))).not.toBeNull();
    expect(screen.queryByRole('button', { name: fill(st.replace, { version: '2.3.3.17' }) })).toBeNull();
    expect(screen.getByRole('button', { name: fill(st.continue, { version: '2.3.3.15' }) })).not.toBeNull();
    expect(JSON.parse(localStorage.getItem(UPDATE_ATTEMPT_STORAGE_KEY) || '{}')).toMatchObject({ jobId: OLD_ID });
  });

  it('shows the newest version when the POST says a newer release came out meanwhile', async () => {
    postReply = { status: 409, body: { success: false, code: 'update_target_not_latest', latestVersion: '2.3.3.18' } };
    renderModal();
    fireEvent.click(await screen.findByRole('button', { name: fill(st.replace, { version: '2.3.3.17' }) }));
    expect(await screen.findByRole('button', { name: fill(st.replace, { version: '2.3.3.18' }) })).not.toBeNull();
    expect(screen.getByText(st.errors.notLatest)).not.toBeNull();
  });

  it('keeps the current reconfirm panel when the pending job already targets the latest', async () => {
    oldJob = expiredOld({ targetVersion: '2.3.3.17', replaceable: { ok: false, reason: 'not_newer' } });
    renderModal();
    expect(await screen.findByRole('button', { name: arCommon.versionUpdate.local.activate })).not.toBeNull();
    expect(screen.queryByText(/2\.3\.3\.15/)).toBeNull();
    expect(screen.queryByRole('button', { name: fill(st.replace, { version: '2.3.3.17' }) })).toBeNull();
  });
});
