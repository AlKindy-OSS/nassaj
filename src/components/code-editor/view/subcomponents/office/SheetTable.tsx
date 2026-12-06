import { useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { columnLabel, type SheetCell, type SheetData } from '../../../utils/office/sheetGrid';
import { safeLinkHref } from '../../../utils/office/sheetStyle';

import { cellCss, type CellCss } from './sheetCellStyle';
import {
  HEADER_ROW_HEIGHT_PX,
  ROW_HEADER_WIDTH_PX,
  estimateOffsets,
  sheetGeometry,
  visibleSpan,
  type SheetGeometry,
  type StickyOffsets,
} from './sheetGeometry';
import { useStickyOffsets } from './useStickyOffsets';

/** Rows rendered at first (and added per "show more"), keeping phones responsive. */
export const ROWS_PER_PAGE = 200;
/** Longest text shown in one cell; the rest is elided (layout cost grows with text). */
export const MAX_DISPLAY_CELL_CHARS = 1000;
/** Text rendered per page of rows; cells past it show only an ellipsis. */
export const MAX_DISPLAY_PAGE_CHARS = 200_000;

// Separate borders (not collapsed) so grid lines travel with sticky cells;
// each cell draws only its block-end and inline-end lines. Logical insets and
// borders throughout: right-to-left sheets mirror the whole grid.
const GRID_LINES = '[border-block-end:1px_solid_hsl(var(--border))] [border-inline-end:1px_solid_hsl(var(--border))]';
const HEADER_CELL = `${GRID_LINES} bg-muted px-2 py-1 text-xs font-medium text-muted-foreground`;
const COLUMN_HEADER = `${HEADER_CELL} [border-block-start:1px_solid_hsl(var(--border))]`;
const ROW_HEADER = `${HEADER_CELL} [border-inline-start:1px_solid_hsl(var(--border))] sticky text-end tabular-nums`;
const STICKY_ROW_HEADER: CSSProperties = { insetInlineStart: 0 };
const LINK_CLASS = 'underline underline-offset-2 hover:opacity-80 focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring';
const DEFAULT_LINK_INK = 'text-blue-700 dark:text-blue-400';

/** Display strings for the shown rows, clipped per cell and against a page budget. */
function displayTexts(rows: SheetData['rows']): string[][] {
  let remaining = MAX_DISPLAY_PAGE_CHARS;
  return rows.map((cells) => cells.map((cell) => {
    const text = cell?.text ?? '';
    if (text === '') return '';
    const allowed = Math.min(MAX_DISPLAY_CELL_CHARS, Math.max(remaining, 0));
    const shown = text.length > allowed ? `${text.slice(0, allowed)}…` : text;
    remaining -= Math.min(text.length, allowed);
    return shown;
  }));
}

type GridContext = {
  sheet: SheetData;
  geometry: SheetGeometry;
  styles: (CellCss | undefined)[];
  offsets: StickyOffsets;
  shownRows: number;
  texts: string[][];
  rowStyle: (row: number) => CSSProperties | undefined;
};

/** Sticky placement of a cell fully inside the frozen rows and/or columns. */
function stickyPlacement(ctx: GridContext, row: number, col: number, cell: SheetCell | undefined) {
  const top = row + (cell?.rowSpan ?? 1) <= ctx.geometry.frozenRows ? ctx.offsets.tops[row] : undefined;
  const start = col + (cell?.colSpan ?? 1) <= ctx.geometry.frozenColumns ? ctx.offsets.starts[col] : undefined;
  if (top === undefined && start === undefined) return null;
  const zIndex = top !== undefined && start !== undefined ? 'z-[4]' : top !== undefined ? 'z-[3]' : 'z-[2]';
  return { style: { position: 'sticky', top, insetInlineStart: start } as CSSProperties, zIndex };
}

/** True when non-wrapped text may overflow into the following empty cell, as Excel does. */
function spills(ctx: GridContext, cells: (SheetCell | undefined)[], col: number, wraps: boolean): boolean {
  const cell = cells[col];
  if (!ctx.geometry.fixed || wraps || !cell || cell.numeric || cell.colSpan || cell.text === '') return false;
  const next = cells[col + 1];
  return !next || (next.text === '' && !next.covered);
}

function cellClass(ctx: GridContext, cell: SheetCell | undefined, look: CellCss | undefined, overflow: string): string {
  const align = cell?.numeric ? 'text-end tabular-nums' : 'text-start';
  // Sized sheets use Excel-like tight padding so text fits its real column width.
  const wrapping = ctx.geometry.fixed ? `px-1 whitespace-pre ${overflow}` : 'max-w-sm whitespace-pre-wrap break-words px-2';
  const ink = look?.darkInkFallback ? 'dark:!text-foreground' : '';
  return `${GRID_LINES} bg-background py-0.5 align-bottom [unicode-bidi:plaintext] ${align} ${wrapping} ${ink}`;
}

function cellContent(text: string, cell: SheetCell | undefined, look: CellCss | undefined): ReactNode {
  const href = cell?.link ? safeLinkHref(cell.link) : undefined;
  if (!href || text === '') return text;
  return (
    <a href={href} target="_blank" rel="noopener noreferrer" className={`${LINK_CLASS} ${look?.hasColor ? '' : DEFAULT_LINK_INK}`}>
      {text}
    </a>
  );
}

function SheetBodyCell({ ctx, row, col }: { ctx: GridContext; row: number; col: number }) {
  const cells = ctx.sheet.rows[row];
  const cell = cells[col];
  const look = cell?.style === undefined ? undefined : ctx.styles[cell.style];
  const sticky = stickyPlacement(ctx, row, col, cell);
  const overflow = !sticky && spills(ctx, cells, col, look?.css.whiteSpace === 'pre-wrap') ? 'overflow-visible' : 'overflow-hidden text-ellipsis';
  return (
    <td
      rowSpan={visibleSpan(ctx.geometry.rowsBefore, row, cell?.rowSpan, ctx.shownRows)}
      colSpan={visibleSpan(ctx.geometry.columnsBefore, col, cell?.colSpan, ctx.sheet.columnCount)}
      className={`${cellClass(ctx, cell, look, overflow)} ${sticky?.zIndex ?? ''}`}
      style={sticky ? { ...look?.css, ...sticky.style } : look?.css}
    >
      {cellContent(ctx.texts[row][col], cell, look)}
    </td>
  );
}

function SheetRow({ ctx, row }: { ctx: GridContext; row: number }) {
  const top = row < ctx.geometry.frozenRows ? ctx.offsets.tops[row] : undefined;
  return (
    <tr data-frozen-row={top === undefined ? undefined : row} style={ctx.rowStyle(row)}>
      <th scope="row" className={`${ROW_HEADER} ${top === undefined ? 'z-[5]' : 'z-[6]'}`} style={top === undefined ? STICKY_ROW_HEADER : { insetInlineStart: 0, top }}>
        {row + 1}
      </th>
      {ctx.geometry.visibleColumns.map((col) => (ctx.sheet.rows[row][col]?.covered ? null : <SheetBodyCell key={col} ctx={ctx} row={row} col={col} />))}
    </tr>
  );
}

function SheetHead({ ctx }: { ctx: GridContext }) {
  return (
    <thead className="sticky top-0 z-10">
      <tr style={{ height: HEADER_ROW_HEIGHT_PX }}>
        <th scope="col" className={`${COLUMN_HEADER} sticky z-20 [border-inline-start:1px_solid_hsl(var(--border))]`} style={STICKY_ROW_HEADER}>
          <span className="sr-only">#</span>
        </th>
        {ctx.geometry.visibleColumns.map((col) => {
          const start = col < ctx.geometry.frozenColumns ? ctx.offsets.starts[col] : undefined;
          return start === undefined
            ? <th key={col} scope="col" className={`${COLUMN_HEADER} min-w-16`}>{columnLabel(col)}</th>
            : <th key={col} scope="col" data-frozen-col={col} className={`${COLUMN_HEADER} sticky z-[15] min-w-16`} style={{ insetInlineStart: start }}>{columnLabel(col)}</th>;
        })}
      </tr>
    </thead>
  );
}

/** Shared row-height style objects, one per distinct height (not per row). */
function rowStyles(sheet: SheetData): (row: number) => CSSProperties | undefined {
  const byHeight = new Map<number, CSSProperties>();
  return (row) => {
    const height = sheet.rowLayout?.[row]?.heightPx ?? sheet.defaultRowHeightPx;
    if (height === undefined) return undefined;
    if (!byHeight.has(height)) byHeight.set(height, { height });
    return byHeight.get(height);
  };
}

function ColumnWidths({ geometry }: { geometry: SheetGeometry }) {
  if (!geometry.fixed) return null;
  return (
    <colgroup>
      <col style={{ width: ROW_HEADER_WIDTH_PX }} />
      {geometry.visibleColumns.map((col) => <col key={col} style={{ width: geometry.widthOf(col) }} />)}
    </colgroup>
  );
}

/** One sheet as a table, paged by rows, with frozen panes, sizes and styles. */
export default function SheetTable({ sheet }: { sheet: SheetData }) {
  const { t } = useTranslation('codeEditor');
  const [visibleRows, setVisibleRows] = useState(ROWS_PER_PAGE);
  const tableRef = useRef<HTMLTableElement>(null);
  const shownRows = Math.min(visibleRows, sheet.rows.length);
  const geometry = useMemo(() => sheetGeometry(sheet), [sheet]);
  // Converted once per style index, never per cell.
  const styles = useMemo(() => (sheet.styles ?? []).map(cellCss), [sheet.styles]);
  const rowStyle = useMemo(() => rowStyles(sheet), [sheet]);
  const estimate = useMemo(() => estimateOffsets(sheet, geometry, shownRows), [sheet, geometry, shownRows]);
  const offsets = useStickyOffsets(tableRef, estimate);
  const texts = useMemo(() => displayTexts(sheet.rows.slice(0, shownRows)), [sheet.rows, shownRows]);
  if (sheet.rows.length === 0) {
    return <p className="p-6 text-center text-sm text-muted-foreground">{t('officePreview.emptySheet')}</p>;
  }
  const ctx: GridContext = { sheet, geometry, styles, offsets, shownRows, texts, rowStyle };
  const tableWidth = geometry.fixed ? geometry.visibleColumns.reduce((total, col) => total + geometry.widthOf(col), ROW_HEADER_WIDTH_PX) : undefined;
  return (
    <>
      <table
        ref={tableRef}
        dir={sheet.rtl ? 'rtl' : 'ltr'}
        className={`border-separate border-spacing-0 text-sm text-foreground ${geometry.fixed ? 'table-fixed' : ''}`}
        style={tableWidth === undefined ? undefined : { width: tableWidth }}
      >
        <ColumnWidths geometry={geometry} />
        <SheetHead ctx={ctx} />
        <tbody>
          {/* Rows are positional and never reorder, so the index is a stable key. */}
          {Array.from({ length: shownRows }, (_, row) => (sheet.rowLayout?.[row]?.hidden ? null : <SheetRow key={row} ctx={ctx} row={row} />))}
        </tbody>
      </table>
      {shownRows < sheet.rows.length && (
        <div className="sticky flex items-center gap-3 p-3 text-xs text-muted-foreground" style={STICKY_ROW_HEADER}>
          <span>{t('officePreview.rowsShown', { shown: shownRows, total: sheet.rows.length })}</span>
          <button
            type="button"
            onClick={() => setVisibleRows((count) => count + ROWS_PER_PAGE)}
            className="min-h-9 rounded-md border border-input bg-background px-3 text-sm text-foreground hover:bg-accent focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring"
          >
            {t('officePreview.showMoreRows')}
          </button>
        </div>
      )}
    </>
  );
}
