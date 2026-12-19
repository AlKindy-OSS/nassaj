/**
 * L2 (T-2236 follow-up): the retired member key `selected-provider` is wiped
 * once on app boot, so an old browser does not keep a value nothing reads.
 *
 * RUNNER: NODE_ENV=test npx vitest run --configLoader runner src/stores/retiredSelectedProviderKey.test.ts
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { removeRetiredSelectedProviderKey } from './retiredSelectedProviderKey';

afterEach(() => window.localStorage.clear());

describe('retired selected-provider key', () => {
  it('is removed, and other keys stay', () => {
    window.localStorage.setItem('selected-provider', 'codex');
    window.localStorage.setItem('claude-model', 'opus');
    removeRetiredSelectedProviderKey();
    expect(window.localStorage.getItem('selected-provider')).toBeNull();
    expect(window.localStorage.getItem('claude-model')).toBe('opus');
  });

  it('runs on app boot (main.jsx)', () => {
    const main = readFileSync(path.resolve(__dirname, '../main.jsx'), 'utf8');
    expect(main).toMatch(/^removeRetiredSelectedProviderKey\(\)/m);
  });
});
