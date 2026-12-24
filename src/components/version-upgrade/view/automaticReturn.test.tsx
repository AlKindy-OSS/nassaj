/**
 * B-2134 (ADR-283 §3.6): after a release fails to start and the server returns
 * by itself, the owner is told so in the dialog and in the shell notice.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import i18next from 'i18next';
import { I18nextProvider, initReactI18next } from 'react-i18next';

import arCommon from '../../../i18n/locales/ar/common.json';
import enCommon from '../../../i18n/locales/en/common.json';
import { readStoredUpdateAttempt, storeUpdateAttempt, UPDATE_ATTEMPT_STORAGE_KEY } from '../updateJobClient';

const authenticatedFetch = vi.fn();
vi.mock('../../../utils/api', () => ({
  authenticatedFetch: (...args: unknown[]) => authenticatedFetch(...args),
}));
vi.mock('../../auth/context/AuthContext', () => ({
  useOptionalAuth: () => ({ user: { id: 1, username: 'owner', role: 'owner' } }),
}));

const { VersionUpgradeModal } = await import('./VersionUpgradeModal');
const { UpdateCompletionBanner } = await import('./UpdateCompletionBanner');
const { useUpdateCompletionNotice } = await import('../useUpdateCompletionNotice');

const i18n = i18next.createInstance();
await i18n.use(initReactI18next).init({
  resources: { ar: { common: arCommon }, en: { common: enCommon } },
  lng: 'ar', fallbackLng: 'en', ns: ['common'], defaultNS: 'common',
  interpolation: { escapeValue: false }, react: { useSuspense: false },
});

const PREVIOUS = '2.4.0.6';
const FAILED = '2.4.0.7';
const STATUS_URL = '/api/system/update/jobs/job-r';
const RETURNED = {
  failedVersion: FAILED, returnedToVersion: PREVIOUS,
  reasonCode: 'release_did_not_start', at: '2026-12-23T10:00:00.000Z',
};
const AR = `تعذّر تشغيل الإصدار ${FAILED} على هذا الجهاز، فعاد نسّاج إلى الإصدار ${PREVIOUS} وحده. بياناتك كما هي.`;
const EN = `Version ${FAILED} could not start on this device, so Nassaj returned to version ${PREVIOUS} by itself. Your data is intact.`;
const ORDINARY = arCommon.versionUpdate.jobStatus.rollback;

const response = (status: number, body: Record<string, unknown>) => ({
  ok: status >= 200 && status < 300, status, json: async () => body,
}) as Response;
const text = () => document.body.textContent ?? '';

/** The server's answers: the job's own snapshot, and the discovery endpoint. */
function serve(job: Record<string, unknown> | null, lastReturn: unknown = null) {
  authenticatedFetch.mockImplementation(async (url: string) => {
    if (url === STATUS_URL && job) {
      return response(200, { targetVersion: FAILED, strategy: 'git-checkout-v2', ...job });
    }
    if (url.startsWith(`${STATUS_URL}/log`)) return response(200, { offset: 0, text: '' });
    if (url === '/api/system/update/preflight') return response(200, { ok: true, blocker: null, checks: [] });
    return response(200, { job: null, automaticReturn: lastReturn });
  });
}

const attempt = () => ({
  idempotencyKey: 'k-return', jobId: 'job-r', statusUrl: STATUS_URL, targetVersion: FAILED, createdAt: Date.now(),
});

function renderModal(lang: 'ar' | 'en' = 'ar') {
  void i18n.changeLanguage(lang);
  return render(
    <I18nextProvider i18n={i18n}>
      <VersionUpgradeModal
        isOpen onClose={vi.fn()} releaseInfo={null} currentVersion={PREVIOUS}
        latestVersion={FAILED} installMode="git" prestage={null}
      />
    </I18nextProvider>,
  );
}

const rolledBack = (automaticReturn: unknown) => ({
  state: 'rolled_back', failedPhase: 'runtime_verifying',
  errorCode: 'source_update_rollback_recovered', automaticReturn,
});

beforeEach(() => {
  localStorage.clear();
  authenticatedFetch.mockReset();
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response(200, {
    systemUpdate: { updaterProtocol: 'async-v2', updateReady: true },
  })));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers(); });

describe('update dialog after an automatic return', () => {
  it.each([['ar', AR], ['en', EN]] as const)('says it plainly instead of the generic failure (%s)', async (lang, sentence) => {
    localStorage.setItem(UPDATE_ATTEMPT_STORAGE_KEY, JSON.stringify(attempt()));
    serve(rolledBack(RETURNED), RETURNED);
    renderModal(lang);
    await waitFor(() => expect(text()).toContain(sentence));
    expect(text()).not.toContain(i18n.t('versionUpdate.jobStatus.rollback'));
    expect(text()).not.toContain(i18n.t('versionUpdate.errorCodes.unknown.hint', { code: 'source_update_rollback_recovered' }));
  });

  it('an ordinary rollback keeps its current text', async () => {
    localStorage.setItem(UPDATE_ATTEMPT_STORAGE_KEY, JSON.stringify(attempt()));
    serve(rolledBack(null));
    renderModal();
    await waitFor(() => expect(text()).toContain(ORDINARY));
    expect(text()).toContain(arCommon.versionUpdate.errorCodes.unknown.title);
    expect(text()).not.toContain('على هذا الجهاز');
  });

  it('keeps the message and offers the same version again after the existing retry button', async () => {
    localStorage.setItem(UPDATE_ATTEMPT_STORAGE_KEY, JSON.stringify(attempt()));
    serve(rolledBack(RETURNED));
    renderModal();
    fireEvent.click(await screen.findByRole('button', { name: arCommon.versionUpdate.buttons.retry }));
    expect(await screen.findByRole('button', { name: arCommon.versionUpdate.buttons.updateNow })).not.toBeNull();
    expect(text()).toContain(AR);
  });

  it('says so on the start frame when the server reports a last return and no job is stored', async () => {
    serve(null, RETURNED);
    renderModal();
    await waitFor(() => expect(text()).toContain(AR));
    expect(screen.getByRole('button', { name: arCommon.versionUpdate.buttons.updateNow })).not.toBeNull();
  });

  it('says so while a degraded return still reads as verifying', async () => {
    localStorage.setItem(UPDATE_ATTEMPT_STORAGE_KEY, JSON.stringify(attempt()));
    serve({ state: 'runtime_verifying', automaticReturn: RETURNED });
    renderModal();
    await waitFor(() => expect(text()).toContain(AR));
  });
});

describe('unknown versions', () => {
  it.each([
    [{ failedVersion: null }, `تعذّر تشغيل الإصدار الجديد على هذا الجهاز، فعاد نسّاج إلى الإصدار ${PREVIOUS} وحده.`],
    [{ returnedToVersion: null }, `تعذّر تشغيل الإصدار ${FAILED} على هذا الجهاز، فعاد نسّاج إلى الإصدار السابق وحده.`],
    [{ failedVersion: null, returnedToVersion: null }, 'تعذّر تشغيل الإصدار الجديد على هذا الجهاز، فعاد نسّاج إلى الإصدار السابق وحده.'],
  ])('never prints null (%o)', async (missing, sentence) => {
    serve(null, { ...RETURNED, ...missing, at: null });
    renderModal();
    await waitFor(() => expect(text()).toContain(sentence));
    expect(text()).not.toMatch(/null|undefined|\{\{/);
  });
});

function Shell({ currentVersion }: { currentVersion: string }) {
  const { notice, dismiss } = useUpdateCompletionNotice(currentVersion);
  return notice ? <UpdateCompletionBanner {...notice} onDismiss={dismiss} /> : <span>no-notice</span>;
}

function renderShell() {
  void i18n.changeLanguage('ar');
  return render(<I18nextProvider i18n={i18n}><Shell currentVersion={PREVIOUS} /></I18nextProvider>);
}

describe('completion notice after an automatic return', () => {
  it('announces the return even though the running version never reached the target', async () => {
    serve(rolledBack(RETURNED));
    storeUpdateAttempt(attempt());
    renderShell();
    await waitFor(() => expect(text()).toContain(AR));
    expect(screen.getByRole('status')).not.toBeNull();
    expect(readStoredUpdateAttempt()).toBeNull();
  });

  it('notices a return that happens after the app was already open, without a reload', async () => {
    vi.useFakeTimers();
    serve({ state: 'activating' });
    renderShell();
    storeUpdateAttempt(attempt());
    await vi.advanceTimersByTimeAsync(30_000);
    expect(readStoredUpdateAttempt()).not.toBeNull();
    serve(rolledBack(RETURNED));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(text()).toContain(AR);
  });

  it('stays silent for an ordinary failure and leaves the attempt for the dialog', async () => {
    vi.useFakeTimers();
    serve(rolledBack(null));
    storeUpdateAttempt(attempt());
    renderShell();
    await vi.advanceTimersByTimeAsync(90_000);
    expect(screen.getByText('no-notice')).not.toBeNull();
    expect(readStoredUpdateAttempt()).not.toBeNull();
    expect(authenticatedFetch).toHaveBeenCalledTimes(1);
  });
});
