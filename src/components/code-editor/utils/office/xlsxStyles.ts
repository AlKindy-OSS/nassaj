// Resolves styles.xml `cellXfs` into the preview's validated CellStyle model
// and per-style value formatters. Work is per style index (bounded), never
// per cell, so large sheets pay nothing extra.
import {
  BUILTIN_DATE_FORMATS,
  BUILTIN_NUMBER_FORMATS,
  compileNumberFormat,
  formatDateSerial,
  isDateFormatCode,
  type ValueFormatter,
} from './numberFormat';
import { MAX_FONT_PX, MIN_FONT_PX, clampNumber, type BorderLine, type BorderSide, type CellStyle } from './sheetStyle';
import { readIndexedColors, resolveColor, type ColorPalette } from './xlsxColors';
import { childrenByName, descendantsByName } from './zipXml';

/** Cell formats honoured; later ones render unstyled (Excel caps at 64k). */
export const MAX_CELL_FORMATS = 20_000;
/** The preview's base font size (CSS px) that the workbook's default font maps to. */
export const BASE_FONT_PX = 14;

export type WorkbookStyles = {
  styles: (CellStyle | undefined)[];
  formats: (ValueFormatter | undefined)[];
};

const BORDER_KINDS: Record<string, [BorderSide['width'], BorderLine]> = {
  thin: [1, 'solid'], medium: [2, 'solid'], thick: [3, 'solid'], double: [3, 'double'],
  hair: [1, 'dotted'], dotted: [1, 'dotted'], dashed: [1, 'dashed'], dashDot: [1, 'dashed'], dashDotDot: [1, 'dashed'],
  mediumDashed: [2, 'dashed'], mediumDashDot: [2, 'dashed'], mediumDashDotDot: [2, 'dashed'], slantDashDot: [2, 'dashed'],
};
const H_ALIGN: Record<string, CellStyle['align']> = {
  left: 'start', right: 'end', center: 'center', centerContinuous: 'center', justify: 'justify', distributed: 'justify', fill: 'start',
};
const V_ALIGN: Record<string, CellStyle['vAlign']> = { top: 'top', center: 'middle', justify: 'top', distributed: 'middle' };

/** A boolean font flag (`<b/>`, `<b val="0"/>`). */
const flag = (parent: Element, name: string): boolean => {
  const element = childrenByName(parent, name)[0];
  return !!element && !['0', 'false', 'none'].includes(element.getAttribute('val') ?? '');
};

type FontInfo = Pick<CellStyle, 'bold' | 'italic' | 'underline' | 'strike' | 'color'> & { size?: number };

function readFont(font: Element, palette: ColorPalette): FontInfo {
  const size = Number(childrenByName(font, 'sz')[0]?.getAttribute('val'));
  return {
    bold: flag(font, 'b') || undefined,
    italic: flag(font, 'i') || undefined,
    underline: flag(font, 'u') || undefined,
    strike: flag(font, 'strike') || undefined,
    color: resolveColor(childrenByName(font, 'color')[0], palette),
    size: size > 0 ? size : undefined,
  };
}

function readFill(fill: Element, palette: ColorPalette): string | undefined {
  const pattern = childrenByName(fill, 'patternFill')[0];
  if (!pattern || pattern.getAttribute('patternType') !== 'solid') return undefined;
  return resolveColor(childrenByName(pattern, 'fgColor')[0], palette);
}

function readBorderSide(border: Element, side: string, palette: ColorPalette): BorderSide | undefined {
  const element = childrenByName(border, side)[0];
  const kind = element ? BORDER_KINDS[element.getAttribute('style') ?? ''] : undefined;
  if (!element || !kind) return undefined;
  const color = resolveColor(childrenByName(element, 'color')[0], palette);
  return { width: kind[0], line: kind[1], ...(color ? { color } : {}) };
}

function readBorder(border: Element, palette: ColorPalette): Partial<CellStyle> {
  // Excel 2010+ may write start/end instead of left/right.
  const side = (a: string, b: string) => readBorderSide(border, a, palette) ?? readBorderSide(border, b, palette);
  return { borderStart: side('left', 'start'), borderEnd: side('right', 'end'), borderTop: side('top', 'top'), borderBottom: side('bottom', 'bottom') };
}

function readAlignment(xf: Element): Partial<CellStyle> {
  const alignment = childrenByName(xf, 'alignment')[0];
  if (!alignment) return {};
  const order = alignment.getAttribute('readingOrder');
  return {
    align: H_ALIGN[alignment.getAttribute('horizontal') ?? ''],
    vAlign: V_ALIGN[alignment.getAttribute('vertical') ?? ''],
    wrap: ['1', 'true'].includes(alignment.getAttribute('wrapText') ?? '') || undefined,
    direction: order === '2' ? 'rtl' : order === '1' ? 'ltr' : undefined,
  };
}

/** Drops undefined keys; undefined when nothing is left (a default-looking cell). */
function compact(style: CellStyle): CellStyle | undefined {
  const entries = Object.entries(style).filter(([, value]) => value !== undefined);
  return entries.length > 0 ? (Object.fromEntries(entries) as CellStyle) : undefined;
}

type StyleParts = { fonts: FontInfo[]; fills: (string | undefined)[]; borders: Partial<CellStyle>[] };

function fontStyle(fontId: number, parts: StyleParts): Partial<CellStyle> {
  const font = fontId > 0 ? parts.fonts[fontId] : undefined;
  if (!font) return {};
  const base = parts.fonts[0] ?? {};
  const { size, ...flags } = font;
  const scaled = size && base.size && size !== base.size ? clampNumber(Math.round((size / base.size) * BASE_FONT_PX), MIN_FONT_PX, MAX_FONT_PX) : undefined;
  return { ...flags, color: font.color === base.color ? undefined : font.color, fontSizePx: scaled };
}

function cellStyle(xf: Element, parts: StyleParts): CellStyle | undefined {
  const id = (name: string) => Number(xf.getAttribute(name) ?? 0);
  return compact({
    ...fontStyle(id('fontId'), parts),
    fill: parts.fills[id('fillId')],
    ...(parts.borders[id('borderId')] ?? {}),
    ...readAlignment(xf),
  });
}

function formatterFor(code: string | undefined, id: number, date1904: boolean): ValueFormatter | undefined {
  if (BUILTIN_DATE_FORMATS.has(id) || (code !== undefined && isDateFormatCode(code))) {
    return (value) => formatDateSerial(value, date1904);
  }
  return compileNumberFormat(code ?? BUILTIN_NUMBER_FORMATS[id] ?? '') ?? undefined;
}

function readFormatters(doc: Document, xfs: Element[], date1904: boolean): (ValueFormatter | undefined)[] {
  const codes = new Map<number, string>();
  for (const fmt of descendantsByName(doc, 'numFmt')) codes.set(Number(fmt.getAttribute('numFmtId')), fmt.getAttribute('formatCode') ?? '');
  const compiled = new Map<number, ValueFormatter | undefined>();
  return xfs.map((xf) => {
    const id = Number(xf.getAttribute('numFmtId') ?? 0);
    if (!compiled.has(id)) compiled.set(id, formatterFor(codes.get(id), id, date1904));
    return compiled.get(id);
  });
}

/** Reads cell styles and number formats from styles.xml (empty when absent). */
export function readWorkbookStyles(doc: Document | null, themeColors: string[], date1904: boolean): WorkbookStyles {
  if (!doc) return { styles: [], formats: [] };
  const palette: ColorPalette = { theme: themeColors, indexed: readIndexedColors(doc) };
  const list = (container: string, item: string) => {
    const parent = descendantsByName(doc, container)[0];
    return parent ? childrenByName(parent, item).slice(0, MAX_CELL_FORMATS) : [];
  };
  const parts: StyleParts = {
    fonts: list('fonts', 'font').map((font) => readFont(font, palette)),
    fills: list('fills', 'fill').map((fill) => readFill(fill, palette)),
    borders: list('borders', 'border').map((border) => readBorder(border, palette)),
  };
  const xfs = list('cellXfs', 'xf');
  return { styles: xfs.map((xf) => cellStyle(xf, parts)), formats: readFormatters(doc, xfs, date1904) };
}
