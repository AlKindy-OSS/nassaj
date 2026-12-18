/**
 * harnessAvailabilityLocaleKeys.test.ts — ADR-258 (T-2231): the owner's
 * harness switch (`settings:harnessAvailability.*`) and the read-only notice
 * (`chat:harnessDisabled.*`) are translated in every locale that ships the
 * namespace, not left to the English fallback.
 *
 *  - each locale carries exactly the English key set (no missing, no extra);
 *  - every value keeps the English `{{placeholders}}` verbatim;
 *  - no value outside English is the English text itself.
 *
 * RUNNER: NODE_ENV=test npx vitest run --configLoader runner src/i18n/harnessAvailabilityLocaleKeys.test.ts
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

const BLOCKS = [
  { namespace: 'settings', block: 'harnessAvailability' },
  { namespace: 'chat', block: 'harnessDisabled' },
] as const;

const load = (locale: string, namespace: string, block: string): Map<string, string> => {
  const tree = JSON.parse(readFileSync(path.join(localesDir, locale, `${namespace}.json`), 'utf8')) as Tree;
  return leafMap((tree[block] as Tree | undefined) ?? {});
};

const placeholders = (text: string) => (text.match(/\{\{\s*\w+\s*\}\}/g) ?? []).sort();

/** Short labels that are legitimately the same word in another language. */
const MAY_MATCH_ENGLISH = new Set<string>();

describe.each(BLOCKS)('$namespace:$block locale keys (ADR-258)', ({ namespace, block }) => {
  const english = load('en', namespace, block);
  const locales = readdirSync(localesDir).filter(
    (locale) => locale !== 'en' && existsSync(path.join(localesDir, locale, `${namespace}.json`)),
  );

  it('exists in English and Arabic', () => {
    expect(english.size).toBeGreaterThan(1);
    expect(locales).toContain('ar');
  });

  it.each(locales)('%s has exactly the English key set', (locale) => {
    expect([...load(locale, namespace, block).keys()].sort()).toEqual([...english.keys()].sort());
  });

  it.each(locales)('%s keeps every placeholder', (locale) => {
    const translated = load(locale, namespace, block);
    for (const [key, source] of english) {
      expect({ key, placeholders: placeholders(translated.get(key) ?? '') })
        .toEqual({ key, placeholders: placeholders(source) });
    }
  });

  it.each(locales)('%s is translated, not copied', (locale) => {
    const translated = load(locale, namespace, block);
    const copied = [...english].filter(([key, source]) => !MAY_MATCH_ENGLISH.has(key) && translated.get(key) === source);
    expect(copied.map(([key]) => key)).toEqual([]);
  });
});
