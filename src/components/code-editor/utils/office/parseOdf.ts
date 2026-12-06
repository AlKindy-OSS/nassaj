import { createCheckpoint } from './cancellation';
import { ImageLoader } from './embeddedImages';
import { OdfStyles, odfLengthPt } from './odfStyles';
import { SKIPPED_CONTAINERS, SKIPPED_INLINE, frameAltText, internalHref, listMarker, readOdfParagraph, readOdfTable, whitespaceOf } from './odfText';
import { drawOdpPage } from './odpShapes';
import {
  MAX_DOCUMENT_IMAGES, MAX_SLIDES, MAX_TEXT_CHARS,
  type ParagraphBlock, type PresentationData, type SlideText, type TextBlock, type TextDocumentData,
} from './previewModel';
import { clampNumber } from './styleValues';
import { OfficeParseError, attrByName, childrenByName, descendantsByName, elementsInOrder, type OfficePackage } from './zipXml';

// OpenDocument text (.odt) previews keep headings, character and paragraph
// formatting, lists, tables and pictures; presentations (.odp) are drawn as
// positioned pages (see odpShapes.ts).

export const MAX_TEXT_BLOCKS = 5000;
const MAX_NESTING = 32;
const MAX_LIST_LEVEL = 10;
const DEFAULT_PAGE = { width: 793.7, height: 446.46 }; // 28cm × 15.75cm

/** The visible text of an ODF paragraph, expanding spaces, tabs and breaks. */
export function odfParagraphText(paragraph: Element): string {
  let text = '';
  const walk = (node: Node): void => {
    for (let child = node.firstChild; child; child = child.nextSibling) {
      if (child.nodeType === 3) {
        text += child.nodeValue ?? '';
        continue;
      }
      if (child.nodeType !== 1) continue;
      const element = child as Element;
      const space = whitespaceOf(element);
      if (space !== null) text += space;
      else if (!SKIPPED_INLINE.has(element.localName)) walk(element);
    }
  };
  walk(paragraph);
  return text;
}

/** True when the element sits inside notes, annotations or tracked changes. */
function isOutOfFlow(element: Element, root: Element): boolean {
  for (let parent = element.parentElement; parent && parent !== root; parent = parent.parentElement) {
    if (SKIPPED_CONTAINERS.has(parent.localName)) return true;
  }
  return false;
}

/** Plain text of the paragraphs and headings under `root`, in document order. */
function plainParagraphs(root: Element): string[] {
  const texts: string[] = [];
  for (const element of elementsInOrder(root)) {
    if (texts.length > MAX_TEXT_BLOCKS) break;
    if ((element.localName !== 'p' && element.localName !== 'h') || isOutOfFlow(element, root)) continue;
    const text = odfParagraphText(element).trim();
    if (text !== '') texts.push(text);
  }
  return texts;
}

const OFFICE_NS = 'urn:oasis:names:tc:opendocument:xmlns:office:1.0';

async function readPackage(pkg: OfficePackage, bodyName: 'text' | 'presentation'): Promise<{ body: Element; styles: OdfStyles }> {
  const content = await pkg.readXml('content.xml');
  const body = content?.getElementsByTagNameNS(OFFICE_NS, bodyName)[0];
  if (!content || !body) throw new OfficeParseError(`Missing office:${bodyName} body`);
  return { body, styles: new OdfStyles([await pkg.readXml('styles.xml'), content]) };
}

/** Frames anchored in a paragraph, excluding frames nested in other frames or in notes. */
function topLevelFrames(paragraph: Element): Element[] {
  return descendantsByName(paragraph, 'frame').filter((frame) => {
    for (let parent = frame.parentElement; parent && parent !== paragraph; parent = parent.parentElement) {
      if (parent.localName === 'frame' || SKIPPED_CONTAINERS.has(parent.localName)) return false;
    }
    return true;
  });
}

type ListContext = { style: string | null; level: number; marker?: string };

/** Walks an ODT body into formatted blocks within the text, block and picture caps. */
class OdtReader {
  readonly blocks: TextBlock[] = [];
  truncated = false;
  private chars = 0;
  private images = 0;

  constructor(private readonly styles: OdfStyles, private readonly loader: ImageLoader, private readonly checkpoint: () => Promise<void>) {}

  private push(block: TextBlock): void {
    this.chars += block.text.length;
    if (this.blocks.length >= MAX_TEXT_BLOCKS || this.chars > MAX_TEXT_CHARS) this.truncated = true;
    else this.blocks.push(block);
  }

  /** Reads the children of a container (body, section, list item, text box…). */
  async walk(container: Element, depth: number, list?: ListContext): Promise<void> {
    for (const child of Array.from(container.children)) {
      if (this.truncated) return;
      await this.checkpoint();
      const name = child.localName;
      if (name === 'p' || name === 'h') await this.paragraph(child, depth, list);
      else if (name === 'list') await this.list(child, depth, list);
      else if (name === 'table') this.table(child);
      else if (!SKIPPED_CONTAINERS.has(name) && depth < MAX_NESTING) await this.walk(child, depth + 1, list);
    }
  }

  private async paragraph(element: Element, depth: number, list?: ListContext): Promise<void> {
    const rich = readOdfParagraph(element, this.styles);
    const text = rich.runs.map((run) => run.text).join('');
    const level = Number(attrByName(element, 'outline-level') ?? 1);
    const block: ParagraphBlock = { text, heading: element.localName === 'h' ? Math.min(Math.max(level || 1, 1), 6) : null, ...rich };
    if (list) {
      block.level = list.level - 1;
      if (list.marker) block.bullet = list.marker;
      list.marker = undefined;
    }
    if (text.trim() !== '') this.push(block);
    for (const frame of topLevelFrames(element)) await this.frame(frame, depth);
  }

  private async frame(frame: Element, depth: number): Promise<void> {
    const image = childrenByName(frame, 'image')[0];
    const textBox = childrenByName(frame, 'text-box')[0];
    if (textBox && depth < MAX_NESTING) await this.walk(textBox, depth + 1);
    if (!image || this.images >= MAX_DOCUMENT_IMAGES) return;
    this.images += 1;
    const src = await this.loader.load(internalHref(attrByName(image, 'href')) ?? undefined);
    if (!src) return;
    const size = (name: string) => clampNumber(odfLengthPt(attrByName(frame, name)), 1, 2000);
    this.push({ kind: 'image', text: frameAltText(frame), heading: null, src, widthPt: size('width'), heightPt: size('height') });
  }

  private async list(list: Element, depth: number, parent?: ListContext): Promise<void> {
    const style = attrByName(list, 'style-name') ?? parent?.style ?? null;
    const level = Math.min((parent?.level ?? 0) + 1, MAX_LIST_LEVEL);
    let index = 0;
    for (const item of Array.from(list.children)) {
      if (item.localName !== 'list-item' && item.localName !== 'list-header') continue;
      if (item.localName === 'list-item') index += 1;
      const marker = item.localName === 'list-item' ? listMarker(this.styles, style, level, index) : undefined;
      if (depth < MAX_NESTING) await this.walk(item, depth + 1, { style, level, marker });
    }
  }

  private table(element: Element): void {
    const table = readOdfTable(element, this.styles);
    const text = table.rows.flatMap((row) => row.flatMap((cell) => cell.paragraphs.flatMap((p) => p.runs.map((run) => run.text)))).join(' ');
    this.push({ kind: 'table', text, heading: null, table });
  }
}

/** Extracts formatted paragraphs, headings, lists, tables and pictures from an ODT package. */
export async function parseOdt(pkg: OfficePackage, signal?: AbortSignal): Promise<TextDocumentData> {
  const { body, styles } = await readPackage(pkg, 'text');
  const reader = new OdtReader(styles, new ImageLoader(pkg), createCheckpoint(signal));
  await reader.walk(body, 0);
  return { blocks: reader.blocks, truncated: reader.truncated };
}

/** Draws each page (draw:page) of an ODP package; speaker notes are skipped. */
export async function parseOdp(pkg: OfficePackage, signal?: AbortSignal): Promise<PresentationData> {
  const checkpoint = createCheckpoint(signal);
  const { body, styles } = await readPackage(pkg, 'presentation');
  const pages = descendantsByName(body, 'page');
  const size = styles.pageSize(pages[0] ? attrByName(pages[0], 'master-page-name') : null) ?? DEFAULT_PAGE;
  const images = new ImageLoader(pkg);
  const slides: SlideText[] = [];
  let chars = 0;
  for (const [index, page] of pages.slice(0, MAX_SLIDES).entries()) {
    await checkpoint();
    const paragraphs = plainParagraphs(page);
    chars += paragraphs.reduce((total, text) => total + text.length, 0);
    if (chars > MAX_TEXT_CHARS) return { slides, truncated: true, size };
    slides.push({ number: index + 1, paragraphs, ...(await drawOdpPage(page, { styles, images, size, checkpoint })) });
  }
  return { slides, truncated: pages.length > MAX_SLIDES, size };
}
