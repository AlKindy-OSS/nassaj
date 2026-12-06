// DrawingML (the shared drawing vocabulary of PowerPoint) colours and text
// properties, reduced to validated preview values. Unknown or malformed
// values are dropped, never passed through.

import type { RichParagraph, TextAlign, TextRun } from './previewModel';
import { safeColor, safeFontSize, safeMarker } from './styleValues';
import { mapSymbolBullets } from './symbolBullets';
import { attrByName, childrenByName } from './zipXml';

/** Theme colour scheme: dk1, lt1, accent1… mapped to `#RRGGBB`. */
export type ThemeColors = Map<string, string>;

/** Character formatting without the text. */
export type RunStyle = Omit<TextRun, 'text'>;

export type Bullet = { kind: 'none' } | { kind: 'char'; char: string } | { kind: 'number'; scheme: string; startAt: number };

/** Formatting of one outline level (lvl1pPr…lvl9pPr or a paragraph's pPr). */
export type LevelStyle = { run?: RunStyle; align?: TextAlign; rtl?: boolean; bullet?: Bullet };

const SCHEME_ALIASES: Record<string, string> = { tx1: 'dk1', bg1: 'lt1', tx2: 'dk2', bg2: 'lt2' };
const PRESET_COLORS: Record<string, string> = { black: '#000000', white: '#FFFFFF', red: '#FF0000', green: '#008000', blue: '#0000FF', yellow: '#FFFF00', gray: '#808080' };
const COLOR_ELEMENTS = new Set(['srgbClr', 'schemeClr', 'sysClr', 'prstClr', 'scrgbClr', 'hslClr']);

/** Reads the colour scheme of a theme part. */
export function readThemeColors(theme: Document | null): ThemeColors {
  const colors: ThemeColors = new Map();
  const scheme = theme?.getElementsByTagNameNS('*', 'clrScheme')[0];
  for (const slot of scheme ? Array.from(scheme.children) : []) {
    const value = slot.firstElementChild ? baseColor(slot.firstElementChild, colors) : undefined;
    if (value) colors.set(slot.localName, value);
  }
  return colors;
}

const percent = (element: Element, name: string): number | null => {
  const value = Number(attrByName(element, name));
  return Number.isFinite(value) ? value / 100_000 : null;
};

const toHex = (channels: number[]): string =>
  `#${channels.map((value) => Math.round(Math.min(Math.max(value, 0), 255)).toString(16).padStart(2, '0')).join('').toUpperCase()}`;

function baseColor(element: Element, theme: ThemeColors): string | undefined {
  switch (element.localName) {
    case 'srgbClr': return safeColor(attrByName(element, 'val'));
    case 'sysClr': return safeColor(attrByName(element, 'lastClr'));
    case 'prstClr': return PRESET_COLORS[attrByName(element, 'val') ?? ''];
    case 'schemeClr': {
      const name = attrByName(element, 'val') ?? '';
      return theme.get(SCHEME_ALIASES[name] ?? name);
    }
    case 'scrgbClr': {
      const channels = ['r', 'g', 'b'].map((name) => percent(element, name));
      return channels.every((value) => value !== null) ? toHex(channels.map((value) => (value as number) * 255)) : undefined;
    }
    default: return undefined;
  }
}

const rgbOf = (hex: string): number[] => [1, 3, 5].map((index) => Number.parseInt(hex.slice(index, index + 2), 16));

/** Applies lumMod/lumOff/tint/shade children (an approximation of Office's colour transforms). */
function applyTransforms(hex: string, element: Element): string {
  let rgb = rgbOf(hex);
  for (const child of Array.from(element.children)) {
    const amount = percent(child, 'val');
    if (amount === null) continue;
    if (child.localName === 'lumMod' || child.localName === 'shade') rgb = rgb.map((value) => value * amount);
    else if (child.localName === 'lumOff') rgb = rgb.map((value) => value + 255 * amount);
    else if (child.localName === 'tint') rgb = rgb.map((value) => value + (255 - value) * (1 - amount));
  }
  return toHex(rgb);
}

/** The colour of the first colour element under `parent` (e.g. a solidFill). */
export function colorIn(parent: Element | undefined, theme: ThemeColors): string | undefined {
  const element = parent ? Array.from(parent.children).find((child) => COLOR_ELEMENTS.has(child.localName)) : undefined;
  const base = element ? baseColor(element, theme) : undefined;
  return base && element ? safeColor(applyTransforms(base, element)) : undefined;
}

/** Solid fill of a properties element: a colour, 'none' for noFill, undefined when unset. */
export function fillOf(properties: Element | undefined, theme: ThemeColors): string | 'none' | undefined {
  if (!properties) return undefined;
  if (childrenByName(properties, 'noFill').length > 0) return 'none';
  const solid = childrenByName(properties, 'solidFill')[0];
  if (solid) return colorIn(solid, theme);
  const firstStop = properties.getElementsByTagNameNS('*', 'gs')[0];
  return childrenByName(properties, 'gradFill').length > 0 ? colorIn(firstStop, theme) : undefined;
}

const flag = (element: Element, name: string): boolean | undefined => {
  const value = attrByName(element, name);
  return value === null ? undefined : value === '1' || value === 'true';
};

/** Character formatting of an rPr/defRPr/endParaRPr element. */
export function runStyleOf(element: Element | undefined, theme: ThemeColors): RunStyle {
  if (!element) return {};
  const style: RunStyle = {};
  const size = attrByName(element, 'sz');
  const underline = attrByName(element, 'u');
  const strike = attrByName(element, 'strike');
  const assign = <K extends keyof RunStyle>(key: K, value: RunStyle[K] | undefined) => { if (value !== undefined) style[key] = value; };
  assign('bold', flag(element, 'b'));
  assign('italic', flag(element, 'i'));
  assign('underline', underline === null ? undefined : underline !== 'none');
  assign('strike', strike === null ? undefined : strike !== 'noStrike');
  assign('sizePt', size === null ? undefined : safeFontSize(Number(size) / 100));
  const fill = fillOf(element, theme);
  assign('color', fill === 'none' ? undefined : fill);
  assign('highlight', colorIn(childrenByName(element, 'highlight')[0], theme));
  return style;
}

const ALIGNMENTS: Record<string, TextAlign> = { l: 'left', ctr: 'center', r: 'right', just: 'justify', dist: 'justify' };

function bulletOf(element: Element): Bullet | undefined {
  if (childrenByName(element, 'buNone').length > 0) return { kind: 'none' };
  const char = childrenByName(element, 'buChar')[0];
  const marker = char ? safeMarker(mapSymbolBullets(attrByName(char, 'char') ?? '')) : undefined;
  if (marker) return { kind: 'char', char: marker };
  const auto = childrenByName(element, 'buAutoNum')[0];
  if (!auto) return undefined;
  const startAt = Number(attrByName(auto, 'startAt') ?? 1);
  return { kind: 'number', scheme: attrByName(auto, 'type') ?? 'arabicPeriod', startAt: Number.isInteger(startAt) ? Math.min(Math.max(startAt, 1), 9999) : 1 };
}

/** Formatting of a level element (lvlNpPr or pPr). */
export function levelStyleOf(element: Element | undefined, theme: ThemeColors): LevelStyle {
  if (!element) return {};
  const style: LevelStyle = { run: runStyleOf(childrenByName(element, 'defRPr')[0], theme) };
  const align = ALIGNMENTS[attrByName(element, 'algn') ?? ''];
  if (align) style.align = align;
  const rtl = flag(element, 'rtl');
  if (rtl !== undefined) style.rtl = rtl;
  const bullet = bulletOf(element);
  if (bullet) style.bullet = bullet;
  return style;
}

/** Later styles override earlier ones, property by property. */
export function mergeLevelStyles(styles: (LevelStyle | undefined)[]): LevelStyle {
  const merged: LevelStyle = { run: {} };
  for (const style of styles) {
    if (!style) continue;
    merged.run = { ...merged.run, ...style.run };
    if (style.align) merged.align = style.align;
    if (style.rtl !== undefined) merged.rtl = style.rtl;
    if (style.bullet) merged.bullet = style.bullet;
  }
  return merged;
}

/** Level styles (index 0–8) of a list-style container (lstStyle, titleStyle, bodyStyle…). */
export function listStylesOf(container: Element | undefined, theme: ThemeColors): LevelStyle[] {
  const levels: LevelStyle[] = [];
  if (!container) return levels;
  for (let level = 0; level < 9; level += 1) {
    const element = childrenByName(container, `lvl${level + 1}pPr`)[0];
    if (element) levels[level] = levelStyleOf(element, theme);
  }
  return levels;
}

const ALPHA = 'abcdefghijklmnopqrstuvwxyz';

/** The visible marker of number `n` in an autonumber scheme (arabic or alphabetic). */
export function numberMarker(scheme: string, n: number): string {
  let label = String(n);
  if (scheme.startsWith('alphaLc') || scheme.startsWith('alphaUc')) {
    label = ALPHA[(n - 1) % 26].repeat(Math.floor((n - 1) / 26) + 1);
    if (scheme.startsWith('alphaUc')) label = label.toUpperCase();
  }
  if (scheme.endsWith('ParenBoth')) return `(${label})`;
  return scheme.endsWith('ParenR') ? `${label})` : `${label}.`;
}

/** Plain text of a paragraph's runs. */
export const paragraphText = (paragraph: RichParagraph): string => paragraph.runs.map((run) => run.text).join('');
