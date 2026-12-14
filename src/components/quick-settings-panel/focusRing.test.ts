/**
 * B-1972: a tap on a Quick Settings checkbox must not leave the gold focus ring
 * stuck on it. The ring belongs to keyboard focus only (`:focus-visible`).
 *
 * RUNNER: vitest (`npm run test:client`) — node reads, no DOM.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { CHECKBOX_CLASS } from './constants';

describe('checkbox focus ring (B-1972)', () => {
  it('the Quick Settings checkbox rings on keyboard focus only', () => {
    expect(CHECKBOX_CLASS).toContain('focus-visible:ring-2');
    expect(CHECKBOX_CLASS.split(/\s+/).some((name) => name.startsWith('focus:'))).toBe(false);
  });

  it('the global checkbox outline uses :focus-visible, not :focus', () => {
    const css = readFileSync(path.resolve(__dirname, '../../index.css'), 'utf8');
    expect(css).not.toMatch(/input\[type="checkbox"\]:focus\s*\{/);
    expect(css).toMatch(/input\[type="checkbox"\]:focus-visible\s*\{/);
  });
});
