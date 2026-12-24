/**
 * ADR-259 — automatic cleanup is the server's, the same for every agent tool.
 * The settings show the dry-run count per tool and what is kept, and nothing is
 * deleted until the owner types `delete N conversations older than D days`
 * once; the browser never lists or deletes conversations itself (D9).
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const language = vi.hoisted(() => ({ current: 'en' }));
// A stable `t`, as react-i18next gives: the section reloads whenever `t` changes.
const i18nMock = vi.hoisted(() => ({
  t: (key: string, options?: Record<string, unknown>) => (options ? `${key} ${JSON.stringify(options)}` : key),
  i18n: { get language() { return language.current; } },
}));
vi.mock('react-i18next', () => ({ useTranslation: () => i18nMock }));

const apiMocks = vi.hoisted(() => ({
  projects: vi.fn(),
  projectSessions: vi.fn(),
  bulkSessions: vi.fn(),
  retentionSweep: vi.fn(),
  confirmRetentionSweep: vi.fn(),
  disarmRetentionSweep: vi.fn(),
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
  retentionDays: 365, retentionDaysIsDefault: false,
  imageMaxMb: 5, imageMaxMbIsDefault: true,
  imageMaxCount: 15, imageMaxCountIsDefault: true,
  attachmentMaxMb: 50, attachmentMaxMbIsDefault: true,
};

const CUTOFF = '2025-12-17T00:00:00.000Z';

/** `lastRun` exactly as the server stores it (retention-sweep-state.ts). */
function run(overrides: Record<string, unknown>) {
  return {
    at: '2026-12-17T09:00:00.000Z', outcome: 'completed', retentionDays: 365, eligible: 0, deleted: 0,
    deletedByProvider: {}, skippedFreshFile: 0, skipped: {}, failed: 0, stopReason: null, ...overrides,
  };
}

function status(overrides: Record<string, unknown> = {}) {
  return {
    mode: 'dry_run',
    holdReason: 'first_run',
    retentionDays: 365,
    cutoff: CUTOFF,
    preview: {
      total: 12,
      indexed: 575,
      byProvider: { codex: 8, opencode: 4 },
      skipped: { starred: 2, busy: 1, scheduled: 0, badDate: 0, storeBlocked: 3, noStore: 7 },
      storeBlockedByProvider: { cursor: 3 },
      noStoreByProvider: { hermes: 7 },
      notListedByProvider: { codex: 5 },
      computedAt: '2026-12-17T10:00:00.000Z',
    },
    cap: 58,
    lastRun: null,
    enginePin: {
      expected: 3650, source: 3650, managed: 3650, userFiles: { total: 2, pinned: 2 }, etcLink: false, ok: true,
    },
    ...overrides,
  };
}

function json(body: unknown, status = 200) {
  return { ok: status < 400, status, json: async () => body };
}

beforeEach(() => {
  vi.clearAllMocks();
  language.current = 'en';
  fetchMock.mockImplementation((_url: string, init?: { method?: string; body?: string }) => (
    Promise.resolve(json(init?.method === 'PUT' ? { ...POLICY, ...JSON.parse(init.body ?? '{}') } : POLICY))
  ));
  apiMocks.retentionSweep.mockResolvedValue(json(status()));
  apiMocks.confirmRetentionSweep.mockResolvedValue(json({ mode: 'armed', runStarted: true }, 202));
  apiMocks.disarmRetentionSweep.mockResolvedValue(json({ mode: 'dry_run' }));
  dialogMocks.typedConfirmDialog.mockImplementation(async (options) => (options as { phrase: string }).phrase);
});

afterEach(cleanup);

const PHRASE = 'delete 12 conversations older than 365 days';

async function renderLoaded() {
  render(<StoragePolicySection />);
  await screen.findByText(/retentionSweep\.preview /);
}

async function confirmNow() {
  await renderLoaded();
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: /retentionSweep\.confirmButton/ }));
  });
}

function listEntries(name: RegExp) {
  return within(screen.getByRole('list', { name })).getAllByRole('listitem').map((item) => item.textContent);
}

describe('dry-run preview', () => {
  it('shows the count, the period and the breakdown by agent tool before anything is deleted', async () => {
    await renderLoaded();
    expect(screen.getByText(/retentionSweep\.preview /).textContent).toContain('"count":12');
    expect(screen.getByText(/retentionSweep\.preview /).textContent).toContain('"days":365');
    expect(listEntries(/retentionSweep\.byProvider/)).toEqual(['Codex8', 'OpenCode4']);
    expect(apiMocks.confirmRetentionSweep).not.toHaveBeenCalled();
  });

  it('names per tool what is not deleted yet, has no history file, or is in no list', async () => {
    await renderLoaded();
    expect(listEntries(/retentionSweep\.storeBlocked/)).toEqual(['Cursor3']);
    expect(listEntries(/retentionSweep\.noStore/)).toEqual(['Hermes7']);
    expect(listEntries(/retentionSweep\.notListed/)).toEqual(['Codex5']);
  });

  it('counts what is kept: pinned, running and the rest', async () => {
    await renderLoaded();
    const kept = listEntries(/retentionSweep\.keptTitle/);
    expect(kept).toEqual([
      expect.stringContaining('retentionSweep.kept.starred'),
      expect.stringContaining('retentionSweep.kept.busy'),
    ]);
  });

  it('says why it waits', async () => {
    await renderLoaded();
    expect(screen.getByText('retentionSweep.hold.first_run')).toBeTruthy();
  });

  it('the browser never lists or deletes conversations itself', async () => {
    await renderLoaded();
    expect(screen.queryByRole('button', { name: /storagePolicy\.purgeButton/ })).toBeNull();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /retentionSweep\.confirmButton/ }));
    });
    expect(apiMocks.projects).not.toHaveBeenCalled();
    expect(apiMocks.projectSessions).not.toHaveBeenCalled();
    expect(apiMocks.bulkSessions).not.toHaveBeenCalled();
  });

  it('reports a status read failure and offers no confirmation', async () => {
    apiMocks.retentionSweep.mockResolvedValue(json({}, 500));
    render(<StoragePolicySection />);
    expect(await screen.findByText('retentionSweep.loadFailed')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /retentionSweep\.confirmButton/ })).toBeNull();
    expect((screen.getByLabelText('storagePolicy.imageMbLabel') as HTMLInputElement).disabled).toBe(false);
  });

  it('warns when an engine keeps its own cleanup setting', async () => {
    apiMocks.retentionSweep.mockResolvedValue(json(status({
      enginePin: { expected: 3650, source: 14, managed: 14, userFiles: { total: 2, pinned: 1 }, etcLink: true, ok: false },
    })));
    await renderLoaded();
    expect(screen.getByText(/retentionSweep\.enginePinFailed/)).toBeTruthy();
  });
});

describe('the owner go (D4)', () => {
  it('confirms once with N and D, then sends the count, age and the cutoff that was shown', async () => {
    await confirmNow();
    expect(dialogMocks.typedConfirmDialog).toHaveBeenCalledOnce();
    expect(dialogMocks.typedConfirmDialog).toHaveBeenCalledWith(expect.objectContaining({
      phrase: PHRASE,
      counts: expect.objectContaining({ sessions: 12 }),
    }));
    expect(apiMocks.confirmRetentionSweep).toHaveBeenCalledWith({
      count: 12, olderThanDays: 365, cutoff: CUTOFF, confirm: PHRASE,
    });
    expect(apiMocks.retentionSweep).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('status').textContent).toContain('retentionSweep.started');
  });

  it('uses the Arabic phrase in an Arabic UI', async () => {
    language.current = 'ar';
    await confirmNow();
    expect(apiMocks.confirmRetentionSweep).toHaveBeenCalledWith(expect.objectContaining({
      confirm: 'احذف 12 محادثة أقدم من 365 يوماً',
    }));
  });

  it('still asks for the phrase when nothing is past the period, to turn the cleanup on', async () => {
    apiMocks.retentionSweep.mockResolvedValue(json(status({
      preview: { ...status().preview, total: 0, byProvider: {} },
    })));
    await renderLoaded();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /retentionSweep\.armButton/ }));
    });
    expect(apiMocks.confirmRetentionSweep).toHaveBeenCalledWith(expect.objectContaining({
      count: 0, confirm: 'delete 0 conversations older than 365 days',
    }));
  });

  it('deletes nothing when the typed confirmation is cancelled', async () => {
    dialogMocks.typedConfirmDialog.mockResolvedValue(null);
    await confirmNow();
    expect(apiMocks.confirmRetentionSweep).not.toHaveBeenCalled();
  });

  it.each([
    ['RETENTION_PREVIEW_CHANGED', 409],
    ['INVALID_RETENTION_CUTOFF', 400],
  ])('asks for a new review when the server answers %s', async (code, httpStatus) => {
    apiMocks.confirmRetentionSweep.mockResolvedValue(json({ error: { code } }, httpStatus));
    await confirmNow();
    expect(screen.getByRole('alert').textContent).toBe('retentionSweep.previewChanged');
    expect(apiMocks.retentionSweep).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('shows the hard-delete reason for a wrong phrase', async () => {
    apiMocks.confirmRetentionSweep.mockResolvedValue(json({ error: 'mismatch', code: 'DELETE_CONFIRM_MISMATCH' }, 409));
    await confirmNow();
    expect(screen.getByRole('alert').textContent).toContain('hardDelete.errors.DELETE_CONFIRM_MISMATCH');
  });

  it('asks to re-enter the period when the server cannot read it (RETENTION_POLICY_UNAVAILABLE)', async () => {
    apiMocks.confirmRetentionSweep.mockResolvedValue(
      json({ error: 'invalid period', code: 'RETENTION_POLICY_UNAVAILABLE' }, 409));
    await confirmNow();
    expect(screen.getByRole('alert').textContent).toBe('storagePolicy.retentionInvalid');
  });
});

describe('armed and held states', () => {
  it('armed: no confirmation, a stop button that returns to dry run', async () => {
    apiMocks.retentionSweep
      .mockResolvedValueOnce(json(status({ mode: 'armed', holdReason: null })))
      .mockResolvedValue(json(status()));
    await renderLoaded();
    expect(screen.queryByRole('button', { name: /retentionSweep\.confirmButton/ })).toBeNull();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /retentionSweep\.disarmButton/ }));
    });
    expect(apiMocks.disarmRetentionSweep).toHaveBeenCalledOnce();
    expect(screen.getByRole('button', { name: /retentionSweep\.confirmButton/ })).toBeTruthy();
  });

  it('held by the safety cap: says so and lets one confirmation release the run', async () => {
    apiMocks.retentionSweep.mockResolvedValue(json(status({
      mode: 'held', holdReason: 'cap_exceeded',
      lastRun: run({ outcome: 'held_cap', eligible: 120 }),
    })));
    await renderLoaded();
    expect(screen.getByText(/retentionSweep\.hold\.cap_exceeded/)).toBeTruthy();
    expect(screen.getByText(/retentionSweep\.lastRun\.held_cap/)).toBeTruthy();
    expect(screen.getByRole('button', { name: /retentionSweep\.confirmButton/ })).toBeTruthy();
    // Held is still armed underneath, so the stop switch stays reachable.
    expect(screen.getByRole('button', { name: /retentionSweep\.disarmButton/ })).toBeTruthy();
  });

  it.each([
    ['dry_run', run({ outcome: 'dry_run', eligible: 12 }), '"count":12'],
    ['stopped', run({ outcome: 'stopped', deleted: 3, stopReason: 'deletion_unavailable' }), '"deleted":3'],
    ['policy_invalid', run({ outcome: 'policy_invalid', retentionDays: null, stopReason: 'policy_invalid' }), '"at"'],
  ])('a %s last run says what happened, never "deleted 0" as if it ran', async (outcome, lastRun, detail) => {
    apiMocks.retentionSweep.mockResolvedValue(json(status({ lastRun })));
    await renderLoaded();
    const line = screen.getByText(new RegExp(`retentionSweep\\.lastRun\\.${outcome}`)).textContent ?? '';
    expect(line).toContain(detail);
    expect(screen.queryByText(/retentionSweep\.lastRun\.done/)).toBeNull();
  });

  it('a status off the server shape is an error, not a guessed screen', async () => {
    apiMocks.retentionSweep.mockResolvedValue(json(status({ preview: { ...status().preview, indexed: undefined } })));
    render(<StoragePolicySection />);
    expect(await screen.findByText('retentionSweep.loadFailed')).toBeTruthy();
  });

  it('an unreadable period stops the cleanup and offers no confirmation', async () => {
    apiMocks.retentionSweep.mockResolvedValue(json(status({ mode: 'held', holdReason: 'policy_invalid' })));
    await renderLoaded();
    expect(screen.getByText('retentionSweep.hold.policy_invalid')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /retentionSweep\.confirmButton/ })).toBeNull();
  });

  it('shows the last completed run', async () => {
    apiMocks.retentionSweep.mockResolvedValue(json(status({
      mode: 'armed', holdReason: null,
      lastRun: run({ eligible: 10, deleted: 9, deletedByProvider: { codex: 9 }, skippedFreshFile: 1 }),
    })));
    await renderLoaded();
    const line = screen.getByText(/retentionSweep\.lastRun\.done/).textContent ?? '';
    expect(line).toContain('"deleted":9');
    expect(line).toContain('"skippedFreshFile":1');
  });

  it('accepts the success envelope as well as the bare status', async () => {
    apiMocks.retentionSweep.mockResolvedValue(json({ success: true, data: status() }));
    await renderLoaded();
    expect(listEntries(/retentionSweep\.byProvider/)).toEqual(['Codex8', 'OpenCode4']);
  });
});

describe('retention period', () => {
  it('saving a new period reloads the preview for it', async () => {
    await renderLoaded();
    const input = screen.getByLabelText('storagePolicy.retentionLabel');
    fireEvent.change(input, { target: { value: '90' } });
    await act(async () => { fireEvent.blur(input); });
    expect(apiMocks.retentionSweep).toHaveBeenCalledTimes(2);
  });

  it('rejects a duration outside 7..365 without saving', async () => {
    await renderLoaded();
    const input = screen.getByLabelText('storagePolicy.retentionLabel');
    fireEvent.change(input, { target: { value: '366' } });
    await act(async () => { fireEvent.blur(input); });
    expect(screen.getByRole('alert').textContent).toBe('storagePolicy.invalidDays');
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'PUT')).toHaveLength(0);
  });

  it('B-2032: asks the owner to re-enter a corrupt stored period instead of locking the screen', async () => {
    fetchMock.mockResolvedValue(json({ ...POLICY, retentionDays: null, retentionDaysInvalid: true }));
    render(<StoragePolicySection />);
    expect((await screen.findByRole('alert')).textContent).toBe('storagePolicy.retentionInvalid');
    expect((screen.getByLabelText('storagePolicy.retentionLabel') as HTMLInputElement).value).toBe('');
    expect((screen.getByLabelText('storagePolicy.imageMbLabel') as HTMLInputElement).disabled).toBe(false);
  });
});

describe('same wording for every agent tool', () => {
  const read = (locale: string) => JSON.parse(readFileSync(
    path.join(__dirname, `../../../../i18n/locales/${locale}/settings.json`), 'utf8',
  )) as Record<string, Record<string, unknown>>;

  it.each(['en', 'ar'])('%s: the storage and cleanup strings single out no tool', (locale) => {
    const strings = JSON.stringify([read(locale).storagePolicy, read(locale).retentionSweep]);
    expect(strings).not.toMatch(/claude|كلود/i);
    expect(read(locale).storagePolicy).not.toHaveProperty('purgeButton');
  });
});

describe('closed sessions', () => {
  it('uses a separate duration, validates it and restores general retention on disable', async () => {
    await renderLoaded();
    const toggle = screen.getByRole('checkbox', { name: 'storagePolicy.closedLabel' });
    const field = screen.getByRole('spinbutton', { name: 'storagePolicy.closedDays' }) as HTMLInputElement;
    expect(field.disabled).toBe(true);
    await act(async () => fireEvent.click(toggle));
    expect(field.value).toBe('7');
    expect(field.disabled).toBe(false);
    fireEvent.change(field, { target: { value: '366' } });
    fireEvent.blur(field);
    expect(screen.getByRole('alert').textContent).toContain('storagePolicy.closedInvalid');
    fireEvent.change(field, { target: { value: '1' } });
    await act(async () => fireEvent.blur(field));
    await act(async () => fireEvent.click(toggle));
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'PUT')
      .map(([, init]) => JSON.parse(init.body).closedRetentionDays)).toEqual([7, 1, null]);
  });

  it('confirms the displayed count with both periods', async () => {
    apiMocks.retentionSweep.mockResolvedValue(json(status({ closedRetentionDays: 7 })));
    render(<StoragePolicySection />);
    expect((await screen.findByText(/retentionSweep\.closedPreview /)).textContent).toContain('"closedDays":7');
    await act(async () => fireEvent.click(screen.getByRole('button', { name: /retentionSweep\.confirmButton/ })));
    expect(apiMocks.confirmRetentionSweep).toHaveBeenCalledWith(expect.objectContaining({
      closedRetentionDays: 7, olderThanDays: 365, count: 12, confirm: expect.stringContaining('7'),
    }));
  });
});
