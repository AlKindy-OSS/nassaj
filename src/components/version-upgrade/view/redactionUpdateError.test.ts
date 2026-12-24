/** T-2273: an update refused because the new version would not hide secrets explains itself to the owner. */
import { describe, expect, it } from 'vitest';

import ar from '../../../i18n/locales/ar/common.json';
import en from '../../../i18n/locales/en/common.json';

describe('candidate_redaction_failed', () => {
  it('has a title and a hint in both languages: nothing was installed, and what to do', () => {
    const [arText, enText] = [ar, en].map((locale) => locale.versionUpdate.errorCodes.candidate_redaction_failed);
    expect(enText.title).toMatch(/hide secrets/);
    expect(arText.title).toMatch(/إخفاء الأسرار/);
    expect(enText.hint).toMatch(/running version is unchanged/);
    expect(arText.hint).toMatch(/بقي الإصدار العامل كما هو/);
  });
});
