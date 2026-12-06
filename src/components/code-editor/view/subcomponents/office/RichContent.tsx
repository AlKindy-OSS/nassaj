import type { PreviewTable, RichParagraph, TextRun } from '../../../utils/office/previewModel';
import { clampNumber, paragraphDirection, safeColor } from '../../../utils/office/styleValues';

import { type FontSizer, paragraphStyle, runStyle } from './richTextStyle';

/** The runs of a paragraph (no wrapper), for use inside a heading or paragraph element. */
export function RichRuns({ runs, fontSize }: { runs: TextRun[]; fontSize: FontSizer }) {
  return (
    <>
      {runs.map((run, index) => (
        // Run order is fixed and duplicates are legitimate, so the index is the key.
        <span key={index} style={runStyle(run, fontSize)}>{run.text}</span>
      ))}
    </>
  );
}

/** The visible list marker, separated from the text by a logical gap. */
export function ListMarker({ marker }: { marker?: string }) {
  return marker ? <span className="me-[0.5em] inline-block">{marker}</span> : null;
}

type ParagraphProps = { paragraph: RichParagraph; fontSize: FontSizer; className?: string };

/**
 * One formatted paragraph. A direction stated in the file wins; otherwise it
 * is inferred from the first strong character, and `start`/`end` alignment
 * resolves against that `dir`. Without letters it inherits the container's.
 */
export function RichParagraphView({ paragraph, fontSize, className = '' }: ParagraphProps) {
  const empty = paragraph.runs.every((run) => run.text === '');
  return (
    <p
      dir={paragraphDirection(paragraph.rtl, paragraph.runs.map((run) => run.text).join(''))}
      className={`m-0 whitespace-pre-wrap break-words text-start ${className}`}
      style={paragraphStyle(paragraph)}
    >
      <ListMarker marker={paragraph.bullet} />
      {empty ? ' ' : <RichRuns runs={paragraph.runs} fontSize={fontSize} />}
    </p>
  );
}

const span = (value: number | undefined, max: number): number | undefined => {
  const clamped = clampNumber(value, 1, max);
  return clamped && clamped > 1 ? Math.floor(clamped) : undefined;
};

/** A read-only table grid with cell fills and formatted cell paragraphs. */
export function PreviewTableView({ table, fontSize, className = '' }: { table: PreviewTable; fontSize: FontSizer; className?: string }) {
  return (
    <table dir={table.rtl ? 'rtl' : undefined} className={`border-collapse ${className}`}>
      <tbody>
        {table.rows.map((row, rowIndex) => (
          <tr key={rowIndex}>
            {row.map((cell, cellIndex) => (
              <td
                key={cellIndex}
                colSpan={span(cell.colSpan, 1000)}
                rowSpan={span(cell.rowSpan, 1000)}
                className="border border-neutral-400 px-[0.4em] py-[0.2em] align-top"
                style={{ backgroundColor: safeColor(cell.fill) }}
              >
                {cell.paragraphs.map((paragraph, index) => (
                  <RichParagraphView key={index} paragraph={paragraph} fontSize={fontSize} />
                ))}
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  );
}
