import { createCheckpoint } from './cancellation';
import type { ValueFormatter } from './numberFormat';
import {
  CellBudget,
  GridBuilder,
  MAX_CELL_CHARS,
  MAX_COLUMNS,
  MAX_MERGES,
  MAX_ROWS,
  MAX_SHEETS,
  parseCellRef,
  type RowLayout,
  type SheetCell,
  type SheetData,
  type WorkbookData,
} from './sheetGrid';
import type { CellStyle } from './sheetStyle';
import { readThemeColors } from './xlsxColors';
import { applyHyperlinks, hasHyperlinks, readExternalTargets, readRowLayout, readSheetLayout } from './xlsxSheetLayout';
import { readWorkbookStyles } from './xlsxStyles';
import {
  OfficeParseError,
  childrenByName,
  descendantsByName,
  elementsInOrder,
  forEachDescendant,
  relationshipId,
  type OfficePackage,
} from './zipXml';

export { formatDateSerial, isDateFormatCode } from './numberFormat';

type CellContext = {
  sharedStrings: string[];
  formats: (ValueFormatter | undefined)[];
  /** Style index → validated style; only defined entries are attached to cells. */
  styles: (CellStyle | undefined)[];
};

/** Trims binary floating-point noise (0.1+0.2) without losing precision. */
const formatNumber = (raw: string): string => {
  const value = Number(raw);
  if (!Number.isFinite(value)) return raw;
  return Number.isInteger(value) ? String(value) : String(Number.parseFloat(value.toPrecision(15)));
};

/** Concatenates the visible runs of a rich-text item, skipping phonetic hints; clipped. */
function richText(item: Element): string {
  let text = '';
  for (const t of descendantsByName(item, 't')) {
    if (t.parentElement?.localName === 'rPh') continue;
    text += t.textContent ?? '';
    if (text.length > MAX_CELL_CHARS) break;
  }
  return text;
}

async function readSharedStrings(pkg: OfficePackage): Promise<string[]> {
  const doc = await pkg.readXml('xl/sharedStrings.xml');
  return doc ? descendantsByName(doc, 'si').map(richText) : [];
}

/** Converts one `<c>` element to its displayed text. */
export function cellText(cell: Element, context: CellContext): { text: string; numeric: boolean } {
  const type = cell.getAttribute('t') ?? 'n';
  const raw = childrenByName(cell, 'v')[0]?.textContent ?? '';
  switch (type) {
    case 's':
      return { text: context.sharedStrings[Number(raw)] ?? '', numeric: false };
    case 'inlineStr': {
      const inline = childrenByName(cell, 'is')[0];
      return { text: inline ? richText(inline) : '', numeric: false };
    }
    case 'b':
      return { text: raw === '1' ? 'TRUE' : 'FALSE', numeric: false };
    case 'str':
    case 'e':
    case 'd':
      return { text: raw, numeric: false };
    default: {
      if (raw === '') return { text: '', numeric: false };
      const formatter = context.formats[Number(cell.getAttribute('s') ?? -1)];
      const value = Number(raw);
      if (formatter && Number.isFinite(value)) return { text: formatter(value), numeric: true };
      return { text: formatNumber(raw), numeric: true };
    }
  }
}

/** True when a `<row>` holds any cell with a value (used to flag truncation). */
const rowHasValues = (row: Element): boolean =>
  childrenByName(row, 'c').some((cell) => childrenByName(cell, 'v').length > 0 || childrenByName(cell, 'is').length > 0);

function addRowCells(grid: GridBuilder, row: Element, rowIndex: number, context: CellContext): void {
  let colIndex = -1;
  for (let cell = row.firstElementChild; cell; cell = cell.nextElementSibling) {
    if (cell.localName !== 'c') continue;
    const ref = parseCellRef(cell.getAttribute('r') ?? '');
    colIndex = ref ? ref.col : colIndex + 1;
    if (colIndex >= MAX_COLUMNS) {
      if (cellText(cell, context).text !== '') grid.truncated = true;
      return;
    }
    const value: SheetCell = cellText(cell, context);
    const style = Number(cell.getAttribute('s') ?? -1);
    // Styled empty cells (fills, borders) are kept: they are part of the look.
    if (context.styles[style]) value.style = style;
    if (value.text !== '' || value.style !== undefined) grid.set(rowIndex, colIndex, value);
  }
}

function applyMerges(grid: GridBuilder, doc: Document): void {
  let merges = 0;
  forEachDescendant(doc, 'mergeCell', (mergeCell) => {
    if ((merges += 1) > MAX_MERGES) {
      grid.truncated = true;
      return false;
    }
    const [from, to] = (mergeCell.getAttribute('ref') ?? '').split(':').map(parseCellRef);
    if (from && to) grid.merge(from.row, from.col, to.row, to.col);
    return true;
  });
}

type WorksheetSource = { doc: Document; name: string; links: Map<string, string> };

async function parseWorksheet(
  { doc, name, links }: WorksheetSource,
  context: CellContext,
  budget: CellBudget,
  checkpoint: () => Promise<void>,
): Promise<SheetData> {
  const grid = new GridBuilder(budget);
  const root = doc.documentElement;
  const rtl = descendantsByName(doc, 'sheetView').some((view) => ['1', 'true'].includes(view.getAttribute('rightToLeft') ?? ''));
  const layout = readSheetLayout(root);
  const rowLayout: (RowLayout | undefined)[] = [];
  let rowIndex = -1;
  for (const row of elementsInOrder(doc)) {
    if (row.localName !== 'row') continue;
    await checkpoint();
    const declaredRow = Number(row.getAttribute('r'));
    rowIndex = Number.isInteger(declaredRow) && declaredRow > 0 ? declaredRow - 1 : rowIndex + 1;
    if (rowIndex >= MAX_ROWS) {
      // Rows are stored in ascending order: nothing after this one is shown.
      if (rowHasValues(row)) grid.truncated = true;
      break;
    }
    rowLayout[rowIndex] = readRowLayout(row, layout.defaultRowHeightPx ?? 0);
    addRowCells(grid, row, rowIndex, context);
  }
  applyMerges(grid, doc);
  applyHyperlinks(grid, root, links);
  return grid.build(name, rtl, { ...layout, rowLayout, styles: context.styles });
}

/** Parses an XLSX-family package (xlsx/xlsm/xltx) into a read-only workbook model. */
export async function parseXlsx(pkg: OfficePackage, signal?: AbortSignal): Promise<WorkbookData> {
  const checkpoint = createCheckpoint(signal);
  const workbook = await pkg.readXml('xl/workbook.xml');
  if (!workbook) throw new OfficeParseError('Missing xl/workbook.xml');
  const relationships = await pkg.readRelationships('xl/_rels/workbook.xml.rels', 'xl');
  const workbookPr = descendantsByName(workbook, 'workbookPr')[0];
  const date1904 = ['1', 'true'].includes(workbookPr?.getAttribute('date1904') ?? '');
  const sharedStrings = await readSharedStrings(pkg);
  const themePath = [...relationships.values()].find((path) => /theme\/theme\d*\.xml$/.test(path)) ?? 'xl/theme/theme1.xml';
  const themeColors = readThemeColors(await pkg.readXml(themePath));
  const { styles, formats } = readWorkbookStyles(await pkg.readXml('xl/styles.xml'), themeColors, date1904);
  const context: CellContext = { sharedStrings, formats, styles };
  const visibleSheets = descendantsByName(workbook, 'sheet')
    .filter((sheet) => !['hidden', 'veryHidden'].includes(sheet.getAttribute('state') ?? ''))
    .slice(0, MAX_SHEETS);
  const budget = new CellBudget();
  const sheets: SheetData[] = [];
  for (const sheet of visibleSheets) {
    await checkpoint();
    const target = relationships.get(relationshipId(sheet));
    const doc = target ? await pkg.readXml(target) : null;
    if (!target || !doc) continue;
    const links = hasHyperlinks(doc.documentElement) ? await readExternalTargets(pkg, target) : new Map<string, string>();
    sheets.push(await parseWorksheet({ doc, name: sheet.getAttribute('name') ?? '', links }, context, budget, checkpoint));
  }
  if (sheets.length === 0) throw new OfficeParseError('Workbook has no readable sheets');
  return { sheets };
}
