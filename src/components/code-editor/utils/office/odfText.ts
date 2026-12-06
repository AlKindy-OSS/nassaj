// OpenDocument paragraphs, lists and tables as formatted preview content.

import type { RunStyle } from './drawingml';
import type { OdfStyles, ParagraphStyle } from './odfStyles';
import { MAX_TABLE_COLUMNS, MAX_TABLE_ROWS, type PreviewTable, type RichParagraph, type TableCell, type TextRun } from './previewModel';
import { safeMarker } from './styleValues';
import { attrByName, childrenByName } from './zipXml';

const MAX_SPACE_RUN = 100;
const MAX_RUNS_PER_PARAGRAPH = 500;
const MAX_INLINE_DEPTH = 32;

// Content that is not part of the main reading flow (or is nested text whose
// paragraphs are collected on their own).
export const SKIPPED_INLINE = new Set(['note', 'annotation', 'frame', 'tracked-changes', 'ruby-text']);
export const SKIPPED_CONTAINERS = new Set(['note', 'annotation', 'tracked-changes', 'notes']);

/** Expansion of a whitespace element (text:s, text:tab, text:line-break), or null for other elements. */
export function whitespaceOf(element: Element): string | null {
  if (element.localName === 's') {
    const count = Number(attrByName(element, 'c') ?? 1);
    return ' '.repeat(Number.isInteger(count) && count > 0 ? Math.min(count, MAX_SPACE_RUN) : 1);
  }
  if (element.localName === 'tab') return '\t';
  return element.localName === 'line-break' ? '\n' : null;
}

const sameStyle = (a: TextRun, b: RunStyle): boolean => {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)].filter((key) => key !== 'text'));
  return Array.from(keys).every((key) => (a as Record<string, unknown>)[key] === (b as Record<string, unknown>)[key]);
};

/** Collects the runs of a paragraph, merging neighbours with identical formatting. */
class RunCollector {
  readonly runs: TextRun[] = [];

  add(text: string, style: RunStyle): void {
    if (text === '' || this.runs.length >= MAX_RUNS_PER_PARAGRAPH) return;
    const last = this.runs[this.runs.length - 1];
    if (last && sameStyle(last, style)) last.text += text;
    else this.runs.push(compact(text, style));
  }
}

function compact(text: string, style: RunStyle): TextRun {
  const run: TextRun = { text };
  for (const [key, value] of Object.entries(style)) {
    if (value !== undefined && value !== false) (run as Record<string, unknown>)[key] = value;
  }
  return run;
}

function collectInline(node: Element, style: RunStyle, styles: OdfStyles, out: RunCollector, depth: number): void {
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (child.nodeType === 3) {
      out.add(child.nodeValue ?? '', style);
      continue;
    }
    if (child.nodeType !== 1) continue;
    const element = child as Element;
    const space = whitespaceOf(element);
    if (space !== null) out.add(space, style);
    else if (!SKIPPED_INLINE.has(element.localName) && depth < MAX_INLINE_DEPTH) {
      const spanStyle = element.localName === 'span' ? styles.textStyle('text', attrByName(element, 'style-name'), style) : style;
      collectInline(element, spanStyle, styles, out, depth + 1);
    }
  }
}

/** Trims leading/trailing whitespace of a run list, dropping runs left empty. */
function trimRuns(runs: TextRun[]): TextRun[] {
  if (runs.length === 0) return runs;
  runs[0].text = runs[0].text.trimStart();
  runs[runs.length - 1].text = runs[runs.length - 1].text.trimEnd();
  return runs.filter((run) => run.text !== '');
}

/** Formatting context a paragraph inherits from its container (frame or shape in presentations). */
export type InheritedFormat = { run?: RunStyle; paragraph?: ParagraphStyle };

/** One text:p / text:h as a formatted paragraph. */
export function readOdfParagraph(element: Element, styles: OdfStyles, inherited: InheritedFormat = {}): RichParagraph {
  const styleName = attrByName(element, 'style-name');
  const defaults = styles.textStyle('paragraph', null, {}, true);
  const base = styles.textStyle('paragraph', styleName, { ...defaults, ...inherited.run });
  const collector = new RunCollector();
  collectInline(element, base, styles, collector, 0);
  const paragraph: RichParagraph = { runs: trimRuns(collector.runs) };
  const format = styles.paragraphStyle('paragraph', styleName, inherited.paragraph);
  if (format.align) paragraph.align = format.align;
  if (format.rtl !== undefined) paragraph.rtl = format.rtl;
  return paragraph;
}

const ROMAN: [number, string][] = [[1000, 'm'], [900, 'cm'], [500, 'd'], [400, 'cd'], [100, 'c'], [90, 'xc'], [50, 'l'], [40, 'xl'], [10, 'x'], [9, 'ix'], [5, 'v'], [4, 'iv'], [1, 'i']];

function formatNumber(n: number, format: string): string {
  if (format === 'a' || format === 'A') {
    const label = 'abcdefghijklmnopqrstuvwxyz'[(n - 1) % 26].repeat(Math.floor((n - 1) / 26) + 1);
    return format === 'A' ? label.toUpperCase() : label;
  }
  if (format === 'i' || format === 'I') {
    let rest = Math.min(n, 3999);
    const label = ROMAN.reduce((text, [value, digits]) => {
      const times = Math.floor(rest / value);
      rest -= times * value;
      return text + digits.repeat(times);
    }, '');
    return format === 'I' ? label.toUpperCase() : label;
  }
  return String(n);
}

/** The visible marker of item `index` (1-based) at `level` (1-based) of a list style. */
export function listMarker(styles: OdfStyles, listStyle: string | null, level: number, index: number): string | undefined {
  const levelStyle = styles.listLevel(listStyle, level);
  if (!levelStyle || levelStyle.localName === 'list-level-style-bullet') {
    return safeMarker(levelStyle ? attrByName(levelStyle, 'bullet-char') : '•') ?? '•';
  }
  if (levelStyle.localName !== 'list-level-style-number') return undefined;
  const format = attrByName(levelStyle, 'num-format') ?? '1';
  if (format === '') return undefined;
  const start = Number(attrByName(levelStyle, 'start-value') ?? 1);
  const n = (Number.isInteger(start) && start > 0 ? Math.min(start, 9999) : 1) + index - 1;
  return safeMarker(`${attrByName(levelStyle, 'num-prefix') ?? ''}${formatNumber(n, format)}${attrByName(levelStyle, 'num-suffix') ?? ''}`);
}

const repeatOf = (element: Element, name: string, cap: number): number => {
  const value = Number(attrByName(element, name) ?? 1);
  return Number.isInteger(value) && value > 1 ? Math.min(value, cap) : 1;
};

/** Paragraphs of a table cell (nested lists and tables flattened), out-of-flow text skipped. */
function cellParagraphs(cell: Element, styles: OdfStyles): RichParagraph[] {
  const paragraphs: RichParagraph[] = [];
  const walk = (node: Element, depth: number) => {
    for (const child of Array.from(node.children)) {
      if (child.localName === 'p' || child.localName === 'h') paragraphs.push(readOdfParagraph(child, styles));
      else if (!SKIPPED_CONTAINERS.has(child.localName) && depth < MAX_INLINE_DEPTH) walk(child, depth + 1);
    }
  };
  walk(cell, 0);
  return paragraphs;
}

function readCells(row: Element, styles: OdfStyles): TableCell[] {
  const cells: TableCell[] = [];
  for (const cell of childrenByName(row, 'table-cell')) {
    const template: TableCell = { paragraphs: cellParagraphs(cell, styles) };
    const fill = styles.cellFill(attrByName(cell, 'style-name'));
    const colSpan = repeatOf(cell, 'number-columns-spanned', MAX_TABLE_COLUMNS);
    const rowSpan = repeatOf(cell, 'number-rows-spanned', MAX_TABLE_ROWS);
    if (fill) template.fill = fill;
    if (colSpan > 1) template.colSpan = colSpan;
    if (rowSpan > 1) template.rowSpan = rowSpan;
    for (let copy = repeatOf(cell, 'number-columns-repeated', MAX_TABLE_COLUMNS); copy > 0 && cells.length < MAX_TABLE_COLUMNS; copy -= 1) {
      cells.push({ ...template });
    }
  }
  return cells;
}

const ROW_GROUPS = new Set(['table-header-rows', 'table-rows', 'table-row-group']);

/** Table rows in order, including header rows and row groups. */
function tableRows(table: Element, depth = 0): Element[] {
  return Array.from(table.children).flatMap((child) => {
    if (child.localName === 'table-row') return [child];
    return ROW_GROUPS.has(child.localName) && depth < 4 ? tableRows(child, depth + 1) : [];
  });
}

/** A table:table as a grid of formatted cells; covered cells are omitted. */
export function readOdfTable(table: Element, styles: OdfStyles): PreviewTable {
  const rows: TableCell[][] = [];
  for (const row of tableRows(table)) {
    const cells = readCells(row, styles);
    for (let copy = repeatOf(row, 'number-rows-repeated', MAX_TABLE_ROWS); copy > 0 && rows.length < MAX_TABLE_ROWS; copy -= 1) rows.push(cells);
    if (rows.length >= MAX_TABLE_ROWS) break;
  }
  return styles.tableRtl(attrByName(table, 'style-name')) ? { rows, rtl: true } : { rows };
}

/** An internal package path from an xlink:href; null for external or odd references. */
export function internalHref(href: string | null): string | null {
  const path = href?.trim().replace(/^\.\//, '') ?? '';
  return path !== '' && !path.includes(':') && !path.startsWith('/') && !path.split('/').includes('..') ? path : null;
}

/** Alternative text of a frame (svg:title, else svg:desc). */
export const frameAltText = (frame: Element): string =>
  (childrenByName(frame, 'title')[0] ?? childrenByName(frame, 'desc')[0])?.textContent?.trim().slice(0, 500) ?? '';
