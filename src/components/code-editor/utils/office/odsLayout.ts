// OpenDocument spreadsheet geometry and styles for the preview: automatic
// cell styles (fonts, fills, borders, alignment, wrap), column widths, row
// heights, hidden ("collapse") lines and frozen panes from settings.xml.
// Every list is capped; values are validated into the shared CellStyle model.
import { MAX_COLUMNS, MAX_ROWS, type ColumnLayout, type SheetLayout } from './sheetGrid';
import {
  MAX_COLUMN_WIDTH_PX,
  MAX_FONT_PX,
  MAX_ROW_HEIGHT_PX,
  MIN_FONT_PX,
  clampNumber,
  safeColor,
  type BorderLine,
  type BorderSide,
  type CellStyle,
} from './sheetStyle';
import { attrByName, childrenByName, descendantsByName } from './zipXml';

/** Automatic styles honoured per document. */
export const MAX_ODS_STYLES = 20_000;
const BASE_FONT_PX = 14;
/** LibreOffice's default cell font size, which maps to BASE_FONT_PX. */
const DEFAULT_FONT_PT = 10;
const PX_PER_UNIT: Record<string, number> = { in: 96, cm: 96 / 2.54, mm: 96 / 25.4, pt: 4 / 3, pc: 16, px: 1 };
const TEXT_ALIGN: Record<string, CellStyle['align']> = {
  start: 'start', left: 'start', end: 'end', right: 'end', center: 'center', justify: 'justify',
};
const LINES: Record<string, BorderLine> = { solid: 'solid', dashed: 'dashed', dotted: 'dotted', double: 'double' };

export type OdsStyles = {
  styles: (CellStyle | undefined)[];
  /** Cell style name → index in `styles`. */
  cellStyleIndex: Map<string, number>;
  columnWidths: Map<string, number>;
  rowHeights: Map<string, number>;
};

/** An ODF length ("2.258cm", "12pt") in CSS pixels; undefined when unparseable. */
export function lengthToPx(value: string | null): number | undefined {
  const match = /^(-?\d+(?:\.\d+)?)(in|cm|mm|pt|pc|px)$/.exec(value?.trim() ?? '');
  return match ? Number(match[1]) * PX_PER_UNIT[match[2]] : undefined;
}

/** "0.06pt solid #000000" → a border side; undefined for none/hidden/unknown. */
function parseBorder(value: string | null): BorderSide | undefined {
  const parts = (value ?? '').trim().split(/\s+/);
  const line = parts.map((part) => LINES[part]).find(Boolean);
  const thickness = parts.map(lengthToPx).find((px) => px !== undefined);
  if (!line || thickness === undefined) return undefined;
  const width = thickness <= 1.5 ? 1 : thickness <= 3 ? 2 : 3;
  const color = safeColor(parts.find((part) => part.startsWith('#')));
  return { width, line, ...(color ? { color } : {}) };
}

function borders(cell: Element | undefined): Partial<CellStyle> {
  if (!cell) return {};
  const side = (name: string) => parseBorder(attrByName(cell, name) ?? attrByName(cell, 'border'));
  return { borderTop: side('border-top'), borderBottom: side('border-bottom'), borderStart: side('border-left'), borderEnd: side('border-right') };
}

function textLook(text: Element | undefined): Partial<CellStyle> {
  if (!text) return {};
  const sizePt = (lengthToPx(attrByName(text, 'font-size')) ?? 0) * 0.75;
  const scaled = sizePt > 0 && sizePt !== DEFAULT_FONT_PT ? clampNumber(Math.round((sizePt / DEFAULT_FONT_PT) * BASE_FONT_PX), MIN_FONT_PX, MAX_FONT_PX) : undefined;
  const lineStyle = (name: string) => !['', 'none'].includes(attrByName(text, name) ?? '') || undefined;
  return {
    bold: attrByName(text, 'font-weight') === 'bold' || Number(attrByName(text, 'font-weight')) >= 600 || undefined,
    italic: ['italic', 'oblique'].includes(attrByName(text, 'font-style') ?? '') || undefined,
    underline: lineStyle('text-underline-style'),
    strike: lineStyle('text-line-through-style'),
    color: safeColor(attrByName(text, 'color')),
    fontSizePx: scaled,
  };
}

function cellLook(cell: Element | undefined, paragraph: Element | undefined): Partial<CellStyle> {
  const vertical = cell ? attrByName(cell, 'vertical-align') : null;
  const background = cell ? attrByName(cell, 'background-color') : null;
  return {
    fill: background === 'transparent' ? undefined : safeColor(background),
    wrap: (cell && attrByName(cell, 'wrap-option') === 'wrap') || undefined,
    vAlign: vertical === 'top' ? 'top' : vertical === 'middle' ? 'middle' : undefined,
    align: paragraph ? TEXT_ALIGN[attrByName(paragraph, 'text-align') ?? ''] : undefined,
    direction: cell && attrByName(cell, 'writing-mode')?.startsWith('rl') ? 'rtl' : undefined,
    ...borders(cell),
  };
}

const compact = (style: CellStyle): CellStyle | undefined => {
  const entries = Object.entries(style).filter(([, value]) => value !== undefined);
  return entries.length > 0 ? (Object.fromEntries(entries) as CellStyle) : undefined;
};

/** Reads the automatic styles of content.xml (cell, column and row families). */
export function readOdsStyles(content: Document): OdsStyles {
  const result: OdsStyles = { styles: [], cellStyleIndex: new Map(), columnWidths: new Map(), rowHeights: new Map() };
  for (const style of descendantsByName(content, 'style').slice(0, MAX_ODS_STYLES)) {
    const name = attrByName(style, 'name');
    const family = attrByName(style, 'family');
    if (!name) continue;
    const props = (local: string) => childrenByName(style, local)[0];
    if (family === 'table-column') {
      const width = lengthToPx(attrByName(props('table-column-properties') ?? style, 'column-width'));
      if (width !== undefined) result.columnWidths.set(name, width);
    } else if (family === 'table-row') {
      const height = lengthToPx(attrByName(props('table-row-properties') ?? style, 'row-height'));
      if (height !== undefined) result.rowHeights.set(name, height);
    } else if (family === 'table-cell') {
      const look = compact({ ...textLook(props('text-properties')), ...cellLook(props('table-cell-properties'), props('paragraph-properties')) });
      if (look) result.cellStyleIndex.set(name, result.styles.push(look) - 1);
    }
  }
  return result;
}

/** Column widths and hidden columns of one table, expanding repeats up to the column limit. */
export function readOdsColumns(table: Element, widths: Map<string, number>): (ColumnLayout | undefined)[] {
  const columns: (ColumnLayout | undefined)[] = [];
  const containers = [table, ...['table-columns', 'table-header-columns', 'table-column-group'].flatMap((name) => childrenByName(table, name))];
  let col = 0;
  for (const column of containers.flatMap((parent) => childrenByName(parent, 'table-column'))) {
    if (col >= MAX_COLUMNS) break;
    const repeat = Math.min(Math.max(1, Number(attrByName(column, 'number-columns-repeated')) || 1), MAX_COLUMNS - col);
    const width = widths.get(attrByName(column, 'style-name') ?? '');
    const layout: ColumnLayout = attrByName(column, 'visibility') === 'collapse'
      ? { hidden: true }
      : width !== undefined ? { widthPx: Math.round(clampNumber(width, 0, MAX_COLUMN_WIDTH_PX) ?? 0) } : {};
    for (let offset = 0; offset < repeat; offset += 1) columns[col + offset] = layout;
    col += repeat;
  }
  return columns;
}

/** Height in CSS px of a row style, clamped; undefined when not declared. */
export const rowHeightPx = (heights: Map<string, number>, styleName: string | null): number | undefined => {
  const height = heights.get(styleName ?? '');
  return height === undefined ? undefined : clampNumber(Math.round(height), 1, MAX_ROW_HEIGHT_PX);
};

const configValue = (entry: Element, name: string): number =>
  Number(childrenByName(entry, 'config-item').find((item) => attrByName(item, 'name') === name)?.textContent ?? 0);

/**
 * Frozen panes per table name from settings.xml: split mode 2 means frozen,
 * HorizontalSplitPosition counts columns and VerticalSplitPosition rows.
 */
export function readOdsFrozenPanes(settings: Document | null): Map<string, Pick<SheetLayout, 'frozenRows' | 'frozenColumns'>> {
  const panes = new Map<string, Pick<SheetLayout, 'frozenRows' | 'frozenColumns'>>();
  const tables = settings
    ? descendantsByName(settings, 'config-item-map-named').find((map) => attrByName(map, 'name') === 'Tables')
    : undefined;
  for (const entry of tables ? childrenByName(tables, 'config-item-map-entry') : []) {
    const name = attrByName(entry, 'name');
    const columns = configValue(entry, 'HorizontalSplitMode') === 2 ? configValue(entry, 'HorizontalSplitPosition') : 0;
    const rows = configValue(entry, 'VerticalSplitMode') === 2 ? configValue(entry, 'VerticalSplitPosition') : 0;
    if (!name || (columns <= 0 && rows <= 0)) continue;
    panes.set(name, {
      frozenRows: Math.trunc(clampNumber(rows, 0, MAX_ROWS) ?? 0),
      frozenColumns: Math.trunc(clampNumber(columns, 0, MAX_COLUMNS) ?? 0),
    });
  }
  return panes;
}
