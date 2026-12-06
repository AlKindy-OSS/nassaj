// Text bodies and tables of PowerPoint shapes as formatted paragraphs.

import {
  type Bullet, type LevelStyle, type RunStyle, type ThemeColors,
  colorIn, fillOf, levelStyleOf, listStylesOf, mergeLevelStyles, numberMarker, runStyleOf,
} from './drawingml';
import { MAX_TABLE_COLUMNS, MAX_TABLE_ROWS, type PreviewTable, type RichParagraph, type TableCell, type TextRun } from './previewModel';
import { attrByName, childrenByName, descendantsByName } from './zipXml';

/** PowerPoint's size for text with no size anywhere in its style chain. */
export const DEFAULT_SLIDE_FONT_PT = 18;
const MAX_RUNS_PER_PARAGRAPH = 500;

/** Inherited level styles, lowest priority first (master text style, placeholders, shape). */
export type TextCascade = LevelStyle[][];

const compactRun = (text: string, style: RunStyle): TextRun => {
  const run: TextRun = { text };
  for (const [key, value] of Object.entries(style)) {
    if (value !== undefined && value !== false) (run as Record<string, unknown>)[key] = value;
  }
  return run;
};

function paragraphRuns(paragraph: Element, base: RunStyle, theme: ThemeColors): TextRun[] {
  const runs: TextRun[] = [];
  for (const child of Array.from(paragraph.children)) {
    if (runs.length >= MAX_RUNS_PER_PARAGRAPH) break;
    if (child.localName === 'br') {
      runs.push(compactRun('\n', base));
      continue;
    }
    if (child.localName !== 'r' && child.localName !== 'fld') continue;
    const text = descendantsByName(child, 't').map((t) => t.textContent ?? '').join('');
    if (text === '') continue;
    const style = { ...base, ...runStyleOf(childrenByName(child, 'rPr')[0], theme) };
    runs.push(compactRun(text, { ...style, sizePt: style.sizePt ?? DEFAULT_SLIDE_FONT_PT }));
  }
  return runs;
}

/** Tracks autonumbering across consecutive paragraphs of one text body. */
class Numbering {
  private counters = new Map<number, number>();

  marker(bullet: Bullet | undefined, level: number, hasText: boolean): string | undefined {
    if (!hasText) return undefined;
    if (bullet?.kind !== 'number') {
      this.counters.delete(level);
      return bullet?.kind === 'char' ? bullet.char : undefined;
    }
    for (const key of this.counters.keys()) if (key > level) this.counters.delete(key);
    const next = (this.counters.get(level) ?? bullet.startAt - 1) + 1;
    this.counters.set(level, next);
    return numberMarker(bullet.scheme, next);
  }
}

/** One a:p as a formatted paragraph under the inherited `cascade`. */
function readParagraph(paragraph: Element, cascade: TextCascade, theme: ThemeColors, numbering: Numbering): RichParagraph {
  const pPr = childrenByName(paragraph, 'pPr')[0];
  const lvl = Number(pPr ? attrByName(pPr, 'lvl') : 0);
  const level = Number.isInteger(lvl) ? Math.min(Math.max(lvl, 0), 8) : 0;
  const own = levelStyleOf(pPr, theme);
  const style = mergeLevelStyles([...cascade.map((levels) => levels[level]), own]);
  const runs = paragraphRuns(paragraph, style.run ?? {}, theme);
  const result: RichParagraph = { runs };
  const bullet = numbering.marker(style.bullet, level, runs.some((run) => run.text.trim() !== ''));
  if (bullet) result.bullet = bullet;
  if (style.align) result.align = style.align;
  // rtl="1" anywhere in the chain is explicit; rtl="0" counts only on the
  // paragraph itself, since templates write it as boilerplate on every level.
  if (own.rtl === false) result.rtl = false;
  else if (style.rtl) result.rtl = true;
  if (level > 0) result.level = level;
  return result;
}

/** Paragraphs of a txBody (empty ones kept as spacing, trailing empties dropped). */
export function readTextBody(txBody: Element | undefined, cascade: TextCascade, theme: ThemeColors): RichParagraph[] {
  if (!txBody) return [];
  const own = listStylesOf(childrenByName(txBody, 'lstStyle')[0], theme);
  const numbering = new Numbering();
  const paragraphs = childrenByName(txBody, 'p').map((p) => readParagraph(p, [...cascade, own], theme, numbering));
  while (paragraphs.length > 0 && paragraphs[paragraphs.length - 1].runs.every((run) => run.text.trim() === '')) paragraphs.pop();
  return paragraphs;
}

const spanOf = (cell: Element, name: string): number | undefined => {
  const value = Number(attrByName(cell, name) ?? 1);
  return Number.isInteger(value) && value > 1 ? Math.min(value, MAX_TABLE_COLUMNS) : undefined;
};

function readCell(cell: Element, theme: ThemeColors): TableCell {
  const result: TableCell = { paragraphs: readTextBody(childrenByName(cell, 'txBody')[0], [], theme) };
  const fill = fillOf(childrenByName(cell, 'tcPr')[0], theme);
  if (fill && fill !== 'none') result.fill = fill;
  const colSpan = spanOf(cell, 'gridSpan');
  const rowSpan = spanOf(cell, 'rowSpan');
  if (colSpan) result.colSpan = colSpan;
  if (rowSpan) result.rowSpan = Math.min(rowSpan, MAX_TABLE_ROWS);
  return result;
}

const isMergedAway = (cell: Element): boolean =>
  attrByName(cell, 'hMerge') === '1' || attrByName(cell, 'vMerge') === '1';

/** An a:tbl as a grid of formatted cells; merged-away cells are omitted. */
export function readTable(table: Element, theme: ThemeColors): PreviewTable {
  const rows = childrenByName(table, 'tr').slice(0, MAX_TABLE_ROWS).map((row) =>
    childrenByName(row, 'tc').slice(0, MAX_TABLE_COLUMNS).filter((cell) => !isMergedAway(cell)).map((cell) => readCell(cell, theme)));
  const tblPr = childrenByName(table, 'tblPr')[0];
  return tblPr && attrByName(tblPr, 'rtl') === '1' ? { rows, rtl: true } : { rows };
}

/** Text colour from a shape's style reference (p:style/a:fontRef), as a cascade level. */
export function fontRefStyle(sp: Element, theme: ThemeColors): LevelStyle[] {
  const fontRef = descendantsByName(sp, 'fontRef')[0];
  const color = fontRef?.parentElement?.localName === 'style' ? colorIn(fontRef, theme) : undefined;
  return color ? Array.from({ length: 9 }, () => ({ run: { color } })) : [];
}
