// Worksheet geometry and links for the preview: frozen panes, column widths,
// row heights, hidden rows/columns and external hyperlinks. Reads only the
// worksheet's direct children (never a whole-document walk) and caps every
// list so hostile files cost bounded work.
import { GridBuilder, MAX_COLUMNS, MAX_ROWS, parseCellRef, type ColumnLayout, type RowLayout, type SheetLayout } from './sheetGrid';
import { MAX_COLUMN_WIDTH_PX, MAX_ROW_HEIGHT_PX, clampNumber, safeLinkHref } from './sheetStyle';
import { childrenByName, descendantsByName, relationshipId, type OfficePackage } from './zipXml';

/** `<col>` ranges and `<hyperlink>` entries honoured per sheet. */
export const MAX_COLUMN_RANGES = 1000;
export const MAX_HYPERLINKS = 5000;
/** Cells a single hyperlink range may cover. */
const MAX_LINK_AREA = 10_000;
/** Pixels per character of Excel's default font (Calibri 11 maximum digit width). */
const DIGIT_PX = 7;
const PX_PER_POINT = 4 / 3;
const DEFAULT_COLUMN_PX = 64;
const DEFAULT_ROW_PX = 20;

const truthy = (value: string | null): boolean => value === '1' || value === 'true';
const child = (root: Element, name: string): Element | undefined => childrenByName(root, name)[0];

/** A column width in characters converted to whole CSS pixels (ECMA-376 §18.3.1.13). */
const widthToPx = (chars: number) => clampNumber(Math.round(chars * DIGIT_PX), 0, MAX_COLUMN_WIDTH_PX);

/** Frozen row/column counts from the first sheet view; split (unfrozen) panes are ignored. */
function readFrozenPanes(root: Element): Pick<SheetLayout, 'frozenRows' | 'frozenColumns'> {
  const views = child(root, 'sheetViews');
  const pane = views ? child(child(views, 'sheetView') ?? views, 'pane') : undefined;
  if (!pane || !['frozen', 'frozenSplit'].includes(pane.getAttribute('state') ?? '')) return {};
  const count = (name: string, max: number) => Math.trunc(clampNumber(Number(pane.getAttribute(name) ?? 0), 0, max) ?? 0);
  return { frozenRows: count('ySplit', MAX_ROWS), frozenColumns: count('xSplit', MAX_COLUMNS) };
}

function readDefaults(root: Element): Pick<SheetLayout, 'defaultColumnWidthPx' | 'defaultRowHeightPx'> {
  const format = child(root, 'sheetFormatPr');
  const width = Number(format?.getAttribute('defaultColWidth'));
  const base = Number(format?.getAttribute('baseColWidth'));
  const height = Number(format?.getAttribute('defaultRowHeight'));
  // baseColWidth excludes cell padding; Excel pads and rounds up to 8 px.
  const fromBase = base > 0 ? Math.ceil((base * DIGIT_PX + 5) / 8) * 8 : undefined;
  return {
    defaultColumnWidthPx: (width > 0 ? widthToPx(width) : clampNumber(fromBase ?? DEFAULT_COLUMN_PX, 1, MAX_COLUMN_WIDTH_PX)) ?? DEFAULT_COLUMN_PX,
    defaultRowHeightPx: height > 0 ? clampNumber(Math.round(height * PX_PER_POINT), 1, MAX_ROW_HEIGHT_PX) : DEFAULT_ROW_PX,
  };
}

function readColumns(root: Element): (ColumnLayout | undefined)[] | undefined {
  const cols = child(root, 'cols');
  if (!cols) return undefined;
  const columns: (ColumnLayout | undefined)[] = [];
  for (const col of childrenByName(cols, 'col').slice(0, MAX_COLUMN_RANGES)) {
    const min = Number(col.getAttribute('min'));
    const max = Math.min(Number(col.getAttribute('max')), MAX_COLUMNS);
    if (!Number.isInteger(min) || min < 1 || !(max >= min)) continue;
    const width = Number(col.getAttribute('width') ?? Number.NaN);
    const hidden = truthy(col.getAttribute('hidden')) || width === 0;
    const layout: ColumnLayout = hidden ? { hidden } : width > 0 ? { widthPx: widthToPx(width) } : {};
    for (let index = min - 1; index < max; index += 1) columns[index] = layout;
  }
  return columns;
}

/** Sheet-level layout read once before the rows. */
export function readSheetLayout(root: Element): SheetLayout {
  return { ...readFrozenPanes(root), ...readDefaults(root), columns: readColumns(root) };
}

/** Height/hidden of one `<row>`; undefined when it looks like the default. */
export function readRowLayout(row: Element, defaultHeightPx: number): RowLayout | undefined {
  const height = Number(row.getAttribute('ht') ?? Number.NaN);
  if (truthy(row.getAttribute('hidden')) || height === 0) return { hidden: true };
  const px = height > 0 ? clampNumber(Math.round(height * PX_PER_POINT), 1, MAX_ROW_HEIGHT_PX) : undefined;
  return px !== undefined && px !== defaultHeightPx ? { heightPx: px } : undefined;
}

/** True when the worksheet declares any hyperlinks (so its rels are worth reading). */
export const hasHyperlinks = (root: Element): boolean => child(root, 'hyperlinks') !== undefined;

/** External relationship targets of a worksheet part, by id. */
export async function readExternalTargets(pkg: OfficePackage, sheetPath: string): Promise<Map<string, string>> {
  const slash = sheetPath.lastIndexOf('/');
  const rels = await pkg.readXml(`${sheetPath.slice(0, slash + 1)}_rels/${sheetPath.slice(slash + 1)}.rels`);
  const targets = new Map<string, string>();
  for (const rel of rels ? descendantsByName(rels, 'Relationship') : []) {
    const id = rel.getAttribute('Id');
    if (id && rel.getAttribute('TargetMode') === 'External') targets.set(id, rel.getAttribute('Target') ?? '');
  }
  return targets;
}

/** Attaches safe external hyperlinks to the cells they cover; internal locations stay text. */
export function applyHyperlinks(grid: GridBuilder, root: Element, targets: Map<string, string>): void {
  const container = child(root, 'hyperlinks');
  if (!container) return;
  for (const hyperlink of childrenByName(container, 'hyperlink').slice(0, MAX_HYPERLINKS)) {
    const href = safeLinkHref(targets.get(relationshipId(hyperlink)));
    const [from, to = from] = (hyperlink.getAttribute('ref') ?? '').split(':').map(parseCellRef);
    if (!href || !from || !to) continue;
    const lastRow = Math.min(to.row, MAX_ROWS - 1);
    const lastCol = Math.min(to.col, MAX_COLUMNS - 1);
    if ((lastRow - from.row + 1) * (lastCol - from.col + 1) > MAX_LINK_AREA) continue;
    for (let row = from.row; row <= lastRow; row += 1) {
      for (let col = from.col; col <= lastCol; col += 1) grid.link(row, col, href);
    }
  }
}
