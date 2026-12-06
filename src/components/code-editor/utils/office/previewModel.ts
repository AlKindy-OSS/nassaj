// Dependency-free preview models and display limits shared by the parsers
// (lazy chunk) and the viewers (main chunk). Keep this file import-free so the
// viewers never pull jszip, docx-preview or DOMPurify into the main bundle.
//
// Every style value in these models comes from an untrusted file, so parsers
// store only validated primitives (#rrggbb colours, clamped numbers, closed
// enums, raster data: URLs) and the viewers re-check them before use.

export const MAX_SLIDES = 300;
/** Total extracted text kept for text-only previews (slides, OpenDocument text). */
export const MAX_TEXT_CHARS = 1_000_000;
/** Shapes drawn per slide (group members count individually). */
export const MAX_SHAPES_PER_SLIDE = 200;
/** Embedded pictures drawn per slide; further pictures are skipped. */
export const MAX_IMAGES_PER_SLIDE = 24;
/** Embedded pictures in a whole OpenDocument text. */
export const MAX_DOCUMENT_IMAGES = 200;
/** Raw bytes of all embedded pictures in one preview. */
export const MAX_EMBEDDED_IMAGE_BYTES = 24 * 1024 * 1024;
/** One embedded picture larger than this is skipped. */
export const MAX_SINGLE_IMAGE_BYTES = 8 * 1024 * 1024;
export const MAX_TABLE_ROWS = 200;
export const MAX_TABLE_COLUMNS = 40;

/** Paragraph alignment: physical values for DrawingML, logical ones for ODF `start`/`end`. */
export type TextAlign = 'left' | 'center' | 'right' | 'justify' | 'start' | 'end';

/** A run of text with uniform character formatting. `color` is always `#rrggbb`. */
export type TextRun = {
  text: string;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strike?: boolean;
  color?: string;
  highlight?: string;
  sizePt?: number;
};

/** A formatted paragraph; `bullet` is the visible list marker ("•", "3.", …). */
export type RichParagraph = {
  runs: TextRun[];
  align?: TextAlign;
  /** Explicit direction from the file (true rtl, false ltr); undefined = infer from the text. */
  rtl?: boolean;
  /** List/outline nesting depth, 0 for top level. */
  level?: number;
  bullet?: string;
};

export type TableCell = { paragraphs: RichParagraph[]; fill?: string; colSpan?: number; rowSpan?: number };
export type PreviewTable = { rows: TableCell[][]; rtl?: boolean };

/** Shape position and size in percent of the slide; rotation in degrees. */
export type SlideBox = { x: number; y: number; width: number; height: number; rotation?: number };

export type SlideShape = {
  box: SlideBox;
  geometry?: 'rect' | 'ellipse' | 'roundRect';
  fill?: string;
  line?: string;
  anchor?: 'top' | 'middle' | 'bottom';
  paragraphs?: RichParagraph[];
  image?: { src: string; alt: string };
  table?: PreviewTable;
};

/**
 * One slide. `paragraphs` is the plain text in reading order (always set);
 * `shapes` is present when the positioned layout could be read.
 */
export type SlideText = {
  number: number;
  paragraphs: string[];
  background?: string;
  backgroundImage?: string;
  shapes?: SlideShape[];
};
/** `size` is the slide size in points when known (positioned preview). */
export type PresentationData = { slides: SlideText[]; truncated: boolean; size?: { width: number; height: number } };

/** A paragraph or heading; `runs` carries its formatting when known. */
export type ParagraphBlock = {
  kind?: 'paragraph';
  text: string;
  /** Outline level for headings, null for paragraphs. */
  heading: number | null;
  runs?: TextRun[];
  align?: TextAlign;
  rtl?: boolean;
  level?: number;
  bullet?: string;
};
export type TableBlock = { kind: 'table'; text: string; heading: null; table: PreviewTable };
export type ImageBlock = { kind: 'image'; text: string; heading: null; src: string; widthPt?: number; heightPt?: number };
export type TextBlock = ParagraphBlock | TableBlock | ImageBlock;
export type TextDocumentData = { blocks: TextBlock[]; truncated: boolean };
