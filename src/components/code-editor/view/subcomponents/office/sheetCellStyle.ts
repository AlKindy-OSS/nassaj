// Turns the parsed CellStyle model into React style objects. Every value is
// re-validated here (colours must be #rrggbb, sizes clamped, enums checked),
// so a model that did not come from our parsers still cannot inject CSS.
import type { CSSProperties } from 'react';

import {
  MAX_FONT_PX,
  MIN_FONT_PX,
  clampNumber,
  luminance,
  safeColor,
  type BorderSide,
  type CellStyle,
} from '../../../utils/office/sheetStyle';

/** Colour of explicit borders without one ("automatic"): follows the app theme. */
const AUTO_BORDER_COLOR = 'hsl(var(--foreground))';
const AUTO_INK_ON_FILL = '#000000';
const BORDER_LINES =new Set(['solid', 'dashed', 'dotted', 'double']);
const ALIGNMENTS = new Set(['start', 'center', 'end', 'justify']);
const V_ALIGNMENTS: Record<string, CSSProperties['verticalAlign']> = { top: 'top', middle: 'middle' };
/** Inks darker than this vanish on the dark theme's background. */
const DARK_INK_LUMINANCE = 0.2;

/** Display form of one style: its CSS plus whether its ink needs the dark-theme fallback. */
export type CellCss = { css: CSSProperties; darkInkFallback: boolean; hasColor: boolean };

function borderCss(side: BorderSide | undefined): string | undefined {
  if (!side || ![1, 2, 3].includes(side.width) || !BORDER_LINES.has(side.line)) return undefined;
  return `${side.width}px ${side.line} ${safeColor(side.color) ?? AUTO_BORDER_COLOR}`;
}

function textCss(style: CellStyle): CSSProperties {
  const decorations = [style.underline && 'underline', style.strike && 'line-through'].filter(Boolean);
  const fontSize = typeof style.fontSizePx === 'number' ? clampNumber(style.fontSizePx, MIN_FONT_PX, MAX_FONT_PX) : undefined;
  return {
    fontWeight: style.bold ? 700 : undefined,
    fontStyle: style.italic ? 'italic' : undefined,
    textDecorationLine: decorations.length > 0 ? decorations.join(' ') : undefined,
    fontSize: fontSize === undefined ? undefined : `${fontSize}px`,
    color: safeColor(style.color),
    backgroundColor: safeColor(style.fill),
  };
}

function layoutCss(style: CellStyle): CSSProperties {
  const direction = style.direction === 'rtl' || style.direction === 'ltr' ? style.direction : undefined;
  return {
    textAlign: style.align && ALIGNMENTS.has(style.align) ? style.align : undefined,
    verticalAlign: style.vAlign ? V_ALIGNMENTS[style.vAlign] : undefined,
    whiteSpace: style.wrap ? 'pre-wrap' : undefined,
    overflowWrap: style.wrap ? 'anywhere' : undefined,
    direction,
    unicodeBidi: direction ? 'isolate' : undefined,
    borderTop: borderCss(style.borderTop),
    borderBottom: borderCss(style.borderBottom),
    borderInlineStart: borderCss(style.borderStart),
    borderInlineEnd: borderCss(style.borderEnd),
  };
}

/** Removes undefined entries so React never writes empty declarations. */
const compact = (css: CSSProperties): CSSProperties =>
  Object.fromEntries(Object.entries(css).filter(([, value]) => value !== undefined)) as CSSProperties;

/** Validated CSS for one style; undefined for missing or empty styles. */
export function cellCss(style: CellStyle | undefined): CellCss | undefined {
  if (!style || typeof style !== 'object') return undefined;
  const css = compact({ ...textCss(style), ...layoutCss(style) });
  if (Object.keys(css).length === 0) return undefined;
  // Automatic ink on an explicit fill is black, as in Excel, whatever the app theme.
  if (css.backgroundColor && !css.color) css.color = AUTO_INK_ON_FILL;
  const ink = typeof css.color === 'string' ? css.color : undefined;
  // Explicit fills keep their colours; dark ink on the app's own (possibly
  // dark) background falls back to the theme's foreground in dark mode.
  const darkInkFallback = !!ink && !css.backgroundColor && luminance(ink) < DARK_INK_LUMINANCE;
  return { css, darkInkFallback, hasColor: !!ink };
}
