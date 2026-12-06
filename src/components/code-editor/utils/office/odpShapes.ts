// OpenDocument presentation pages as positioned preview shapes.

import type { ImageLoader } from './embeddedImages';
import { type OdfStyles, odfLengthPt } from './odfStyles';
import { type InheritedFormat, frameAltText, internalHref, listMarker, readOdfParagraph, readOdfTable } from './odfText';
import { MAX_IMAGES_PER_SLIDE, MAX_SHAPES_PER_SLIDE, type RichParagraph, type SlideBox, type SlideShape, type SlideText } from './previewModel';
import { clampNumber, percentOf } from './styleValues';
import { attrByName, childrenByName } from './zipXml';

/** What is needed to draw the pages of one presentation. */
export type OdpContext = {
  styles: OdfStyles;
  images: ImageLoader;
  /** Page size in points. */
  size: { width: number; height: number };
  checkpoint: () => Promise<void>;
};

type PageBudget = { shapes: number; images: number };

const DEFAULT_FONT_PT = 18;
const MAX_GROUP_DEPTH = 16;
const MAX_PARAGRAPH_DEPTH = 12;
const SHAPE_ELEMENTS = new Set(['frame', 'custom-shape', 'rect', 'ellipse', 'polygon', 'path', 'circle']);
const ROTATE = /rotate\s*\(\s*(-?\d+(?:\.\d+)?(?:e-?\d+)?)\s*\)/i;
const TRANSLATE = /translate\s*\(\s*(-?[\d.]+[a-z]+)\s+(-?[\d.]+[a-z]+)\s*\)/i;

/** Position of a drawing element as percent of the page (svg:x/y, or draw:transform's translate). */
function boxOf(element: Element, size: OdpContext['size']): SlideBox | null {
  const transform = attrByName(element, 'transform') ?? '';
  const translate = TRANSLATE.exec(transform);
  const x = odfLengthPt(attrByName(element, 'x')) ?? odfLengthPt(translate?.[1]);
  const y = odfLengthPt(attrByName(element, 'y')) ?? odfLengthPt(translate?.[2]);
  const width = odfLengthPt(attrByName(element, 'width'));
  const height = odfLengthPt(attrByName(element, 'height'));
  if (x === undefined || y === undefined || width === undefined || height === undefined) return null;
  const box: SlideBox = { x: percentOf(x, size.width, -100, 200), y: percentOf(y, size.height, -100, 200), width: percentOf(width, size.width, 0, 300), height: percentOf(height, size.height, 0, 300) };
  const radians = Number(ROTATE.exec(transform)?.[1]);
  const rotation = Number.isFinite(radians) ? clampNumber((-radians * 180) / Math.PI, -360, 360) : undefined;
  if (rotation) box.rotation = rotation;
  return box;
}

const ODF = 'urn:oasis:names:tc:opendocument:xmlns';
const PRESENTATION_NS = `${ODF}:presentation:1.0`;
const DRAW_NS = `${ODF}:drawing:1.0`;

/** The style family and name that format a drawing element (presentation style first). */
function styleRef(element: Element): [family: string, name: string | null] {
  const presentation = element.getAttributeNS(PRESENTATION_NS, 'style-name');
  return presentation ? ['presentation', presentation] : ['graphic', element.getAttributeNS(DRAW_NS, 'style-name')];
}

/** Paragraphs (and list items with markers) directly in a text container. */
function shapeParagraphs(container: Element, styles: OdfStyles, inherited: InheritedFormat, out: RichParagraph[], list?: { style: string | null; level: number }, depth = 0): void {
  for (const child of Array.from(container.children)) {
    if (child.localName === 'p' || child.localName === 'h') {
      out.push(readOdfParagraph(child, styles, inherited));
    } else if (child.localName === 'list' && depth < MAX_PARAGRAPH_DEPTH) {
      const style = attrByName(child, 'style-name') ?? list?.style ?? null;
      const level = (list?.level ?? 0) + 1;
      childrenByName(child, 'list-item').forEach((item, index) => {
        const start = out.length;
        shapeParagraphs(item, styles, inherited, out, { style, level }, depth + 1);
        const first = out[start];
        if (!first) return;
        const marker = listMarker(styles, style, level, index + 1);
        if (marker) first.bullet = marker;
        out.slice(start).forEach((paragraph) => { paragraph.level ??= level - 1; });
      });
    } else if (child.localName === 'text-box' && depth < MAX_PARAGRAPH_DEPTH) {
      shapeParagraphs(child, styles, inherited, out, list, depth + 1);
    }
  }
}

const GEOMETRY: Record<string, SlideShape['geometry']> = { ellipse: 'ellipse', circle: 'ellipse', 'round-rectangle': 'roundRect', 'round-square': 'roundRect' };

function geometryOf(element: Element): SlideShape['geometry'] | undefined {
  if (element.localName === 'ellipse' || element.localName === 'circle') return 'ellipse';
  const geometry = childrenByName(element, 'enhanced-geometry')[0];
  return geometry ? GEOMETRY[attrByName(geometry, 'type') ?? ''] : undefined;
}

/** The picture of a frame, as a validated data URL, within the per-page cap. */
async function frameImage(frame: Element, ctx: OdpContext, budget: PageBudget): Promise<string | null> {
  const image = childrenByName(frame, 'image')[0];
  if (!image || budget.images >= MAX_IMAGES_PER_SLIDE) return null;
  budget.images += 1;
  return ctx.images.load(internalHref(attrByName(image, 'href')) ?? undefined);
}

async function readShape(element: Element, ctx: OdpContext, budget: PageBudget): Promise<SlideShape | null> {
  const box = boxOf(element, ctx.size);
  if (!box) return null;
  const [family, name] = styleRef(element);
  const graphic = ctx.styles.graphicStyle(family, name);
  const inherited: InheritedFormat = { run: ctx.styles.textStyle(family, name, { sizePt: DEFAULT_FONT_PT }, true), paragraph: ctx.styles.paragraphStyle(family, name) };
  const shape: SlideShape = { box };
  const paragraphs: RichParagraph[] = [];
  shapeParagraphs(element, ctx.styles, inherited, paragraphs);
  const table = childrenByName(element, 'table')[0];
  const src = element.localName === 'frame' ? await frameImage(element, ctx, budget) : null;
  if (src) shape.image = { src, alt: frameAltText(element) };
  if (table) shape.table = readOdfTable(table, ctx.styles);
  if (paragraphs.some((paragraph) => paragraph.runs.length > 0)) shape.paragraphs = paragraphs;
  if (graphic.fill) shape.fill = graphic.fill;
  if (graphic.line && element.localName !== 'frame') shape.line = graphic.line;
  if (graphic.anchor) shape.anchor = graphic.anchor;
  const geometry = geometryOf(element);
  if (geometry) shape.geometry = geometry;
  return shape.paragraphs || shape.image || shape.table || shape.fill || shape.line ? shape : null;
}

async function collect(container: Element, ctx: OdpContext, budget: PageBudget, out: SlideShape[], depth: number): Promise<void> {
  for (const child of Array.from(container.children)) {
    if (budget.shapes >= MAX_SHAPES_PER_SLIDE) return;
    await ctx.checkpoint();
    if (child.localName === 'g' && depth < MAX_GROUP_DEPTH) {
      await collect(child, ctx, budget, out, depth + 1);
      continue;
    }
    if (!SHAPE_ELEMENTS.has(child.localName)) continue;
    const shape = await readShape(child, ctx, budget);
    if (!shape) continue;
    out.push(shape);
    budget.shapes += 1;
  }
}

/** Positioned shapes and background colour of one draw:page (notes and forms are skipped). */
export async function drawOdpPage(page: Element, ctx: OdpContext): Promise<Pick<SlideText, 'shapes' | 'background'>> {
  const shapes: SlideShape[] = [];
  await collect(page, ctx, { shapes: 0, images: 0 }, shapes, 0);
  const own = ctx.styles.graphicStyle('drawing-page', attrByName(page, 'style-name')).fill;
  const background = own ?? ctx.styles.graphicStyle('drawing-page', ctx.styles.masterPageStyle(attrByName(page, 'master-page-name'))).fill;
  return background ? { shapes, background } : { shapes };
}
