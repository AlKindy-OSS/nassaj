/**
 * T-2216 — the redesigned update dialog, in the owner's terms: five frames
 * (before, in progress, waiting, done, failed), each showing what the approved
 * design shows and none of what it removed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

import arCommon from '../../../i18n/locales/ar/common.json';
import { UPDATE_ATTEMPT_STORAGE_KEY } from '../updateJobClient';
import type { ReleaseInfo } from '../../../types/sharedTypes';
import type { PrestageStatus } from '../prestageStatus';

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

const response = (status: number, body: Record<string, unknown>) => ({
  ok: status >= 200 && status < 300, status, json: async () => body,
}) as Response;

const CURRENT = '2.3.3.18';
const LATEST = '2.3.3.19';
const STATUS_URL = '/api/system/update/jobs/job-r';
const LOG_URL = `${STATUS_URL}/log`;
const phases = arCommon.versionUpdate.phases;
const text = () => document.body.textContent ?? '';
const occurrences = (needle: string) => text().split(needle).length - 1;

const RELEASE: ReleaseInfo = {
  title: 'v2.3.3.19',
  body: '## الجديد\n- رسائل التوجيه تحمل وقت إرسالها.\n- تبقى رسالة التوجيه في موضعها.\n',
  htmlUrl: 'https://example.test/releases/v2.3.3.19',
  publishedAt: '2026-12-14T00:00:00Z',
} as ReleaseInfo;

function renderModal(props: { releaseInfo?: ReleaseInfo | null; prestage?: PrestageStatus | null } = {}) {
  return render(<VersionUpgradeModal
    isOpen onClose={vi.fn()} releaseInfo={props.releaseInfo ?? null} currentVersion={CURRENT}
    latestVersion={LATEST} installMode="git" prestage={props.prestage ?? null}
  />);
}

/** Resume a stored job whose status poll returns `body`. */
function resumeJob(body: Record<string, unknown>, log = '') {
  localStorage.setItem(UPDATE_ATTEMPT_STORAGE_KEY, JSON.stringify({
    idempotencyKey: 'k', jobId: 'job-r', statusUrl: STATUS_URL, targetVersion: LATEST, createdAt: Date.now(),
  }));
  authenticatedFetch.mockImplementation(async (url: string) => {
    if (url === STATUS_URL) return response(200, { targetVersion: LATEST, strategy: 'git-checkout-v2', ...body });
    if (url.startsWith(LOG_URL)) return response(200, { offset: log.length, text: url.endsWith('offset=0') ? log : '' });
    return response(200, { job: null });
  });
}

/** A server timeline that entered each state `seconds` after the previous one. */
function timeline(now: number, spans: Array<[string, number]>) {
  const total = spans.reduce((sum, [, seconds]) => sum + seconds, 0);
  let at = now - total * 1000;
  return spans.map(([state, seconds]) => {
    const entry = { state, enteredAtMs: at };
    at += seconds * 1000;
    return entry;
  });
}

beforeEach(() => {
  localStorage.clear();
  authenticatedFetch.mockReset();
  authenticatedFetch.mockImplementation(async (url: string) => url === '/api/system/update/preflight'
    ? response(200, { ok: true, blocker: null, checks: [] })
    : response(200, { job: null }));
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response(200, {
    systemUpdate: { updaterProtocol: 'async-v2', updateReady: true },
  })));
});

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('frame 1 — before the update', () => {
  it('one version line, what is new, the consent line; no version boxes', async () => {
    renderModal({ releaseInfo: RELEASE });
    expect(screen.getByRole('heading', { name: 'تحديث متاح' })).not.toBeNull();
    expect(occurrences(CURRENT)).toBe(1);
    expect(occurrences(LATEST)).toBe(1);
    expect(screen.getByText('رسائل التوجيه تحمل وقت إرسالها.')).not.toBeNull();
    const link = screen.getByRole('link', { name: 'عرض ملاحظات الإصدار كاملة' });
    expect(link.getAttribute('href')).toBe(RELEASE.htmlUrl);
    expect(screen.getByText('يُعاد التشغيل وحده حين تخلو العقدة من الجلسات، ولن تُنهى أي جلسة.')).not.toBeNull();
    expect(screen.getByRole('button', { name: 'لاحقاً' })).not.toBeNull();
    expect(text()).not.toContain('الإصدار الحالي');
    expect(text()).not.toContain('أحدث إصدار');
    expect(text()).not.toContain('الإصدار الهدف');
    expect(text()).not.toContain('24 ساعة');
  });

  it('the click on «حدّث الآن» is the consent: one POST with the consent payload, no second step', async () => {
    authenticatedFetch.mockImplementation(async (url: string, options?: RequestInit) => {
      if (url === '/api/system/update/preflight') return response(200, { ok: true, blocker: null, checks: [] });
      if (options?.method === 'POST') return response(202, { jobId: 'job-r', state: 'accepted', statusUrl: STATUS_URL });
      if (url === STATUS_URL) return response(200, { state: 'accepted', targetVersion: LATEST });
      return response(200, { job: null });
    });
    renderModal();
    const start = await screen.findByRole('button', { name: 'حدّث الآن' });
    await waitFor(() => expect((start as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(start);
    const posts = () => authenticatedFetch.mock.calls.filter(([, options]) => options?.method === 'POST');
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(posts()[0][0]).toBe('/api/system/update/jobs');
    expect(JSON.parse(posts()[0][1].body)).toEqual({
      expectedVersion: LATEST, activateWhenIdle: true, deferUntilIdle: true, consent: { version: LATEST },
    });
    expect(screen.queryByRole('button', { name: /أوافق/ })).toBeNull();
  });

  it('a prepared build is one hint line beside the actions', () => {
    renderModal({ prestage: { state: 'ready', version: LATEST, quarantineUntil: null, notPrestagedReason: null, readySince: null } });
    expect(screen.getByText('محضَّر مسبقاً، التحديث سيكون أسرع')).not.toBeNull();
  });
});

describe('frame 2 — the update is running', () => {
  const running = (patch: Record<string, unknown> = {}) => {
    const now = Date.now();
    resumeJob({
      state: 'activating', createdAtMs: now - 60_000, prestaged: true,
      stageTimeline: timeline(now, [
        ['accepted', 2], ['resolving', 5], ['resolved', 1], ['staging', 30], ['candidate_sealed', 4],
        ['restart_queued', 5], ['activating', 13],
      ]),
      ...patch,
    });
  };

  it('step N of M, one bar, finished steps folded into one row, the current one described', async () => {
    running();
    renderModal();
    expect(await screen.findByRole('heading', { name: 'جارٍ التحديث' })).not.toBeNull();
    expect(text()).toContain('الخطوة 7 من 9');
    expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('67');
    expect(occurrences(LATEST)).toBe(1);

    const folded = screen.getByRole('button', { name: /6 خطوات مكتملة/ });
    expect(folded.getAttribute('aria-expanded')).toBe('false');
    expect(folded.closest('li')?.textContent).toContain('0:47');
    expect(screen.queryByText(phases.accepted.name)).toBeNull();

    const current = screen.getByText(phases.activating.name).closest('li') as HTMLElement;
    expect(current.getAttribute('aria-current')).toBe('step');
    expect(current.textContent).toContain(phases.activating.description);
    expect(current.querySelector('[data-step-duration]')?.textContent).toMatch(/^0:1\d$/);
    expect(screen.getByText(phases.runtime_verifying.name)).not.toBeNull();
    expect(screen.getByText(phases.activated.name)).not.toBeNull();
    expect(screen.getByRole('button', { name: 'مخرجات الطرفية' }).getAttribute('aria-expanded')).toBe('false');
  });

  it('the folded row opens to every finished step with its own time', async () => {
    running();
    renderModal();
    fireEvent.click(await screen.findByRole('button', { name: /6 خطوات مكتملة/ }));
    const staging = screen.getByText(phases.staging.name).closest('li') as HTMLElement;
    expect(staging.querySelector('[data-step-duration]')?.textContent).toBe('0:30');
    expect(screen.getByText(phases.accepted.name)).not.toBeNull();
    expect(screen.getByRole('button', { name: /6 خطوات مكتملة/ }).getAttribute('aria-expanded')).toBe('true');
  });

  it('none of the removed blocks: totals, wait split, target line, prepared badge', async () => {
    running();
    renderModal();
    await screen.findByRole('heading', { name: 'جارٍ التحديث' });
    fireEvent.click(screen.getByRole('button', { name: /6 خطوات مكتملة/ }));
    expect(text()).not.toContain('المدة الكلية');
    expect(text()).not.toContain('انتظار خلوّ العقدة');
    expect(text()).not.toContain('التحديث الفعلي');
    expect(text()).not.toContain('الإصدار الهدف');
    expect(text()).not.toContain('محضَّر مسبقاً');
    expect(text()).not.toContain('الإصدار الحالي');
  });

  it('the cancel note shows only when a cancel is refused', async () => {
    running({ abandonable: false, abandonBlockedReason: 'in_flight_restart' });
    renderModal();
    expect(await screen.findByText('لا يمكن الإلغاء الآن، إعادة التشغيل جارية.')).not.toBeNull();
    cleanup();
    running({ abandonable: false, abandonBlockedReason: null });
    renderModal();
    await screen.findByRole('heading', { name: 'جارٍ التحديث' });
    expect(text()).not.toContain('لا يمكن الإلغاء');
  });
});

describe('frame 3 — waiting for the node to go idle', () => {
  it('the wait is the current step in plain words, with the deadline and the cancel action', async () => {
    const now = Date.now();
    resumeJob({
      state: 'restart_queued', autoActivate: true, abandonable: true, abandonBlockedReason: null,
      autoActivation: { state: 'waiting_sessions', liveSessions: 3, code: null, deadlineAt: now + 20 * 3_600_000 },
      stageTimeline: timeline(now, [
        ['accepted', 2], ['resolving', 5], ['resolved', 1], ['staging', 34], ['candidate_sealed', 4], ['restart_queued', 260],
      ]),
    });
    renderModal();
    expect(await screen.findByRole('heading', { name: 'التحديث مُجدوَل' })).not.toBeNull();
    const current = screen.getByText('بانتظار 3 جلسات مفتوحة').closest('li') as HTMLElement;
    expect(current.getAttribute('aria-current')).toBe('step');
    expect(current.textContent).toContain('يبدأ التفعيل وحده حين تنتهي. لن تُنهى أي جلسة.');
    expect(current.textContent).toContain('المهلة القصوى:');
    expect(current.querySelector('[data-step-duration]')?.textContent).toMatch(/^4:2\d$/);
    expect(screen.getByRole('button', { name: /5 خطوات مكتملة/ })).not.toBeNull();
    expect(screen.getByText(phases.activating.name)).not.toBeNull();
    expect(screen.queryByRole('progressbar')).toBeNull();
    expect(screen.getByRole('button', { name: 'إلغاء التحديث' })).not.toBeNull();
    expect(text()).not.toContain('انتظار خلوّ العقدة');
  });

  it('no wait row while nothing is actually waited for', async () => {
    resumeJob({ state: 'staging' });
    renderModal();
    await screen.findByRole('heading', { name: 'جارٍ التحديث' });
    expect(document.querySelector('[data-step-tone="wait"]')).toBeNull();
    expect(text()).not.toContain('جلسات مفتوحة');
    expect(text()).not.toContain('المهلة القصوى');
  });
});

describe('frame 4 — done', () => {
  it('«تم التحديث», the folded steps with the total, the reload line and both buttons', async () => {
    const now = Date.now();
    resumeJob({
      state: 'activated', createdAtMs: now - 74_000, completedAtMs: now,
      stageTimeline: timeline(now, [
        ['accepted', 2], ['resolving', 5], ['resolved', 1], ['staging', 30], ['candidate_sealed', 4],
        ['restart_queued', 5], ['activating', 13], ['runtime_verifying', 14], ['activated', 0],
      ]),
    });
    render(<VersionUpgradeModal isOpen onClose={vi.fn()} releaseInfo={null} currentVersion={CURRENT}
      latestVersion={null} installMode="git" />);
    expect(await screen.findByRole('heading', { name: 'تم التحديث' })).not.toBeNull();
    const folded = screen.getByRole('button', { name: /9 خطوات مكتملة/ });
    expect(folded.closest('li')?.textContent).toContain('1:14');
    expect(screen.getByText('أعد تحميل الصفحة لتعمل على الإصدار الجديد.')).not.toBeNull();
    expect(screen.getByRole('button', { name: 'إغلاق' })).not.toBeNull();
    expect(screen.getByRole('button', { name: 'إعادة تحميل' })).not.toBeNull();
    expect(text()).not.toContain('غير متاح');
    expect(text()).not.toContain('أحدث إصدار');
    expect(text()).toContain(LATEST);
    expect(screen.queryByRole('progressbar')).toBeNull();
  });
});

describe('frame 5 — failed', () => {
  const LOG = '$ npm run build:client\nerror during build\n';

  it('before activation: «ما زلت على», the failed step with its reason, the log open, steps not run, retry', async () => {
    const now = Date.now();
    resumeJob({
      state: 'failed', failedPhase: 'staging', errorCode: 'candidate_build_failed', completedAtMs: now,
      stageTimeline: timeline(now, [['accepted', 0], ['resolving', 1], ['resolved', 0], ['staging', 20], ['failed', 0]]),
    }, LOG);
    renderModal();
    expect(await screen.findByRole('heading', { name: 'فشل التحديث' })).not.toBeNull();
    expect(document.querySelector('[data-version-line]')?.textContent).toBe(`ما زلت على${CURRENT}`);
    expect(text()).not.toContain(LATEST);

    const failed = screen.getByText(phases.staging.name).closest('li') as HTMLElement;
    expect(failed.textContent).toContain('فشلت');
    expect(failed.textContent).toContain(arCommon.versionUpdate.errorCodes.candidate_build_failed.hint);
    expect(failed.getAttribute('aria-current')).toBeNull();
    const log = await within(failed).findByRole('log');
    await waitFor(() => expect(log.textContent).toContain('error during build'));
    expect(within(failed).getByRole('button', { name: 'مخرجات الطرفية' }).getAttribute('aria-expanded')).toBe('true');
    expect(within(failed).getByRole('button', { name: 'نسخ السجل' })).not.toBeNull();

    expect(screen.getByRole('button', { name: /3 خطوات مكتملة/ })).not.toBeNull();
    expect(text()).toContain('5 خطوات لم تُنفَّذ');
    expect(screen.queryByText(phases.activating.name)).toBeNull();
    expect(screen.getByRole('button', { name: 'بدء محاولة جديدة' })).not.toBeNull();
    expect(screen.getByRole('button', { name: 'إغلاق' })).not.toBeNull();
  });

  it('after activation began: the existing rollback wording, never «ما زلت على»', async () => {
    resumeJob({ state: 'rolled_back', failedPhase: 'runtime_verifying', errorCode: 'runtime_verification_failed' });
    renderModal();
    expect(await screen.findByRole('heading', { name: 'فشل التحديث' })).not.toBeNull();
    expect(text()).not.toContain('ما زلت على');
    expect(text()).toContain(arCommon.versionUpdate.jobStatus.rollback);
  });
});
