// SpreadsheetML colour resolution: ARGB, the legacy indexed palette and
// theme colours with tint (ECMA-376 §18.8.3, §18.8.27, §20.1.6.2).
import { safeColor } from './sheetStyle';
import { childrenByName, descendantsByName } from './zipXml';

/** The default 64-colour indexed palette (indices 64/65 are system colours). */
const DEFAULT_INDEXED = (
  '000000 FFFFFF FF0000 00FF00 0000FF FFFF00 FF00FF 00FFFF 000000 FFFFFF FF0000 00FF00 0000FF FFFF00 FF00FF 00FFFF '
  + '800000 008000 000080 808000 800080 008080 C0C0C0 808080 9999FF 993366 FFFFCC CCFFFF 660066 FF8080 0066CC CCCCFF '
  + '000080 FF00FF FFFF00 00FFFF 800080 800000 008080 0000FF 00CCFF CCFFFF CCFFCC FFFF99 99CCFF FF99CC CC99FF FFCC99 '
  + '3366FF 33CCCC 99CC00 FFCC00 FF9900 FF6600 666699 969696 003366 339966 003300 333300 993300 993366 333399 333333'
).split(' ').map((hex) => `#${hex.toLowerCase()}`);

// Theme indices as Excel uses them: light/dark pairs are swapped against the
// order they appear in the theme part.
const THEME_SLOTS = ['lt1', 'dk1', 'lt2', 'dk2', 'accent1', 'accent2', 'accent3', 'accent4', 'accent5', 'accent6', 'hlink', 'folHlink'];
const DEFAULT_THEME = ['FFFFFF', '000000', 'E7E6E6', '44546A', '4472C4', 'ED7D31', 'A5A5A5', 'FFC000', '5B9BD5', '70AD47', '0563C1', '954F72']
  .map((hex) => `#${hex.toLowerCase()}`);

export type ColorPalette = { theme: string[]; indexed: string[] };

/** Theme colours from a theme part (Office defaults for missing slots). */
export function readThemeColors(theme: Document | null): string[] {
  const scheme = theme ? descendantsByName(theme, 'clrScheme')[0] : undefined;
  return THEME_SLOTS.map((slot, index) => {
    const entry = scheme ? childrenByName(scheme, slot)[0]?.firstElementChild : undefined;
    const hex = entry?.getAttribute('lastClr') ?? (entry?.localName === 'srgbClr' ? entry.getAttribute('val') : null);
    return safeColor(`#${hex ?? ''}`) ?? DEFAULT_THEME[index];
  });
}

/** The indexed palette, honouring a workbook's `<indexedColors>` override. */
export function readIndexedColors(styles: Document | null): string[] {
  const custom = styles ? descendantsByName(styles, 'indexedColors')[0] : undefined;
  if (!custom) return DEFAULT_INDEXED;
  const overrides = childrenByName(custom, 'rgbColor').map((color) => safeColor(`#${(color.getAttribute('rgb') ?? '').slice(-6)}`));
  return DEFAULT_INDEXED.map((fallback, index) => overrides[index] ?? fallback);
}

const toHex = (channel: number) => Math.round(Math.min(1, Math.max(0, channel)) * 255).toString(16).padStart(2, '0');

function rgbToHsl(hex: string): [number, number, number] {
  const [r, g, b] = [1, 3, 5].map((offset) => Number.parseInt(hex.slice(offset, offset + 2), 16) / 255);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const light = (max + min) / 2;
  if (max === min) return [0, 0, light];
  const delta = max - min;
  const sat = light > 0.5 ? delta / (2 - max - min) : delta / (max + min);
  let hue = max === r ? (g - b) / delta + (g < b ? 6 : 0) : max === g ? (b - r) / delta + 2 : (r - g) / delta + 4;
  hue /= 6;
  return [hue, sat, light];
}

function hslToHex(hue: number, sat: number, light: number): string {
  if (sat === 0) return `#${toHex(light).repeat(3)}`;
  const q = light < 0.5 ? light * (1 + sat) : light + sat - light * sat;
  const p = 2 * light - q;
  const channel = (t: number) => {
    const x = t < 0 ? t + 1 : t > 1 ? t - 1 : t;
    if (x < 1 / 6) return p + (q - p) * 6 * x;
    if (x < 1 / 2) return q;
    return x < 2 / 3 ? p + (q - p) * (2 / 3 - x) * 6 : p;
  };
  return `#${toHex(channel(hue + 1 / 3))}${toHex(channel(hue))}${toHex(channel(hue - 1 / 3))}`;
}

/** Lightens (tint > 0) or darkens (tint < 0) a colour the way Excel does, in HSL. */
export function applyTint(hex: string, tint: number): string {
  if (!Number.isFinite(tint) || tint === 0) return hex;
  const amount = Math.min(1, Math.max(-1, tint));
  const [hue, sat, light] = rgbToHsl(hex);
  const tinted = amount < 0 ? light * (1 + amount) : light * (1 - amount) + amount;
  return hslToHex(hue, sat, tinted);
}

/** The `#rrggbb` a colour element resolves to; undefined for automatic/system colours. */
export function resolveColor(element: Element | undefined, palette: ColorPalette): string | undefined {
  if (!element || ['1', 'true'].includes(element.getAttribute('auto') ?? '')) return undefined;
  const rgb = element.getAttribute('rgb');
  const indexed = element.getAttribute('indexed');
  const theme = element.getAttribute('theme');
  let base: string | undefined;
  if (rgb !== null) base = safeColor(`#${rgb.slice(-6)}`);
  else if (indexed !== null) base = palette.indexed[Number(indexed)];
  else if (theme !== null) base = palette.theme[Number(theme)];
  if (!base) return undefined;
  return safeColor(applyTint(base, Number(element.getAttribute('tint') ?? 0)));
}
