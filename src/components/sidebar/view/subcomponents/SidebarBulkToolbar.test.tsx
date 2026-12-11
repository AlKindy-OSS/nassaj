import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import arSidebar from '../../../../i18n/locales/ar/sidebar.json';
import deSidebar from '../../../../i18n/locales/de/sidebar.json';
import enSidebar from '../../../../i18n/locales/en/sidebar.json';
import faSidebar from '../../../../i18n/locales/fa/sidebar.json';
import idSidebar from '../../../../i18n/locales/id/sidebar.json';
import itSidebar from '../../../../i18n/locales/it/sidebar.json';
import jaSidebar from '../../../../i18n/locales/ja/sidebar.json';
import koSidebar from '../../../../i18n/locales/ko/sidebar.json';
import ruSidebar from '../../../../i18n/locales/ru/sidebar.json';
import trSidebar from '../../../../i18n/locales/tr/sidebar.json';
import urSidebar from '../../../../i18n/locales/ur/sidebar.json';
import zhCnSidebar from '../../../../i18n/locales/zh-CN/sidebar.json';


import SidebarBulkToolbar from './SidebarBulkToolbar';

afterEach(cleanup);

type ToolbarProps = ComponentProps<typeof SidebarBulkToolbar>;

function renderToolbar(overrides: Partial<ToolbarProps> = {}) {
  const props: ToolbarProps = {
    kind: 'sessions',
    selectedCount: 2,
    visibleCount: 3,
    allVisibleSelected: false,
    isArchived: false,
    isBusy: false,
    isAvailable: true,
    onSelectAll: vi.fn(),
    onDeselectAll: vi.fn(),
    onExit: vi.fn(),
    onAction: vi.fn(),
    ...overrides,
  };
  const view = render(<SidebarBulkToolbar {...props} />);
  return { ...view, props };
}

const actionLabels = (container: HTMLElement) => [...container.querySelectorAll<HTMLButtonElement>('[data-bulk-action]')]
  .map((button) => button.getAttribute('aria-label'));

describe('SidebarBulkToolbar', () => {
  it('shows every session action directly, without a hidden menu', () => {
    const { container } = renderToolbar();
    expect(actionLabels(container)).toEqual(['Archive', 'Close', 'Reopen', 'Delete']);
    expect(screen.queryByRole('button', { name: 'More actions' })).toBeNull();
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('shows restore and delete only for archived items', () => {
    const { container } = renderToolbar({ isArchived: true });
    expect(actionLabels(container)).toEqual(['Restore', 'Delete']);
  });

  it('shows archive and delete for projects', () => {
    const { container } = renderToolbar({ kind: 'projects' });
    expect(actionLabels(container)).toEqual(['Archive', 'Delete']);
  });

  it('keeps delete last, destructive, and wired to the permanent-delete contract', () => {
    const { props } = renderToolbar();
    const remove = screen.getByRole('button', { name: 'Delete' });
    expect(remove.className).toContain('text-destructive');
    fireEvent.click(remove);
    expect(props.onAction).toHaveBeenCalledWith('delete_permanently');
    fireEvent.click(screen.getByRole('button', { name: 'Reopen' }));
    expect(props.onAction).toHaveBeenCalledWith('reopen');
  });

  it('shows the count once with an exit control', () => {
    const { props } = renderToolbar();
    expect(screen.getAllByText(/selected$/)).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Exit selection' }));
    expect(props.onExit).toHaveBeenCalledOnce();
  });

  it('flips the select-all toggle label with the selection state', () => {
    const first = renderToolbar();
    fireEvent.click(screen.getByRole('button', { name: 'Select all' }));
    expect(first.props.onSelectAll).toHaveBeenCalledOnce();
    expect(screen.queryByRole('button', { name: 'Deselect all' })).toBeNull();
    first.unmount();

    const second = renderToolbar({ allVisibleSelected: true, selectedCount: 3 });
    fireEvent.click(screen.getByRole('button', { name: 'Deselect all' }));
    expect(second.props.onDeselectAll).toHaveBeenCalledOnce();
    expect(screen.queryByRole('button', { name: 'Select all' })).toBeNull();
  });

  it('disables actions with a reason while the server cannot apply them', () => {
    renderToolbar({ selectedCount: 0, isAvailable: false });
    const archive = screen.getByRole('button', { name: 'Archive' }) as HTMLButtonElement;
    expect(archive.disabled).toBe(true);
    expect(archive.title).toContain('unavailable');
    expect((screen.getByRole('button', { name: 'Delete' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/Bulk changes are unavailable/)).not.toBeNull();
  });

  it('disables the select-all toggle while busy or with nothing visible', () => {
    renderToolbar({ visibleCount: 0 });
    expect((screen.getByRole('button', { name: 'Select all' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('fits one 44px rail with icon-only actions that keep 44px touch targets', () => {
    const { container } = renderToolbar();
    const toolbar = screen.getByRole('toolbar');
    expect(toolbar.className).toContain('h-11');
    expect(container.querySelectorAll('[role="toolbar"] > *')).toHaveLength(1);
    for (const name of ['Exit selection', 'Select all', 'Archive', 'Close', 'Reopen', 'Delete']) {
      const button = screen.getByRole('button', { name });
      expect(button.textContent).toBe('');
      // h-9 (36px) + 4px ::before above and below = 44px; w-10 (40px) + 2px each side = 44px.
      expect(button.className).toContain('h-9');
      expect(button.className).toContain('w-10');
      expect(button.className).toContain('before:-inset-y-1');
      expect(button.className).toContain('before:-inset-x-0.5');
    }
  });

  it('keeps the unavailable reason out of the layout but tied to the actions', () => {
    renderToolbar({ isAvailable: false });
    const reason = screen.getByText(/Bulk changes are unavailable/);
    expect(reason.className).toContain('sr-only');
    expect(screen.getByRole('button', { name: 'Archive' }).getAttribute('aria-describedby')).toBe(reason.id);
  });

  it('provides every bulk label in every bundled sidebar locale', () => {
    const locales = [arSidebar, deSidebar, enSidebar, faSidebar, idSidebar, itSidebar, jaSidebar, koSidebar, ruSidebar, trSidebar, urSidebar, zhCnSidebar];
    for (const locale of locales) {
      expect(Object.keys(locale.bulk ?? {}).sort()).toEqual(Object.keys(enSidebar.bulk).sort());
    }
    expect(arSidebar.bulk.reopen).toBe('إعادة فتح');
    expect(arSidebar.bulk.delete).toBe('حذف');
  });
});
