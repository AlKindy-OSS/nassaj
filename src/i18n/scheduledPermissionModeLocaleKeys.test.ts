/**
 * B-2043 (owner 2026-12-17): the scheduled-message permission mode label ships
 * in every locale that has the chat namespace. Arabic is translated; the other
 * non-English locales carry the English copy until they are translated.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

const localesDir = path.resolve(__dirname, 'locales');
const KEYS = ['label', 'unattendedWarning'] as const;

const block = (locale: string): Record<string, unknown> => {
  const chat = JSON.parse(readFileSync(path.join(localesDir, locale, 'chat.json'), 'utf8'));
  return chat?.scheduled?.permissionMode ?? {};
};

describe('chat:scheduled.permissionMode locale keys (B-2043)', () => {
  const english = block('en');
  const locales = readdirSync(localesDir).filter((locale) => existsSync(path.join(localesDir, locale, 'chat.json')));

  it('has English copy for every key', () => {
    for (const key of KEYS) expect(typeof english[key] === 'string' && (english[key] as string).length > 0).toBe(true);
  });

  it.each(locales)('%s carries every key', (locale) => {
    const values = block(locale);
    expect(Object.keys(values).sort()).toEqual([...KEYS].sort());
    for (const key of KEYS) expect(typeof values[key]).toBe('string');
  });

  it('is translated into Arabic', () => {
    const arabic = block('ar');
    for (const key of KEYS) expect(arabic[key]).toMatch(/[؀-ۿ]/);
  });
});
