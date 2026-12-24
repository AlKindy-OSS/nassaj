// ADR-281: the bell always shows, so its panel and the reminders are translated in every locale.
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const LOCALES = path.resolve(__dirname, 'locales');
const load = (locale: string) => JSON.parse(readFileSync(path.join(LOCALES, locale, 'common.json'), 'utf8')) as
  Record<'notificationCenter' | 'reminders', Record<string, string>>;
const locales = readdirSync(LOCALES);
const en = load('en');

describe('notification center strings', () => {
  it('covers twelve locales', () => expect(locales).toHaveLength(12));

  it.each(locales)('%s has every key, every plural form and its own words', (locale) => {
    const own = load(locale);
    expect(Object.keys(own.reminders)).toEqual(Object.keys(en.reminders));
    const forms = new Intl.PluralRules(locale).resolvedOptions().pluralCategories.map((form) => `bellLabel_${form}`);
    const plain = Object.keys(en.notificationCenter).filter((key) => !key.startsWith('bellLabel_'));
    expect(Object.keys(own.notificationCenter).sort()).toEqual([...plain, ...forms].sort());
    expect(own.reminders.announce).toContain('{{text}}');
    if (locale !== 'en') {
      for (const block of ['notificationCenter', 'reminders'] as const) {
        for (const key of Object.keys(own[block])) expect(own[block][key]).not.toBe(en[block][key]);
      }
    }
  });
});
