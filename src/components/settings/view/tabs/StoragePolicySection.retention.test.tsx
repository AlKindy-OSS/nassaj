/**
 * B-1880 / ADR-241 D10 — «تنفيذ الحذف الآن» يُؤكَّد مرة واحدة لكل تشغيل بعبارة
 * `delete N conversations older than D days`، ثم يرسل كل دفعة برمز التشغيل
 * `retention:<runToken>` لا بعبارة الحذف الجماعي.
 */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const language = vi.hoisted(() => ({ current: 'en' }));
// A stable `t`, as react-i18next gives: the section reloads its policy whenever `t` changes.
const i18nMock = vi.hoisted(() => ({
  t: (key: string, options?: Record<string, unknown>) => (options && 'deleted' in options
    ? `${key}:${String(options.deleted)}` : key),
  i18n: { get language() { return language.current; } },
}));
vi.mock('react-i18next', () => ({ useTranslation: () => i18nMock }));

const DAY = 24 * 60 * 60 * 1000;
const old = new Date(Date.now() - 90 * DAY).toISOString();
const recent = new Date(Date.now() - 2 * DAY).toISOString();

const apiMocks = vi.hoisted(() => ({
  projects: vi.fn(),
  projectSessions: vi.fn(),
  bulkSessions: vi.fn(),
  startRetentionRun: vi.fn(),
}));
const fetchMock = vi.hoisted(() => vi.fn());
vi.mock('../../../../utils/api', () => ({
  api: apiMocks,
  authenticatedFetch: (...args: unknown[]) => fetchMock(...args),
}));

const dialogMocks = vi.hoisted(() => ({
  confirmDialog: vi.fn(),
  alertDialog: vi.fn(),
  typedConfirmDialog: vi.fn<(options: unknown) => Promise<string | null>>(),
}));
vi.mock('../../../../shared/dialogs/dialogService', () => dialogMocks);

import StoragePolicySection from './StoragePolicySection';

const POLICY = {
  retentionDays: 30, retentionDaysIsDefault: false,
  imageMaxMb: 5, imageMaxMbIsDefault: true,
  imageMaxCount: 15, imageMaxCountIsDefault: true,
  attachmentMaxMb: 50, attachmentMaxMbIsDefault: true,
};

function json(body: unknown, status = 200) {
  return { ok: status < 400, status, json: async () => body };
}

beforeEach(() => {
  vi.clearAllMocks();
  language.current = 'en';
  fetchMock.mockResolvedValue(json(POLICY));
  apiMocks.projects.mockResolvedValue(json([{ projectId: 'p1' }]));
  apiMocks.projectSessions.mockResolvedValue(json({
    sessions: [
      { id: 'a', lastActivity: old },
      { id: 'b', lastActivity: old },
      { id: 'c', lastActivity: recent },
      { id: 'd', lastActivity: old, isStarred: true },
    ],
    sessionMeta: { hasMore: false },
  }));
  apiMocks.startRetentionRun.mockResolvedValue(json({
    success: true, data: { runToken: 'tok-1', expiresAt: '2026-12-06T00:10:00Z', count: 2, olderThanDays: 30 },
  }));
  apiMocks.bulkSessions.mockResolvedValue(json({ success: true, data: { results: [
    { id: 'a', success: true, result: {} },
    { id: 'b', success: false, error: { code: 'RETENTION_NOT_OLD_ENOUGH' } },
  ] } }));
  dialogMocks.typedConfirmDialog.mockImplementation(async (options) => (options as { phrase: string }).phrase);
});

afterEach(cleanup);

async function runNow() {
  render(<StoragePolicySection />);
  const button = await screen.findByRole('button', { name: /storagePolicy.purgeButton/ });
  await act(async () => { fireEvent.click(button); });
}

describe('retention run', () => {
  it('confirms once with N and D, then sends each chunk with the run token', async () => {
    await runNow();
    expect(dialogMocks.typedConfirmDialog).toHaveBeenCalledOnce();
    expect(dialogMocks.typedConfirmDialog).toHaveBeenCalledWith(expect.objectContaining({
      phrase: 'delete 2 conversations older than 30 days',
      counts: expect.objectContaining({ sessions: 2 }),
    }));
    expect(apiMocks.startRetentionRun).toHaveBeenCalledWith(2, 30, 'delete 2 conversations older than 30 days');
    expect(apiMocks.bulkSessions).toHaveBeenCalledWith(['a', 'b'], 'delete_permanently', 'retention:tok-1');
    expect(await screen.findByRole('status')).toHaveProperty('textContent', 'storagePolicy.purgeResult:1');
  });

  it('uses the Arabic phrase in an Arabic UI', async () => {
    language.current = 'ar';
    await runNow();
    expect(apiMocks.startRetentionRun).toHaveBeenCalledWith(2, 30, 'احذف 2 محادثة أقدم من 30 يوما');
  });

  it('deletes nothing when the typed confirmation is cancelled', async () => {
    dialogMocks.typedConfirmDialog.mockResolvedValue(null);
    await runNow();
    expect(apiMocks.startRetentionRun).not.toHaveBeenCalled();
    expect(apiMocks.bulkSessions).not.toHaveBeenCalled();
  });

  it('asks nothing when no conversation is old enough', async () => {
    apiMocks.projectSessions.mockResolvedValue(json({ sessions: [{ id: 'c', lastActivity: recent }], sessionMeta: {} }));
    await runNow();
    expect(dialogMocks.typedConfirmDialog).not.toHaveBeenCalled();
    expect(apiMocks.startRetentionRun).not.toHaveBeenCalled();
    expect(await screen.findByRole('status')).toHaveProperty('textContent', 'storagePolicy.purgeResult:0');
  });

  it('shows the server reason when the run is refused', async () => {
    apiMocks.startRetentionRun.mockResolvedValue(json({
      success: false, error: { code: 'DELETE_CONFIRM_MISMATCH' },
    }, 409));
    await runNow();
    expect(apiMocks.bulkSessions).not.toHaveBeenCalled();
    expect((await screen.findByRole('alert')).textContent).toBe('hardDelete.errors.DELETE_CONFIRM_MISMATCH');
  });
});
