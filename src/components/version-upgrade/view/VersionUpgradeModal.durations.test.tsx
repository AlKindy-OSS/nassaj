/**
 * Per-stage timers and the total update time in the update dialog. Every
 * figure comes from the server's job record (`createdAtMs`, `completedAtMs`,
 * `stageTimeline`), never from the client's click time; a stage the server has
 * no timestamp for shows nothing.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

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

/** Open the folded "N steps completed" row, when the job has one. */
async function openCompleted() {
  const folded = await screen.findByRole('button', { name: /خطوات مكتملة/ });
  if (folded.getAttribute('aria-expanded') === 'false') fireEvent.click(folded);
  return folded.closest('li') as HTMLElement;
}
const completedTotal = (row: HTMLElement) => row.querySelector('[data-steps-total]')?.textContent ?? null;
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

    const folded = await openCompleted();
    // The folded row carries the finished steps' time together.
    expect(completedTotal(folded)).toBe('0:30');
    expect(durationIn(await stepOf(phases.accepted.name))).toBe('0:10');
    expect(durationIn(await stepOf(phases.resolving.name))).toBe('0:05');
    expect(durationIn(await stepOf(phases.resolved.name))).toBe('0:15');
    const current = await stepOf(phases.staging.name);
    expect(durationIn(current)).toMatch(/^1:0\d$/);
    expect(current.querySelector('[data-step-duration]')?.getAttribute('role')).toBe('timer');
    expect(durationIn(await stepOf(phases.candidate_sealed.name))).toBeNull();
    expect(screen.getByRole('timer', { name: 'الإجمالي' }).textContent).toMatch(/^1:3[0-9]$/);
  });

  it('an old job without a stage timeline shows no stage timers and no folded total', async () => {
    const now = Date.now();
    resumeJob({ state: 'staging', createdAtMs: now - 30_000 });
    renderModal();
    const current = await stepOf(phases.staging.name);
    expect(durationIn(current)).toBeNull();
    const folded = await openCompleted();
    expect(completedTotal(folded)).toBeNull();
    expect(durationIn(await stepOf(phases.accepted.name))).toBeNull();
  });

  it('no server timestamps at all: no timers and no total', async () => {
    resumeJob({ state: 'staging' });
    renderModal();
    await stepOf(phases.staging.name);
    const folded = await openCompleted();
    expect(document.querySelector('[data-step-duration]')).toBeNull();
    expect(screen.queryByRole('timer', { name: 'الإجمالي' })).toBeNull();
    expect(completedTotal(folded)).toBeNull();
  });
});

describe('total after completion', () => {
  it('the done frame names the finished steps\' time, counted to the server completion time', async () => {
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
    await screen.findByRole('heading', { name: arCommon.versionUpdate.heading.done });
    const folded = await openCompleted();
    // A finished update never counts on to "now": the figure stays at the server's completion time.
    expect(completedTotal(folded)).toBe('31:01:00');
    expect(durationIn(await stepOf(phases.restart_queued.name))).toBe('31:00:00');
  });
});

describe('server clock, repeated stages and the wait', () => {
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
    await screen.findByRole('button', { name: /خطوات مكتملة/ });
    expect(durationIn(await stepOf(phases.staging.name))).toMatch(/^0:0[4-7]$/);
    expect(screen.getByRole('timer', { name: 'الإجمالي' }).textContent).toMatch(/^0:(19|2[0-2])$/);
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
    await openCompleted();
    expect(durationIn(await stepOf(phases.accepted.name))).toBe('0:30');
  });

  it('the wait for an idle node shows its own time on its own row, with no split line', async () => {
    const now = Date.now();
    resumeJob({
      state: 'restart_queued', autoActivate: true, serverNowMs: now, createdAtMs: now - 3_700_000,
      autoActivation: { state: 'waiting_sessions', liveSessions: 1, code: null, deadlineAt: null },
      stageTimeline: [
        { state: 'accepted', enteredAtMs: now - 3_700_000 },
        { state: 'restart_queued', enteredAtMs: now - 3_600_000 },
      ],
    });
    renderModal();
    await screen.findByRole('heading', { name: arCommon.versionUpdate.heading.scheduled });
    const waiting = document.querySelector('[data-step-tone="wait"]') as HTMLElement;
    expect(durationIn(waiting)).toMatch(/^(59:59|1:00:0\d)$/);
    expect(document.body.textContent).not.toContain('انتظار خلوّ العقدة');
    expect(document.body.textContent).not.toContain('التحديث الفعلي');
  });
});
