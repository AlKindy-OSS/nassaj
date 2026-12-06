import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

/**
 * Focus zoom on touch browsers (B-560 follow-up).
 *
 * - iOS WebKit zooms into a focused field whose font is under 16px, so the iOS
 *   `@supports (-webkit-touch-callout: none)` block forces 16px on text fields,
 *   the @mention mirror layer and the send-key hint that matches it.
 * - Gecko (Firefox for Android) never checks font-size: ZoomToFocusedInput with
 *   ONLY_ZOOM_TO_DEFAULT_SCALE only raises the scale to 1 when it is below 1
 *   (Bug 1250614). A blanket touch-device 16px rule does nothing there, so it
 *   must not come back; the fix is `minimum-scale=1` plus no document overflow.
 * - The viewport must stay pinch-zoomable in (no maximum-scale / user-scalable).
 */
const css = readFileSync(join(__dirname, '../index.css'), 'utf8');
const html = readFileSync(join(__dirname, '../../index.html'), 'utf8');

/** Returns the bodies of every at-rule block whose prelude matches `prelude` (global regex). */
function atRuleBodies(prelude: RegExp): string[] {
  const bodies: string[] = [];
  for (const match of css.matchAll(prelude)) {
    const open = css.indexOf('{', match.index);
    let depth = 0;
    for (let i = open; i < css.length; i += 1) {
      if (css[i] === '{') depth += 1;
      else if (css[i] === '}' && --depth === 0) {
        bodies.push(css.slice(open + 1, i));
        break;
      }
    }
  }
  return bodies;
}

const IOS_FIELDS_16PX =
  /input:not\(\[type="checkbox"\]\):not\(\[type="radio"\]\):not\(\[type="range"\]\),\s*textarea\s*,\s*select\s*,\s*\.chat-input-placeholder\s*,\s*\.chat-input-hint\s*\{\s*font-size:\s*16px\s*!important;/;

const viewportContent = (): string =>
  html.match(/<meta[^>]+name="viewport"[^>]+content="([^"]*)"/)?.[1] ?? '';

describe('touch focus-zoom guard', () => {
  it('forces 16px on iOS text fields, sparing checkbox/radio/range; mirror and hint follow', () => {
    const ios = atRuleBodies(/@supports\s*\(-webkit-touch-callout:\s*none\)\s*\{/g);
    expect(ios.some((body) => IOS_FIELDS_16PX.test(body))).toBe(true);
  });

  it('does not force 16px on every touch text field (Gecko ignores font-size; it only resized the UI)', () => {
    // Targeted per-component sizing (e.g. the sidebar rename input) is fine; a blanket
    // `textarea`/`input` selector under a coarse-pointer media query is the reverted guard.
    const blanket = /(^|[\s,}])(textarea|input(:not\([^)]*\))*)\s*[,{][^}]*font-size:\s*16px/;
    const touch = atRuleBodies(/@media[^{]*pointer:\s*coarse[^{]*\{/g);
    expect(touch.filter((body) => blanket.test(body))).toEqual([]);
  });

  it('pins minimum-scale=1 so Gecko never starts below scale 1 and zooms on focus', () => {
    expect(viewportContent()).toMatch(/(^|,)\s*minimum-scale=1(\.0)?\s*(,|$)/);
  });

  it('does not lock the viewport: pinch-zoom in stays allowed', () => {
    const viewport = viewportContent();
    expect(viewport).not.toBe('');
    expect(viewport).not.toMatch(/maximum-scale/);
    expect(viewport).not.toMatch(/user-scalable/);
  });
});
