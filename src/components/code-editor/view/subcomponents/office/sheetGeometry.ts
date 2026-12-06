// Pure geometry for the spreadsheet preview: which rows/columns show, their
// sizes, merged spans over hidden lines, and sticky offsets for frozen panes.
import type { SheetData } from '../../../utils/office/sheetGrid';

/** Width of the row-number column, CSS px (fixed-layout sheets). */
export const ROW_HEADER_WIDTH_PX = 48;
/** Height of the column-letter header row, CSS px. */
export const HEADER_ROW_HEIGHT_PX = 28;
const FALLBACK_COLUMN_PX = 64;

/** Sticky offsets (CSS px) by row index (`tops`) and column index (`starts`). */
export type StickyOffsets = { tops: number[]; starts: number[] };

export type SheetGeometry = {
  /** True when the sheet carries column widths: rendered with a fixed table layout. */
  fixed: boolean;
  visibleColumns: number[];
  /** visibleBefore[i] = visible columns with index < i (prefix count, length columnCount + 1). */
  columnsBefore: Int32Array;
  rowsBefore: Int32Array;
  frozenRows: number;
  frozenColumns: number;
  widthOf: (col: number) => number;
};

const isHiddenColumn = (sheet: SheetData, col: number) => sheet.columns?.[col]?.hidden === true;
const isHiddenRow = (sheet: SheetData, row: number) => sheet.rowLayout?.[row]?.hidden === true;

function prefixCount(length: number, hidden: (index: number) => boolean): Int32Array {
  const prefix = new Int32Array(length + 1);
  for (let index = 0; index < length; index += 1) prefix[index + 1] = prefix[index] + (hidden(index) ? 0 : 1);
  return prefix;
}

/** Computes the sheet's visible lines and sizes once per sheet. */
export function sheetGeometry(sheet: SheetData): SheetGeometry {
  const fixed = sheet.defaultColumnWidthPx !== undefined;
  const columnsBefore = prefixCount(sheet.columnCount, (col) => isHiddenColumn(sheet, col));
  return {
    fixed,
    visibleColumns: Array.from({ length: sheet.columnCount }, (_, col) => col).filter((col) => !isHiddenColumn(sheet, col)),
    columnsBefore,
    rowsBefore: prefixCount(sheet.rows.length, (row) => isHiddenRow(sheet, row)),
    frozenRows: Math.max(0, Math.min(sheet.frozenRows ?? 0, sheet.rows.length)),
    frozenColumns: Math.max(0, Math.min(sheet.frozenColumns ?? 0, sheet.columnCount)),
    widthOf: (col) => sheet.columns?.[col]?.widthPx ?? sheet.defaultColumnWidthPx ?? FALLBACK_COLUMN_PX,
  };
}

/** Visible lines in [start, start + span) clipped to `limit`, from a prefix count. */
export function visibleSpan(prefix: Int32Array, start: number, span: number | undefined, limit: number): number | undefined {
  if (!span) return undefined;
  const end = Math.min(start + span, limit, prefix.length - 1);
  return Math.max(1, prefix[end] - prefix[start]);
}

/**
 * Estimated sticky offsets from declared sizes: frozen rows stack below the
 * header row, frozen columns after the row-number column. The view replaces
 * these with measured ones once rendered (wrapped text can grow a row).
 */
export function estimateOffsets(sheet: SheetData, geometry: SheetGeometry, shownRows: number): StickyOffsets {
  const tops: number[] = [];
  let top = HEADER_ROW_HEIGHT_PX;
  for (let row = 0; row < Math.min(geometry.frozenRows, shownRows); row += 1) {
    if (isHiddenRow(sheet, row)) continue;
    tops[row] = top;
    top += sheet.rowLayout?.[row]?.heightPx ?? sheet.defaultRowHeightPx ?? HEADER_ROW_HEIGHT_PX;
  }
  const starts: number[] = [];
  let start = ROW_HEADER_WIDTH_PX;
  for (const col of geometry.visibleColumns) {
    if (col >= geometry.frozenColumns) break;
    starts[col] = start;
    start += geometry.widthOf(col);
  }
  return { tops, starts };
}

/** Offsets measured from the rendered table; null when layout is unavailable (e.g. jsdom). */
export function measureOffsets(table: HTMLTableElement): StickyOffsets | null {
  const header = table.tHead?.rows[0];
  const corner = header?.cells[0];
  if (!header || !corner) return null;
  let top = header.getBoundingClientRect().height;
  let start = corner.getBoundingClientRect().width;
  if (top <= 0 || start <= 0) return null;
  const tops: number[] = [];
  for (const row of Array.from(table.querySelectorAll<HTMLTableRowElement>('tr[data-frozen-row]'))) {
    tops[Number(row.dataset.frozenRow)] = top;
    top += row.getBoundingClientRect().height;
  }
  const starts: number[] = [];
  for (const cell of Array.from(header.querySelectorAll<HTMLTableCellElement>('th[data-frozen-col]'))) {
    starts[Number(cell.dataset.frozenCol)] = start;
    start += cell.getBoundingClientRect().width;
  }
  return { tops, starts };
}

/** Structural equality of two offset sets (small arrays). */
export const sameOffsets = (a: StickyOffsets, b: StickyOffsets): boolean =>
  a.tops.length === b.tops.length && a.starts.length === b.starts.length
  && a.tops.every((value, index) => value === b.tops[index]) && a.starts.every((value, index) => value === b.starts[index]);
