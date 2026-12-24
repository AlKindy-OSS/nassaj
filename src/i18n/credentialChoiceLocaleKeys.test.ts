/**
 * Every `credentialChoice.*` key the interface asks for exists in every locale (T-2260 walk:
 * a new chat's quick settings showed the bare key). A key built from a template needs its group.
 * RUNNER: vitest.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

const SRC = path.resolve(import.meta.dirname, '..');
const LOCALES = path.join(SRC, 'i18n', 'locales');

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const file = path.join(dir, name);
    if (statSync(file).isDirectory()) return name === 'locales' ? [] : sources(file);
    return /\.tsx?$/.test(name) && !name.includes('.test.') ? [file] : [];
  });
}

const used = [...new Set(sources(SRC).flatMap((file) =>
  [...readFileSync(file, 'utf8').matchAll(/['"`](credentialChoice\.[A-Za-z_.]+)/g)].map((match) => match[1])))].sort();

const valueAt = (tree: unknown, key: string): unknown =>
  key.split('.').filter(Boolean).reduce<unknown>((node, part) => (node as Record<string, unknown> | undefined)?.[part], tree);

describe('credentialChoice locale keys', () => {
  it('finds the keys in use', () => {
    expect(used).toContain('credentialChoice.noKeyUsage');
    expect(used.length).toBeGreaterThan(20);
  });

  it.each(readdirSync(LOCALES).filter((locale) => existsSync(path.join(LOCALES, locale, 'chat.json'))))('%s has every key in use', (locale) => {
    const chat = JSON.parse(readFileSync(path.join(LOCALES, locale, 'chat.json'), 'utf8')) as unknown;
    const missing = used.filter((key) => (key.endsWith('.')
      ? typeof valueAt(chat, key) !== 'object'
      : typeof valueAt(chat, key) !== 'string'));
    expect(missing).toEqual([]);
  });
});
