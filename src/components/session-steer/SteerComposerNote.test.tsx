import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

import i18n from '../../i18n/config.js';
import ar from '../../i18n/locales/ar/chat.json';
import en from '../../i18n/locales/en/chat.json';
import type { SteerRejectCode } from '../../../shared/session-steer.contract';

import SteerComposerNote from './SteerComposerNote';

beforeAll(async () => {
  await i18n.init();
  await i18n.changeLanguage('en');
});
afterEach(() => cleanup());

describe('SteerComposerNote', () => {
  it('tells the steering member whose name it runs under and that changes need that person (T-2126)', () => {
    render(<SteerComposerNote starterName="Sara" />);
    const note = screen.getByTestId('steer-composer-note');
    expect(note.textContent).toBe('Runs under Sara’s name.');
    expect(note.textContent).not.toMatch(/\/steer/);
  });

  it('the Arabic line is the owner-approved wording', () => {
    expect(ar.steer.composerNote).toBe('يُنفَّذ باسم {{starter}}');
  });

  it.each(['en', 'ar'])('announces a cancellable send without stealing composer focus (%s)', async (lang) => {
    await i18n.changeLanguage(lang);
    const copy = lang === 'ar' ? ar.steer : en.steer;
    const cancel = vi.fn();
    const note = (status: null | 'waiting' | 'cancelled') => <>
      <SteerComposerNote starterName={null} peerSendStatus={status} onCancel={cancel} />
      <textarea defaultValue="راجع الرد" />
    </>;
    const view = render(note(null));
    const input = screen.getByRole('textbox');
    input.focus();
    view.rerender(note('waiting'));
    expect(document.activeElement).toBe(input);
    expect(screen.getByRole('status').textContent).toBe(copy.peerWaiting);
    fireEvent.click(screen.getByRole('button', { name: copy.cancelPeerSend }));
    expect(cancel).toHaveBeenCalledTimes(1);
    view.rerender(note('cancelled'));
    expect(screen.getByRole('status').textContent).toBe(copy.peerCancelled);
    expect(screen.queryByRole('button')).toBeNull();
    expect(input.textContent).toBe('راجع الرد');
  });
});

/** Every refusal the server can send has a plain message in both languages. */
const REJECT_CODES: Record<SteerRejectCode, true> = {
  peer_turn_active: true,
  invalid_request: true, not_writable: true, steer_unsupported: true, turn_not_active: true,
  starter_unknown: true, plan_mode: true, steer_unavailable: true,
  steer_not_consented: true, steer_rate_limited: true,
  steer_turn_limit: true, steer_queue_full: true, text_empty: true, text_too_long: true,
  image_rejected: true, file_rejected: true, attachments_too_long: true, duplicate: true, turn_aborted: true, internal_error: true,
};

describe('steer refusal messages', () => {
  it('cover every SteerRejectCode in ar and en', () => {
    for (const code of Object.keys(REJECT_CODES)) {
      expect((ar.steer.errors as Record<string, string>)[code], `ar ${code}`).toBeTruthy();
      expect((en.steer.errors as Record<string, string>)[code], `en ${code}`).toBeTruthy();
    }
  });
});
