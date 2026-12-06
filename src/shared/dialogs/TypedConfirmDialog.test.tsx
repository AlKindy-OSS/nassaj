/**
 * RUNNER: vitest — jsdom.
 * B-1880 / ADR-241 D10: a hard delete is confirmed by typing a phrase. The
 * destructive button stays disabled until the typed text matches after the
 * shared normalization (diacritics, tatweel, invisible characters).
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { DialogHost } from './DialogHost';
import { resetDialogsForTests, typedConfirmDialog } from './dialogService';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { count?: number }) =>
      (options?.count === undefined ? key : `${key}:${options.count}`),
  }),
}));

afterEach(() => {
  act(() => resetDialogsForTests());
  cleanup();
});

const COUNTS = { sessions: 3, teamMessages: 2, peerMessages: 0, scheduled: 1 };

function open(phrase: string, counts = COUNTS) {
  let answer!: Promise<string | null>;
  act(() => {
    answer = typedConfirmDialog({
      title: 'Delete conversation',
      message: 'The conversation is deleted for good.',
      phrase,
      counts,
      confirmLabel: 'Delete permanently',
    });
  });
  return () => answer;
}

const input = () => screen.getByRole('textbox') as HTMLInputElement;
const confirmButton = () => screen.getByRole('button', { name: 'Delete permanently' }) as HTMLButtonElement;

describe('typed delete confirmation dialog', () => {
  it('keeps the destructive button disabled until the phrase matches', async () => {
    render(<DialogHost />);
    const answer = open('Weekly report');
    await screen.findByRole('alertdialog');
    expect(confirmButton().disabled).toBe(true);

    fireEvent.change(input(), { target: { value: 'Weekly' } });
    expect(confirmButton().disabled).toBe(true);
    fireEvent.change(input(), { target: { value: '  weekly   REPORT ' } });
    expect(confirmButton().disabled).toBe(false);

    fireEvent.click(confirmButton());
    expect(await answer()).toBe('  weekly   REPORT ');
  });

  it('accepts Arabic typed with diacritics, tatweel and invisible characters', async () => {
    render(<DialogHost />);
    const answer = open('تقرير الأسبوع');
    await screen.findByRole('alertdialog');
    fireEvent.change(input(), { target: { value: 'تقرير الأسبو' } });
    expect(confirmButton().disabled).toBe(true);

    const decorated = '‏تَقْـرِيـر​ الأُسْـبُوع⁦';
    fireEvent.change(input(), { target: { value: decorated } });
    expect(confirmButton().disabled).toBe(false);
    fireEvent.click(confirmButton());
    expect(await answer()).toBe(decorated);
  });

  it('submits with Enter only when the phrase matches', async () => {
    render(<DialogHost />);
    const answer = open('alpha');
    await screen.findByRole('alertdialog');
    fireEvent.change(input(), { target: { value: 'alph' } });
    fireEvent.submit(input());
    expect(screen.queryByRole('alertdialog')).not.toBeNull();
    fireEvent.change(input(), { target: { value: 'alpha' } });
    fireEvent.submit(input());
    expect(await answer()).toBe('alpha');
  });

  it('cancels with Escape and resolves null', async () => {
    render(<DialogHost />);
    const answer = open('alpha');
    await screen.findByRole('alertdialog');
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(await answer()).toBeNull();
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  });

  it('labels the input, focuses it, and shows the phrase, counts and the files-kept note', async () => {
    render(<DialogHost />);
    open('Weekly report');
    const dialog = await screen.findByRole('alertdialog');
    const field = screen.getByLabelText('hardDelete.typeToConfirm');
    expect(field).toBe(input());
    await waitFor(() => expect(document.activeElement).toBe(field));

    const phrase = screen.getByTestId('typed-confirm-phrase');
    expect(phrase.textContent).toBe('Weekly report');
    expect(phrase.className).toContain('select-all');
    expect(field.getAttribute('aria-describedby')).toContain(phrase.id);

    expect(dialog.textContent).toContain('hardDelete.counts.sessions:3');
    expect(dialog.textContent).toContain('hardDelete.counts.teamMessages:2');
    expect(dialog.textContent).toContain('hardDelete.counts.scheduled:1');
    expect(dialog.textContent).not.toContain('hardDelete.counts.peerMessages');
    expect(dialog.textContent).toContain('hardDelete.filesKept');
  });

  it('copies the phrase to the clipboard', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    render(<DialogHost />);
    open('Weekly report');
    await screen.findByRole('alertdialog');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'hardDelete.copyPhrase' })); });
    expect(writeText).toHaveBeenCalledWith('Weekly report');
  });
});
