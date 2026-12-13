/**
 * Per-stage timers and the total update time in the update dialog. Every
 * figure comes from the server's job record (`createdAtMs`, `completedAtMs`,
 * `stageTimeline`), never from the client's click time; a stage the server has
 * no timestamp for shows nothing.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';

import arCommon from '../../../i18n/locales/ar/common.json';
import { UPDATE_ATTEMPT_STORAGE_KEY } from '../updateJobClient';
import { formatElapsed } from '../updateTimings';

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

const LATEST = '2.4.0.1';
const phases = arCommon.versionUpdate.phases;

function resumeJob(body: Record<string, unknown>) {
  localStorage.setItem(UPDATE_ATTEMPT_STORAGE_KEY, JSON.stringify({
    idempotencyKey: 'k', jobId: 'job-t', statusUrl: '/api/system/update/jobs/job-t',
    targetVersion: LATEST, createdAt: Date.now(),
  }));
  authenticatedFetch.mockImplementation(async (url: string) => url === '/api/system/update/jobs/job-t'
    ? response(200, { targetVersion: LATEST, strategy: 'git-checkout-v2', ...body })
    : response(200, { job: null }));
}

function renderModal() {
  return render(<VersionUpgradeModal
    isOpen onClose={vi.fn()} releaseInfo={null} currentVersion="2.4.0.0"
    latestVersion={LATEST} installMode="git"
  />);
}

const stepOf = async (name: string) => (await screen.findByText(name)).closest('li') as HTMLElement;
const durationIn = (li: HTMLElement) => li.querySelector('[data-step-duration]')?.textContent ?? null;

beforeEach(() => {
  localStorage.clear();
  authenticatedFetch.mockReset();
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response(200, {
    systemUpdate: { updaterProtocol: 'async-v2', updateReady: true },
  })));
});

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('formatElapsed', () => {
  it.each([
    [0, '0:00'], [5_000, '0:05'], [65_000, '1:05'], [3_600_000, '1:00:00'],
    // The node-idle wait can last more than a day: hours keep counting past 24.
    [(31 * 3600 + 60) * 1000, '31:01:00'], [-4_000, '0:00'],
  ])('%i ms → %s', (ms, text) => {
    expect(formatElapsed(ms)).toBe(text);
  });
});

describe('stage timers while the update runs', () => {
  it('completed stages show their duration, the current one ticks, pending ones show nothing', async () => {
    const now = Date.now();
    resumeJob({
      state: 'staging',
      createdAtMs: now - 90_000,
      stageTimeline: [
        { state: 'accepted', enteredAtMs: now - 90_000 },
        { state: 'resolving', enteredAtMs: now - 80_000 },
        { state: 'resolved', enteredAtMs: now - 75_000 },
        { state: 'staging', enteredAtMs: now - 60_000 },
      ],
    });
    renderModal();

    expect(durationIn(await stepOf(phases.accepted.name))).toBe('0:10');
    expect(durationIn(await stepOf(phases.resolving.name))).toBe('0:05');
    expect(durationIn(await stepOf(phases.resolved.name))).toBe('0:15');
    const current = await stepOf(phases.staging.name);
    expect(durationIn(current)).toMatch(/^1:0\d$/);
    expect(current.querySelector('[data-step-duration]')?.getAttribute('role')).toBe('timer');
    expect(durationIn(await stepOf(phases.candidate_sealed.name))).toBeNull();

    const total = await screen.findByText(/^المدة الكلية للتحديث/);
    expect(total.textContent).toMatch(/1:3\d/);
  });

  it('an old job without a stage timeline shows no stage timers, only the total', async () => {
    const now = Date.now();
    resumeJob({ state: 'staging', createdAtMs: now - 30_000 });
    renderModal();
    const current = await stepOf(phases.staging.name);
    expect(durationIn(current)).toBeNull();
    expect(durationIn(await stepOf(phases.accepted.name))).toBeNull();
    expect((await screen.findByText(/^المدة الكلية للتحديث/)).textContent).toMatch(/0:3\d/);
  });

  it('no server timestamps at all: no timers and no total', async () => {
    resumeJob({ state: 'staging' });
    renderModal();
    await stepOf(phases.staging.name);
    expect(document.querySelector('[data-step-duration]')).toBeNull();
    expect(screen.queryByText(/^المدة الكلية للتحديث/)).toBeNull();
  });
});

describe('total after completion', () => {
  it('the success panel names the total, counted to the server completion time', async () => {
    const created = Date.now() - 40 * 3600 * 1000;
    const completed = created + (31 * 3600 + 60) * 1000;
    resumeJob({
      state: 'activated', createdAtMs: created, completedAtMs: completed,
      stageTimeline: [
        { state: 'accepted', enteredAtMs: created },
        { state: 'restart_queued', enteredAtMs: created + 60_000 },
        { state: 'activated', enteredAtMs: completed },
      ],
    });
    renderModal();
    const verified = await screen.findByText(new RegExp(`^الإصدار ${LATEST.replace(/\./g, '\\.')} نشط`));
    const panel = verified.closest('[data-update-summary]') as HTMLElement;
    expect(panel).not.toBeNull();
    expect(panel.textContent).toContain('استغرق التحديث 31:01:00');
  });
});

describe('server clock, repeated stages and the waiting split', () => {
  it('live timers tick on the server clock, not the browser clock', async () => {
    // The browser clock runs 10 minutes ahead of the server.
    const serverNow = Date.now() - 600_000;
    resumeJob({
      state: 'staging', serverNowMs: serverNow, createdAtMs: serverNow - 20_000,
      stageTimeline: [
        { state: 'accepted', enteredAtMs: serverNow - 20_000 },
        { state: 'staging', enteredAtMs: serverNow - 5_000 },
      ],
    });
    renderModal();
    expect(durationIn(await stepOf(phases.staging.name))).toMatch(/^0:0[4-7]$/);
    expect((await screen.findByText(/^المدة الكلية للتحديث/)).textContent).toMatch(/0:(19|2[0-2])/);
  });

  it('a stage entered twice shows the sum of its spans', async () => {
    const now = Date.now();
    resumeJob({
      state: 'staging', serverNowMs: now, createdAtMs: now - 100_000,
      stageTimeline: [
        { state: 'accepted', enteredAtMs: now - 100_000 },
        { state: 'awaiting_sessions', enteredAtMs: now - 90_000 },
        { state: 'accepted', enteredAtMs: now - 30_000 },
        { state: 'staging', enteredAtMs: now - 10_000 },
      ],
    });
    renderModal();
    expect(durationIn(await stepOf(phases.accepted.name))).toBe('0:30');
  });

  it('with a waiting stage, splits waiting time from the actual update, during and after', async () => {
    const now = Date.now();
    resumeJob({
      state: 'restart_queued', autoActivate: true, serverNowMs: now, createdAtMs: now - 3_700_000,
      stageTimeline: [
        { state: 'accepted', enteredAtMs: now - 3_700_000 },
        { state: 'restart_queued', enteredAtMs: now - 3_600_000 },
      ],
    });
    renderModal();
    const split = await screen.findByText(/^انتظار خلوّ العقدة/);
    expect(split.textContent).toMatch(/^انتظار خلوّ العقدة (59:59|1:00:0\d) · التحديث الفعلي 1:40$/);
    cleanup();

    const created = now - 10_000_000;
    resumeJob({
      state: 'activated', serverNowMs: now, createdAtMs: created, completedAtMs: created + 3_725_000,
      stageTimeline: [
        { state: 'accepted', enteredAtMs: created },
        { state: 'restart_queued', enteredAtMs: created + 100_000 },
        { state: 'activating', enteredAtMs: created + 3_700_000 },
        { state: 'activated', enteredAtMs: created + 3_725_000 },
      ],
    });
    renderModal();
    const done = await screen.findByText(/^انتظار خلوّ العقدة/);
    expect(done.closest('[data-update-summary]')).not.toBeNull();
    expect(done.textContent).toBe('انتظار خلوّ العقدة 1:00:00 · التحديث الفعلي 2:05');
  });

  it('no waiting stage: no split line', async () => {
    const now = Date.now();
    resumeJob({
      state: 'staging', serverNowMs: now, createdAtMs: now - 20_000,
      stageTimeline: [{ state: 'accepted', enteredAtMs: now - 20_000 }, { state: 'staging', enteredAtMs: now - 5_000 }],
    });
    renderModal();
    await screen.findByText(/^المدة الكلية للتحديث/);
    expect(screen.queryByText(/^انتظار خلوّ العقدة/)).toBeNull();
  });
});
