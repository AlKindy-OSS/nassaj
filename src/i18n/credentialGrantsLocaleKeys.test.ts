/**
 * credentialGrantsLocaleKeys.test.ts — T-1680: the credential-sharing section
 * (`settings:credentialGrants.*`) is translated in every locale that ships a
 * `settings.json`, instead of falling back to English per key.
 *
 *  - each locale carries exactly the English key set (no missing, no extra);
 *  - every value keeps the English interpolation placeholders verbatim
 *    (`{{member}}`, `{{owner}}`), so the name still lands in the sentence;
 *  - no value is left as the English text itself (an untranslated copy).
 *
 * RUNNER: vitest (`npm run test:client`) — node reads, no DOM.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

const localesDir = path.resolve(__dirname, 'locales');
type Tree = { [key: string]: string | Tree };

function leafMap(tree: Tree, prefix = ''): Map<string, string> {
  const out = new Map<string, string>();
  for (const [key, value] of Object.entries(tree)) {
    if (typeof value === 'string') out.set(prefix + key, value);
    else for (const [k, v] of leafMap(value, `${prefix}${key}.`)) out.set(k, v);
  }
  return out;
}

const loadGrants = (locale: string): Map<string, string> => {
  const settings = JSON.parse(
    readFileSync(path.join(localesDir, locale, 'settings.json'), 'utf8'),
  ) as Tree;
  return leafMap((settings.credentialGrants as Tree | undefined) ?? {});
};

const placeholders = (text: string) => (text.match(/\{\{\s*\w+\s*\}\}/g) ?? []).sort();

/** Brand or technical terms that may legitimately stay identical to English. */
const MAY_MATCH_ENGLISH = new Set<string>();

const english = loadGrants('en');
const locales = readdirSync(localesDir).filter(
  (locale) => locale !== 'en' && existsSync(path.join(localesDir, locale, 'settings.json')),
);

describe('credentialGrants locale keys (T-1680)', () => {
  it('covers the seven locales that used to fall back to English', () => {
    expect(locales).toEqual(expect.arrayContaining(['de', 'it', 'ja', 'ko', 'ru', 'tr', 'zh-CN']));
    expect(english.size).toBeGreaterThan(10);
  });

  it.each(locales)('%s has exactly the English key set', (locale) => {
    expect([...loadGrants(locale).keys()].sort()).toEqual([...english.keys()].sort());
  });

  it.each(locales)('%s keeps every interpolation placeholder', (locale) => {
    const translated = loadGrants(locale);
    for (const [key, source] of english) {
      expect({ key, placeholders: placeholders(translated.get(key) ?? '') })
        .toEqual({ key, placeholders: placeholders(source) });
    }
  });

  it.each(locales)('%s does not copy the English text', (locale) => {
    const translated = loadGrants(locale);
    const copied = [...english].filter(
      ([key, source]) => !MAY_MATCH_ENGLISH.has(key) && translated.get(key) === source,
    );
    expect(copied.map(([key]) => key)).toEqual([]);
  });
});
