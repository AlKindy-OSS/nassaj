/**
 * B-213 Stage 1 (review M4): STOP on a reply that outlived a restart, for a provider
 * whose CLI is not proven to stop on SIGINT, reads as one plain sentence ("still working,
 * cannot be stopped from here") in both UI languages, never as the generic error.
 */
import { describe, expect, it } from 'vitest';

import ar from '../../../i18n/locales/ar/chat.json';
import en from '../../../i18n/locales/en/chat.json';

import { SERVER_ERROR_CODE_KEYS, resolveServerErrorMessage } from './serverErrorMessage';

const translate = (locale: typeof en | typeof ar) => (key: string, opts?: Record<string, unknown>) => {
  const value = key.split('.').reduce<unknown>((node, part) =>
    node && typeof node === 'object' ? (node as Record<string, unknown>)[part] : undefined, locale);
  return typeof value === 'string' ? value : String(opts?.defaultValue ?? key);
};

describe('orphan_run_unstoppable', () => {
  it('has its own self-explaining sentence in ar and en', () => {
    expect(SERVER_ERROR_CODE_KEYS.orphan_run_unstoppable).toBe('serverError.orphan_run_unstoppable');
    for (const locale of [ar, en]) {
      const text = resolveServerErrorMessage({ code: 'orphan_run_unstoppable' }, translate(locale), 'abort_failed');
      expect(text).not.toContain('orphan_run_unstoppable');
      expect(text.length).toBeGreaterThan(20);
    }
    expect(resolveServerErrorMessage({ code: 'orphan_run_unstoppable' }, translate(ar), 'abort_failed')).toMatch(/يعمل/u);
  });
});
