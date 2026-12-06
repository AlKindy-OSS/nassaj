import { describe, expect, it } from 'vitest';

import en from '../../../../i18n/locales/en/chat.json';
import ar from '../../../../i18n/locales/ar/chat.json';

import { noticeText } from './noticeText';

const t = ((key: string) => `t:${key}`) as never;

describe('noticeText: redaction hook drift (T-1801 M6, qa T5)', () => {
  it('translates the drift notice instead of showing the server text', () => {
    expect(noticeText({ noticeCode: 'redaction_hook_drift', content: 'server text' }, t)).toBe('t:chatNotice.redactionHookDrift');
  });

  it('has an English and an Arabic text', () => {
    expect(en.chatNotice.redactionHookDrift).toMatch(/owner/);
    expect(ar.chatNotice.redactionHookDrift).toMatch(/المالك/);
  });
});
