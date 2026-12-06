import type { CSSProperties } from 'react';

import type { RichParagraph, TextRun } from '../../../utils/office/previewModel';
import { clampNumber, safeAlign, safeColor, safeFontSize } from '../../../utils/office/styleValues';

/** Turns a font size in points into a CSS length (pt for documents, container units for slides). */
export type FontSizer = (pt: number) => string;

const MAX_LEVEL = 9;

/**
 * Inline style of a run. Values are re-validated here even though the parsers
 * already did: the model is plain data and must never carry raw CSS.
 */
export function runStyle(run: TextRun, fontSize: FontSizer): CSSProperties {
  const style: CSSProperties = {};
  const size = safeFontSize(run.sizePt);
  const decorations = [run.underline && 'underline', run.strike && 'line-through'].filter(Boolean);
  if (run.bold) style.fontWeight = 700;
  if (run.italic) style.fontStyle = 'italic';
  if (decorations.length > 0) style.textDecorationLine = decorations.join(' ');
  const color = safeColor(run.color);
  const highlight = safeColor(run.highlight);
  if (color) style.color = color;
  if (highlight) style.backgroundColor = highlight;
  if (size) style.fontSize = fontSize(size);
  return style;
}

/** Inline style of a paragraph: alignment and list indentation (logical, so it follows `dir`). */
export function paragraphStyle(paragraph: Pick<RichParagraph, 'align' | 'level'>): CSSProperties {
  const style: CSSProperties = {};
  const align = safeAlign(paragraph.align);
  const level = clampNumber(paragraph.level, 0, MAX_LEVEL) ?? 0;
  if (align) style.textAlign = align;
  if (level > 0) style.paddingInlineStart = `${level * 1.5}em`;
  return style;
}
