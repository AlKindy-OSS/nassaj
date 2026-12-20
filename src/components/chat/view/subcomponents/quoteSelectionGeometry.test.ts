/**
 * T-2201 — toolbar placement against a selection: start edge per direction,
 * touch clearance, flipping when there is no room, staying inside the window.
 * Run: NODE_ENV=test npx vitest run src/components/chat/view/subcomponents/quoteSelectionGeometry.test.ts
 */
import { describe, expect, it } from 'vitest';

import { placeQuoteToolbar } from './quoteSelectionGeometry';
import type { SelectionAnchor } from './quoteSelectionGeometry';

const SIZE = { width: 200, height: 40 };
const VIEWPORT = { width: 1000, height: 800 };
const anchor = (over: Partial<SelectionAnchor> = {}): SelectionAnchor => ({
  firstLineTop: 300, firstLineStart: 400, boxTop: 300, boxBottom: 360, boxCenter: 500,
  limitTop: 50, limitBottom: 750, byTouch: false, isRtl: false, ...over,
});

describe('placeQuoteToolbar', () => {
  it('LTR mouse: above the first line, starting at its start edge', () => {
    expect(placeQuoteToolbar(anchor(), SIZE, VIEWPORT)).toEqual({ x: 400, y: 252 });
  });

  it('RTL mouse: the toolbar ends at the first line\'s start (right) edge', () => {
    expect(placeQuoteToolbar(anchor({ isRtl: true, firstLineStart: 900 }), SIZE, VIEWPORT)).toEqual({ x: 700, y: 252 });
  });

  it('flips below when the first line is at the top of the transcript', () => {
    expect(placeQuoteToolbar(anchor({ firstLineTop: 60, boxTop: 60, boxBottom: 100 }), SIZE, VIEWPORT).y).toBe(108);
  });

  it('touch: centred under the highlight, clear of the selection handles', () => {
    expect(placeQuoteToolbar(anchor({ byTouch: true }), SIZE, VIEWPORT)).toEqual({ x: 400, y: 392 });
  });

  it('touch with no room below goes above, clear of the system selection bar', () => {
    const pos = placeQuoteToolbar(anchor({ byTouch: true, boxBottom: 740, firstLineTop: 700 }), SIZE, VIEWPORT);
    expect(pos.y).toBe(700 - 40 - 64);
  });

  it('stays inside a narrow phone viewport on both edges', () => {
    const phone = { width: 360, height: 700 };
    expect(placeQuoteToolbar(anchor({ isRtl: true, firstLineStart: 100 }), SIZE, phone).x).toBe(8);
    expect(placeQuoteToolbar(anchor({ firstLineStart: 340 }), SIZE, phone).x).toBe(360 - 200 - 8);
  });

  it('a highlight filling the transcript puts the toolbar at its lower edge', () => {
    const pos = placeQuoteToolbar(anchor({ firstLineTop: 40, boxTop: 40, boxBottom: 790 }), SIZE, VIEWPORT);
    expect(pos.y).toBe(750 - 40 - 8);
  });
});
