import { useTranslation } from 'react-i18next';

import type { ImageBlock, ParagraphBlock, TextBlock, TextDocumentData } from '../../../utils/office/previewModel';
import { clampNumber, isRasterDataUrl, paragraphDirection } from '../../../utils/office/styleValues';

import { ListMarker, PreviewTableView, RichRuns } from './RichContent';
import { type FontSizer, paragraphStyle } from './richTextStyle';

const HEADING_CLASS: Record<number, string> = {
  1: 'text-xl font-semibold',
  2: 'text-lg font-semibold',
  3: 'text-base font-semibold',
};

const MAX_IMAGE_PT = 2000;
const pointSizer: FontSizer = (pt) => `${pt}pt`;

/** A heading or paragraph; formatted runs when the parser read them, plain text otherwise. */
function ParagraphView({ block }: { block: ParagraphBlock }) {
  const className = `m-0 whitespace-pre-wrap break-words text-start ${
    block.heading ? HEADING_CLASS[block.heading] ?? 'text-sm font-semibold' : 'text-sm leading-relaxed'
  }`;
  const content = (
    <>
      <ListMarker marker={block.bullet} />
      {block.runs ? <RichRuns runs={block.runs} fontSize={pointSizer} /> : block.text}
    </>
  );
  const shared = { dir: paragraphDirection(block.rtl, block.text), className, style: paragraphStyle(block) };
  // Levels sit below the file-name heading (h3) of the preview header.
  return block.heading
    ? <p role="heading" aria-level={Math.min(block.heading + 3, 6)} {...shared}>{content}</p>
    : <p {...shared}>{content}</p>;
}

function ImageView({ block }: { block: ImageBlock }) {
  if (!isRasterDataUrl(block.src)) return null;
  const width = clampNumber(block.widthPt, 1, MAX_IMAGE_PT);
  return (
    <img
      src={block.src}
      alt={block.text}
      decoding="async"
      className="h-auto max-w-full self-center"
      style={{ width: width ? `${width}pt` : undefined }}
    />
  );
}

function BlockView({ block }: { block: TextBlock }) {
  if (block.kind === 'table') {
    return <div className="max-w-full overflow-x-auto"><PreviewTableView table={block.table} fontSize={pointSizer} className="text-sm" /></div>;
  }
  if (block.kind === 'image') return <ImageView block={block} />;
  return <ParagraphView block={block} />;
}

/**
 * Read-only OpenDocument text preview on a paper-like page: headings,
 * character and paragraph formatting, lists, tables and pictures. Each
 * paragraph uses the direction stated in the file, else the one inferred from
 * its first strong character (none: the page's own direction).
 */
export default function OfficeTextView({ text }: { text: TextDocumentData }) {
  const { t } = useTranslation('codeEditor');
  const formatted = text.blocks.some((block) => block.kind || block.runs);
  return (
    <div className="h-full w-full overflow-auto">
      <div className="mx-auto flex max-w-3xl flex-col gap-3 p-4">
        <p className="text-xs text-muted-foreground">{t(formatted ? 'officePreview.textFormattedNotice' : 'officePreview.textNotice')}</p>
        <article dir={formatted ? 'ltr' : undefined} className="flex flex-col gap-3 rounded-lg border border-border bg-white p-6 text-black shadow-sm">
          {text.blocks.length === 0 && (
            <p className="text-sm text-neutral-600">{t('officePreview.emptyDocument')}</p>
          )}
          {text.blocks.map((block, index) => (
            // Block order is fixed and duplicates are legitimate, so the index is the key.
            <BlockView key={index} block={block} />
          ))}
        </article>
        {text.truncated && <p className="text-xs text-muted-foreground">{t('officePreview.textTruncated')}</p>}
      </div>
    </div>
  );
}
