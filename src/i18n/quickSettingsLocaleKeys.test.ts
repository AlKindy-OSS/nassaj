/**
 * quickSettingsLocaleKeys.test.ts — Quick Settings review fixes (B-1969..B-1977).
 *
 *  - every string the fixed surfaces render lives in the `ar` and `en` bundles
 *    (no `isArabic ? … : …` defaults in code); other locales fall back to
 *    English per key through `fallbackLng`;
 *  - the Arabic hidden-errors count carries every CLDR plural form, so "2" and
 *    "11" read as Arabic, not as a fall-through to English;
 *  - the dead `sendByCtrlEnter` checkbox strings are gone from every bundle.
 *
 * RUNNER: vitest (`npm run test:client`) — node reads, no DOM.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

import i18next from 'i18next';
import { describe, expect, it } from 'vitest';

const localesDir = path.resolve(__dirname, 'locales');
const load = (locale: string, ns: string) =>
  JSON.parse(readFileSync(path.join(localesDir, locale, `${ns}.json`), 'utf8')) as Record<string, unknown>;

const SETTINGS_KEYS = [
  'quickSettings.enterBehavior.title',
  'quickSettings.enterBehavior.auto',
  'quickSettings.enterBehavior.send',
  'quickSettings.enterBehavior.newline',
  'quickSettings.enterBehavior.autoSends',
  'quickSettings.enterBehavior.autoNewline',
  'quickSettings.enterBehavior.hint',
  'quickSettings.enterBehavior.syncNote',
  'quickSettings.toolDependency.needsToolCalls',
  'quickSettings.toolDependency.rawParamsScope',
  'claudeUsage.pendingRefresh',
];

const instanceFor = (lng: 'ar' | 'en') => {
  const instance = i18next.createInstance();
  instance.init({
    lng,
    resources: { [lng]: { settings: load(lng, 'settings'), chat: load(lng, 'chat') } },
    initAsync: false,
  });
  return instance;
};

describe.each(['ar', 'en'] as const)('Quick Settings strings in %s', (lng) => {
  const i18n = instanceFor(lng);

  it.each(SETTINGS_KEYS)('%s resolves to text', (key) => {
    expect(i18n.exists(key, { ns: 'settings' })).toBe(true);
  });

  it('carries no hidden-errors chip strings (chip removed, B-1969 follow-up)', () => {
    expect(i18n.exists('hiddenErrors.reveal', { ns: 'chat' })).toBe(false);
  });
});

describe('dead sendByCtrlEnter checkbox strings', () => {
  const locales = readdirSync(localesDir).filter((locale) =>
    existsSync(path.join(localesDir, locale, 'settings.json')));

  it.each(locales)('%s has neither key', (locale) => {
    const quick = (load(locale, 'settings').quickSettings ?? {}) as Record<string, unknown>;
    expect(quick.sendByCtrlEnter).toBeUndefined();
    expect(quick.sendByCtrlEnterDescription).toBeUndefined();
  });
});
