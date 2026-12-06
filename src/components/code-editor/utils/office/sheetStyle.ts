// Format-neutral, validated cell style model shared by the spreadsheet
// parsers (lazy chunk) and the viewer (main chunk). Import-free on purpose.
// Everything here is DATA: the viewer turns it into React style objects and
// re-validates every value, so nothing from a file reaches CSS unchecked.

export type BorderLine = 'solid' | 'dashed' | 'dotted' | 'double';
export type BorderSide = { width: 1 | 2 | 3; line: BorderLine; color?: string };

export type CellStyle = {
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strike?: boolean;
  /** Text colour, `#rrggbb`. */
  color?: string;
  /** Font size relative to the preview's base size, in CSS pixels. */
  fontSizePx?: number;
  /** Solid background, `#rrggbb`. */
  fill?: string;
  borderTop?: BorderSide;
  borderBottom?: BorderSide;
  /** Logical sides: the sheet grid mirrors in right-to-left sheets. */
  borderStart?: BorderSide;
  borderEnd?: BorderSide;
  align?: 'start' | 'center' | 'end' | 'justify';
  /** Bottom is the spreadsheet default and is left unset. */
  vAlign?: 'top' | 'middle';
  wrap?: boolean;
  direction?: 'rtl' | 'ltr';
};

export const MIN_FONT_PX = 6;
export const MAX_FONT_PX = 72;
export const MAX_COLUMN_WIDTH_PX = 2000;
export const MAX_ROW_HEIGHT_PX = 1000;
/** Longest hyperlink target kept; longer ones render as plain text. */
export const MAX_LINK_CHARS = 2048;

const HEX_COLOR = /^#[0-9a-f]{6}$/i;
const LINK_SCHEMES = new Set(['http:', 'https:', 'mailto:']);

/** The colour lower-cased when it is exactly `#rrggbb`, otherwise undefined. */
export const safeColor = (value: string | undefined | null): string | undefined =>
  typeof value === 'string' && HEX_COLOR.test(value) ? value.toLowerCase() : undefined;

/** Clamps a finite number into [min, max]; non-finite values become undefined. */
export const clampNumber = (value: number, min: number, max: number): number | undefined =>
  Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : undefined;

/**
 * The normalised href of an absolute http, https or mailto link; undefined
 * for any other scheme (javascript:, data:, file:, relative paths, …).
 */
export function safeLinkHref(target: string | undefined | null): string | undefined {
  if (typeof target !== 'string' || target.length > MAX_LINK_CHARS) return undefined;
  try {
    const url = new URL(target.trim());
    return LINK_SCHEMES.has(url.protocol) ? url.href : undefined;
  } catch {
    return undefined;
  }
}

/** Relative luminance (0 dark … 1 light) of a validated `#rrggbb` colour. */
export function luminance(hex: string): number {
  const channel = (offset: number) => {
    const value = Number.parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return value <= 0.039_28 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}
