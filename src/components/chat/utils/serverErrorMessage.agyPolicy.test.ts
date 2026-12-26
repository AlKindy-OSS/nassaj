/** B-2205: every refusal of a guarded Antigravity turn names its reason, in the member's language. */
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { getHiddenErrorIndexes } from '../view/subcomponents/hideErrors';

import { resolveServerErrorMessage, SERVER_ERROR_CODE_KEYS } from './serverErrorMessage';

const LOCALES = path.resolve(__dirname, '../../../i18n/locales');
const locales = readdirSync(LOCALES);
const notices = (locale: string): Record<string, string> =>
  JSON.parse(readFileSync(path.join(LOCALES, locale, 'common.json'), 'utf8')).chatNotice;
// Read as text: the client's TypeScript project does not cover server files.
const SERVER = path.resolve(__dirname, '../../../../server/modules/providers/list/antigravity/agy-policy-refusal.ts');
const codes = [...new Set(readFileSync(SERVER, 'utf8').match(/agy_policy_[a-z_]+/gu))];
const sentence = (locale: string, code: string) =>
  resolveServerErrorMessage({ code }, (key) => notices(locale)[key.replace('common:chatNotice.', '')] ?? key);

describe('agy_policy_* refusals (B-2205)', () => {
  it.each(locales)('%s: each code reads as its own sentence, without a code', (locale) => {
    const texts = codes.map((code) => sentence(locale, code));
    expect(new Set(texts).size).toBe(codes.length);
    texts.forEach((text, index) => {
      expect(text).toContain('Antigravity');
      expect(text).not.toContain('agy_policy');
      if (locale !== 'en') expect(text).not.toBe(sentence('en', codes[index]));
    });
  });

  it('maps every server code and keeps the refusal visible with "Hide errors" on', () => {
    expect(codes).toHaveLength(6);
    expect(codes.filter((code) => !SERVER_ERROR_CODE_KEYS[code])).toEqual([]);
    const rows = codes.map((errorCode) => ({ type: 'error', errorCode }));
    expect(getHiddenErrorIndexes(rows as never, true).size).toBe(0);
  });
});
