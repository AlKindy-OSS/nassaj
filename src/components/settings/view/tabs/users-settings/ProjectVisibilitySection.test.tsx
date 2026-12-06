/**
 * ProjectVisibilitySection.test.tsx — T-2123 / ADR-233 client side.
 *
 * Covers: owner editable / admin read-only / env-locked / fallback banner,
 * the impact preview opening only when switching to 'members', planHash and
 * seedLaunchers reaching the PUT body, the stale-plan 409 round trip, the
 * simple confirm for 'all', and refreshing on the visibility-changed event.
 */
// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import arSettings from '../../../../../i18n/locales/ar/settings.json';
import enSettings from '../../../../../i18n/locales/en/settings.json';

function lookup(tree: unknown, key: string): string | undefined {
  const value = key.split('.').reduce<unknown>(
    (node, part) => (node && typeof node === 'object' ? (node as Record<string, unknown>)[part] : undefined),
    tree,
  );
  return typeof value === 'string' ? value : undefined;
}

const translate = (key: string, opts?: Record<string, unknown>) =>
  (lookup(enSettings, key) ?? key).replace(/\{\{(\w+)\}\}/g, (whole, name: string) =>
    opts?.[name] === undefined ? whole : String(opts[name]),
  );

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: translate, i18n: { language: 'en' } }),
}));

const { getVisibility, updateVisibility } = vi.hoisted(() => ({
  getVisibility: vi.fn(),
  updateVisibility: vi.fn(),
}));
vi.mock('../../../../../utils/api', () => ({
  api: { projectVisibility: { get: getVisibility, update: updateVisibility } },
}));

import ProjectVisibilitySection from './ProjectVisibilitySection';

const v = enSettings.users.visibility;

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const refusal = (status: number, code: string) => json(status, { success: false, error: { code, message: code } });

const baseImpact = {
  membersWithZeroProjects: 4,
  membersWithZeroProjectsAfterSeed: 1,
  launchersToSeed: 3,
  projectsWithoutMembers: 2,
  activeShareLinks: 0,
  membersLosingAccess: 6,
  membersLosingAccessAfterSeed: 2,
};

const baseState = {
  mode: 'all',
  source: 'setting',
  locked: false,
  platform: false,
  canChange: true,
  impact: baseImpact,
  planHash: 'hash-1',
};

beforeEach(() => {
  getVisibility.mockReset();
  updateVisibility.mockReset();
});

afterEach(() => cleanup());

async function renderSection(isOwner: boolean, state: Record<string, unknown> = baseState) {
  getVisibility.mockResolvedValue(json(200, state));
  render(<ProjectVisibilitySection isOwner={isOwner} />);
  await screen.findByRole('radiogroup');
}

async function openPreview(state: Record<string, unknown> = baseState) {
  await renderSection(true, state);
  fireEvent.click(screen.getByRole('radio', { name: v.modeMembers }));
  return within(await screen.findByRole('alertdialog'));
}

const seedLabel = (count: number) => translate('users.visibility.preview.seedLaunchers', { count });

async function confirmPreview(preview: ReturnType<typeof within>) {
  await act(async () => {
    fireEvent.click(preview.getByRole('button', { name: v.preview.confirm }));
  });
}

describe('ProjectVisibilitySection', () => {
  it('lets the owner choose between the two modes and points to the members dialog', async () => {
    await renderSection(true);
    const all = screen.getByRole('radio', { name: v.modeAll }) as HTMLInputElement;
    const members = screen.getByRole('radio', { name: v.modeMembers }) as HTMLInputElement;
    expect(all.checked).toBe(true);
    expect(all.disabled).toBe(false);
    expect(members.disabled).toBe(false);
    expect(screen.getByText(v.membersHint)).toBeTruthy();
  });

  it('is read-only for an admin', async () => {
    await renderSection(false, { ...baseState, canChange: false });
    expect((screen.getByRole('radio', { name: v.modeAll }) as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByRole('radio', { name: v.modeMembers }) as HTMLInputElement).disabled).toBe(true);
    expect(screen.getByText(v.adminReadOnly)).toBeTruthy();
  });

  it('is disabled with a server-settings note when locked', async () => {
    await renderSection(true, { ...baseState, locked: true, source: 'env' });
    expect((screen.getByRole('radio', { name: v.modeMembers }) as HTMLInputElement).disabled).toBe(true);
    expect(screen.getByText(v.locked)).toBeTruthy();
    expect(screen.queryByText(v.envInvalid)).toBeNull();
  });

  it('says the server value is invalid when envInvalid, not just "set from the server"', async () => {
    await renderSection(true, { ...baseState, mode: 'members', locked: true, source: 'env', envInvalid: true });
    expect(screen.getByText(v.envInvalid)).toBeTruthy();
    expect(screen.queryByText(v.locked)).toBeNull();
  });

  it('repairs a fallback by sending only the mode', async () => {
    await renderSection(true, { ...baseState, mode: 'members', source: 'fallback' });
    expect(screen.getByText(v.fallback)).toBeTruthy();
    updateVisibility.mockResolvedValue(json(200, { ...baseState, mode: 'members' }));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: v.repair }));
    });
    expect(updateVisibility).toHaveBeenCalledWith({ mode: 'members' });
    await waitFor(() => expect(screen.queryByText(v.fallback)).toBeNull());
  });

  it('opens the preview only for members, seed off by default, and sends planHash', async () => {
    await renderSection(true);
    expect(screen.queryByRole('alertdialog')).toBeNull();
    fireEvent.click(screen.getByRole('radio', { name: v.modeMembers }));
    const preview = within(await screen.findByRole('alertdialog'));

    expect(preview.getByText(translate('users.visibility.preview.zeroProjects', { count: 4 }))).toBeTruthy();
    expect(preview.getByText(translate('users.visibility.preview.noMembers', { count: 2 }))).toBeTruthy();
    expect(preview.getByText(translate('users.visibility.preview.shareLinks', { count: 0 }))).toBeTruthy();
    expect(preview.getByText(v.preview.zeroWarning)).toBeTruthy();
    expect(preview.getByText(v.preview.revokeNotice)).toBeTruthy();
    const seed = preview.getByRole('checkbox', { name: seedLabel(3) }) as HTMLInputElement;
    expect(seed.checked).toBe(false);
    // B-1833a: at 390px the parenthesised count must not break across lines.
    const seedCount = seed.closest('label')?.querySelector('.whitespace-nowrap');
    expect(seedCount?.textContent).toBe('(3 people)');
    // No live links: nothing to revoke, so no revoke checkbox.
    expect(preview.queryByRole('checkbox', { name: v.preview.revokeShareLinks })).toBeNull();

    updateVisibility.mockResolvedValue(json(200, { ...baseState, mode: 'members' }));
    await confirmPreview(preview);
    expect(updateVisibility).toHaveBeenCalledWith({
      mode: 'members', seedLaunchers: false, revokeShareLinks: false, planHash: 'hash-1',
    });
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect((screen.getByRole('radio', { name: v.modeMembers }) as HTMLInputElement).checked).toBe(true);
  });

  it('uses the after-seed zero count when seeding is on', async () => {
    const preview = await openPreview();
    fireEvent.click(preview.getByRole('checkbox', { name: seedLabel(3) }));
    expect(preview.getByText(translate('users.visibility.preview.zeroProjects', { count: 1 }))).toBeTruthy();
    expect(preview.getByText(v.preview.zeroWarning)).toBeTruthy();

    updateVisibility.mockResolvedValue(json(200, { ...baseState, mode: 'members' }));
    await confirmPreview(preview);
    expect(updateVisibility).toHaveBeenCalledWith({
      mode: 'members', seedLaunchers: true, revokeShareLinks: false, planHash: 'hash-1',
    });
  });

  it('leads with the members losing access and follows the seed choice', async () => {
    const preview = await openPreview();
    const lose = (count: number) => translate('users.visibility.preview.membersLosingAccess', { count });
    const items = preview.getAllByRole('listitem');
    expect(items[0].textContent).toBe(lose(6));
    fireEvent.click(preview.getByRole('checkbox', { name: seedLabel(3) }));
    expect(preview.getAllByRole('listitem')[0].textContent).toBe(lose(2));
    expect(preview.getByText(translate('users.visibility.preview.zeroProjects', { count: 1 }))).toBeTruthy();
  });

  it('hides the losing-access line when an older server omits it', async () => {
    const { membersLosingAccess: _a, membersLosingAccessAfterSeed: _b, ...olderImpact } = baseImpact;
    const preview = await openPreview({ ...baseState, impact: olderImpact });
    expect(preview.getAllByRole('listitem')).toHaveLength(3);
    expect(preview.queryByText(/at least one project/)).toBeNull();
  });

  it('returns focus to the members radio after Cancel on the preview', async () => {
    await renderSection(true);
    const members = screen.getByRole('radio', { name: v.modeMembers });
    members.focus();
    fireEvent.click(members);
    const preview = within(await screen.findByRole('alertdialog'));
    fireEvent.click(preview.getByRole('button', { name: v.cancel }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(members));
  });

  it('returns focus to the all radio after Escape on the plain confirm', async () => {
    await renderSection(true, { ...baseState, mode: 'members' });
    const all = screen.getByRole('radio', { name: v.modeAll });
    fireEvent.click(all);
    const confirm = await screen.findByTestId('confirm-dialog');
    expect(confirm.getAttribute('role')).toBe('alertdialog');
    (document.body as HTMLElement).focus();
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('confirm-dialog')).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(all));
  });

  it('drops the zero-projects warning when seeding leaves nobody without a project', async () => {
    const preview = await openPreview({
      ...baseState,
      impact: { ...baseImpact, membersWithZeroProjectsAfterSeed: 0 },
    });
    expect(preview.getByText(v.preview.zeroWarning)).toBeTruthy();
    fireEvent.click(preview.getByRole('checkbox', { name: seedLabel(3) }));
    expect(preview.queryByText(v.preview.zeroWarning)).toBeNull();
  });

  it('offers to revoke live share links, off by default, and says they stay readable', async () => {
    const preview = await openPreview({ ...baseState, impact: { ...baseImpact, activeShareLinks: 5 } });
    expect(preview.getByText(translate('users.visibility.preview.shareLinks', { count: 5 }))).toBeTruthy();
    const revoke = preview.getByRole('checkbox', { name: v.preview.revokeShareLinks }) as HTMLInputElement;
    expect(revoke.checked).toBe(false);
    expect(preview.getByText(v.preview.shareLinksStay)).toBeTruthy();

    fireEvent.click(revoke);
    expect(preview.queryByText(v.preview.shareLinksStay)).toBeNull();
    updateVisibility.mockResolvedValue(json(200, { ...baseState, mode: 'members' }));
    await confirmPreview(preview);
    expect(updateVisibility).toHaveBeenCalledWith({
      mode: 'members', seedLaunchers: false, revokeShareLinks: true, planHash: 'hash-1',
    });
  });

  it('describes the dialog, moves focus into it, and closes on Escape', async () => {
    const preview = await openPreview();
    const dialog = screen.getByRole('alertdialog');
    const describedBy = dialog.getAttribute('aria-describedby');
    expect(describedBy).toBeTruthy();
    expect(document.getElementById(describedBy as string)?.textContent).toBe(v.preview.revokeNotice);
    expect(preview.getByText(v.preview.title)).toBeTruthy();
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));

    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(updateVisibility).not.toHaveBeenCalled();
    expect((screen.getByRole('radio', { name: v.modeAll }) as HTMLInputElement).checked).toBe(true);
  });

  it('on a stale plan refetches, says so, and reopens the preview with the new numbers', async () => {
    const preview = await openPreview();
    updateVisibility.mockResolvedValueOnce(refusal(409, 'PROJECT_VISIBILITY_PLAN_STALE'));
    getVisibility.mockResolvedValue(json(200, {
      ...baseState,
      impact: { ...baseImpact, launchersToSeed: 7 },
      planHash: 'hash-2',
    }));
    await confirmPreview(preview);

    const reopened = within(await screen.findByRole('alertdialog'));
    expect(reopened.getByText(v.errors.stale)).toBeTruthy();
    expect(reopened.getByRole('checkbox', { name: seedLabel(7) })).toBeTruthy();

    updateVisibility.mockResolvedValue(json(200, { ...baseState, mode: 'members', planHash: 'hash-2' }));
    await confirmPreview(reopened);
    expect(updateVisibility).toHaveBeenLastCalledWith({
      mode: 'members', seedLaunchers: false, revokeShareLinks: false, planHash: 'hash-2',
    });
  });

  it('switching to all needs only a simple confirm and sends only the mode', async () => {
    await renderSection(true, { ...baseState, mode: 'members' });
    fireEvent.click(screen.getByRole('radio', { name: v.modeAll }));
    const confirm = await screen.findByTestId('confirm-dialog');
    expect(within(confirm).queryByRole('checkbox')).toBeNull();
    updateVisibility.mockResolvedValue(json(200, { ...baseState, mode: 'all' }));
    await act(async () => {
      fireEvent.click(within(confirm).getByRole('button', { name: v.confirmAll.confirm }));
    });
    expect(updateVisibility).toHaveBeenCalledWith({ mode: 'all' });
  });

  it('shows a mapped error when the server refuses', async () => {
    await renderSection(true, { ...baseState, mode: 'members' });
    fireEvent.click(screen.getByRole('radio', { name: v.modeAll }));
    const confirm = await screen.findByTestId('confirm-dialog');
    updateVisibility.mockResolvedValue(refusal(409, 'PROJECT_VISIBILITY_LOCKED'));
    await act(async () => {
      fireEvent.click(within(confirm).getByRole('button', { name: v.confirmAll.confirm }));
    });
    expect(await screen.findByText(v.errors.locked)).toBeTruthy();
  });

  it('words a rate-limit refusal whose code sits at the top level', async () => {
    await renderSection(true, { ...baseState, mode: 'members' });
    fireEvent.click(screen.getByRole('radio', { name: v.modeAll }));
    const confirm = await screen.findByTestId('confirm-dialog');
    updateVisibility.mockResolvedValue(json(429, { error: 'Too many requests', code: 'RATE_LIMITED' }));
    await act(async () => {
      fireEvent.click(within(confirm).getByRole('button', { name: v.confirmAll.confirm }));
    });
    expect(await screen.findByText(v.errors.rate_limited)).toBeTruthy();
  });

  it('refreshes when the visibility-changed event arrives', async () => {
    await renderSection(true);
    getVisibility.mockResolvedValue(json(200, { ...baseState, mode: 'members' }));
    await act(async () => {
      window.dispatchEvent(new CustomEvent('project:visibility-changed', { detail: { mode: 'members' } }));
    });
    await waitFor(() =>
      expect((screen.getByRole('radio', { name: v.modeMembers }) as HTMLInputElement).checked).toBe(true),
    );
  });
});

describe('visibility locale parity', () => {
  it('ships every users.visibility string in Arabic and English', () => {
    const keysOf = (node: unknown, prefix = ''): string[] =>
      Object.entries(node as Record<string, unknown>).flatMap(([key, value]) =>
        value && typeof value === 'object' ? keysOf(value, `${prefix}${key}.`) : [`${prefix}${key}`],
      );
    // Plural variants (_one, _few, ...) differ by language; compare base keys.
    const baseKeys = (node: unknown) =>
      [...new Set(keysOf(node).map((key) => key.replace(/_(zero|one|two|few|many|other)$/, '')))].sort();
    expect(baseKeys(arSettings.users.visibility)).toEqual(baseKeys(v));
  });

  it('promises exactly what the server closes', () => {
    expect(arSettings.users.visibility.preview.revokeNotice).toBe(
      'سيفقد الأعضاء غير المضافين الوصول فورًا، وتُغلق طرفياتهم ومحادثاتهم وأعمالهم الجارية في تلك المشاريع.',
    );
  });
});
