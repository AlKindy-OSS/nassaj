/**
 * ADR-258 D6 / A3 (T-2231) — an old conversation of a harness the owner turned
 * off stays readable; the composer is replaced by a notice. A turn that is
 * still running keeps its composer (stop, steer and permission answers work,
 * A4), with the notice above it.
 */
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      options?.provider ? `${key}[${String(options.provider).replace(/[⁨⁩]/g, '')}]` : key,
  }),
}));

import { OWNER_TOGGLEABLE_HARNESS_IDS } from '../../../../../shared/harness-availability.contract';
import { harnessComposerMode } from '../../utils/harnessComposerMode';

import HarnessDisabledNotice from './HarnessDisabledNotice';

afterEach(cleanup);

describe('harnessComposerMode', () => {
  it.each(OWNER_TOGGLEABLE_HARNESS_IDS)('a session of switched-off %s is read-only when idle', (off) => {
    const enabled = OWNER_TOGGLEABLE_HARNESS_IDS.filter((id) => id !== off);
    expect(harnessComposerMode({ sessionProvider: off, enabled, runActive: false })).toBe('notice');
    expect(harnessComposerMode({ sessionProvider: off, enabled, runActive: true })).toBe('composer-with-notice');
    for (const other of enabled) {
      expect(harnessComposerMode({ sessionProvider: other, enabled, runActive: false })).toBe('composer');
    }
  });

  it('a new conversation (no session) and ids outside the switch keep the composer', () => {
    expect(harnessComposerMode({ sessionProvider: null, enabled: ['codex'], runActive: false })).toBe('composer');
    expect(harnessComposerMode({ sessionProvider: 'glm', enabled: ['codex'], runActive: false })).toBe('composer');
  });
});

describe('HarnessDisabledNotice', () => {
  it('names the harness and says the conversation stays readable', () => {
    render(<HarnessDisabledNotice providerName="Codex" />);
    const notice = screen.getByRole('status');
    expect(notice.textContent).toContain('harnessDisabled.notice[Codex]');
    expect(notice.textContent).toContain('harnessDisabled.next');
  });

  it('blames Windows, not the owner, for a harness that is not ready there', () => {
    render(<HarnessDisabledNotice providerName="Codex" notReadyOnWindows />);
    expect(screen.getByRole('status').textContent).toContain('harnessDisabled.windowsNotice[Codex]');
  });
});
