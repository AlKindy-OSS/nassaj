// Validators for style values taken from untrusted office files. Import-free
// so both the lazy parsers and the main-chunk viewers can use them: parsers
// store only what passes, and viewers re-check before building style objects.

import type { TextAlign } from './previewModel';

const HEX_COLOR = /^#?([0-9a-f]{6})$/i;

/** `#RRGGBB` (upper case) for a 6-digit hex colour with or without `#`, else undefined. */
export function safeColor(value: string | null | undefined): string | undefined {
  const match = HEX_COLOR.exec(value?.trim() ?? '');
  return match ? `#${match[1].toUpperCase()}` : undefined;
}

/** `value` clamped to [min, max]; undefined for non-finite input. */
export function clampNumber(value: number | null | undefined, min: number, max: number): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  return Math.min(Math.max(value, min), max);
}

export const MIN_FONT_PT = 1;
export const MAX_FONT_PT = 400;

/** A font size in points, clamped to a sane range. */
export const safeFontSize = (value: number | null | undefined): number | undefined => {
  const clamped = clampNumber(value, MIN_FONT_PT, MAX_FONT_PT);
  return clamped === undefined ? undefined : Math.round(clamped * 100) / 100;
};

const ALIGNS = new Set<TextAlign>(['left', 'center', 'right', 'justify', 'start', 'end']);

/** The alignment when it is one of the known values, else undefined. */
export const safeAlign = (value: unknown): TextAlign | undefined =>
  (typeof value === 'string' && ALIGNS.has(value as TextAlign) ? (value as TextAlign) : undefined);

// Only base64 raster images, the same allow-list dataUrl.ts sniffs for.
const RASTER_DATA_URL = /^data:image\/(png|jpeg|gif|webp|bmp);base64,[A-Za-z0-9+/]+={0,2}$/;

/** True for a canonical base64 raster-image data URL (never SVG or a remote URL). */
export const isRasterDataUrl = (value: unknown): value is string =>
  typeof value === 'string' && RASTER_DATA_URL.test(value);

// Hebrew, Arabic, Syriac, Thaana, NKo, Samaritan…, and their presentation forms.
const RTL_LETTER = /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF]/;
const LETTER = /\p{L}/u;

/**
 * Direction of `text` from its first strong (letter) character: right-to-left
 * scripts give 'rtl', any other letter 'ltr'; undefined when there is no
 * letter (digits, punctuation), so the paragraph inherits its container's.
 */
export function inferDirection(text: string): 'rtl' | 'ltr' | undefined {
  for (const char of text) {
    if (RTL_LETTER.test(char)) return 'rtl';
    if (LETTER.test(char)) return 'ltr';
  }
  return undefined;
}

/** `dir` for a paragraph: an explicit direction from the file wins, else the one inferred from its text. */
export const paragraphDirection = (rtl: boolean | undefined, text: string): 'rtl' | 'ltr' | undefined =>
  (rtl === undefined ? inferDirection(text) : rtl ? 'rtl' : 'ltr');

const CONTROL = /[\u0000-\u001f\u007f-\u009f]/g;

/** A short list marker with control characters removed (at most 8 characters). */
export const safeMarker = (value: unknown): string | undefined => {
  if (typeof value !== 'string') return undefined;
  const marker = Array.from(value.replace(CONTROL, '')).slice(0, 8).join('');
  return marker === '' ? undefined : marker;
};

/** `value / total` in percent, clamped to [min, max] and rounded to 3 decimals (0 when undefined). */
export function percentOf(value: number, total: number, min: number, max: number): number {
  const clamped = clampNumber((value / total) * 100, min, max);
  return clamped === undefined ? 0 : Math.round(clamped * 1000) / 1000;
}
