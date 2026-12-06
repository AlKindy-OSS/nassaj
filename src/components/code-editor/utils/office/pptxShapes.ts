// PowerPoint shape trees (slides, layouts, masters) as positioned preview
// shapes: text boxes, filled geometry, pictures and tables.

import { type LevelStyle, type ThemeColors, colorIn, fillOf, listStylesOf } from './drawingml';
import type { ImageLoader } from './embeddedImages';
import { MAX_IMAGES_PER_SLIDE, MAX_SHAPES_PER_SLIDE, type SlideBox, type SlideShape } from './previewModel';
import { fontRefStyle, readTable, readTextBody, type TextCascade } from './pptxText';
import { clampNumber, percentOf } from './styleValues';
import { attrByName, childrenByName, descendantsByName, relationshipId } from './zipXml';

/** A transform in EMU, as written in a:xfrm. */
export type EmuRect = { x: number; y: number; cx: number; cy: number; rot: number };

/** What a placeholder on a slide inherits from its layout and master. */
export type PlaceholderInfo = {
  xfrm?: EmuRect;
  anchor?: SlideShape['anchor'];
  fill?: string;
  geometry?: SlideShape['geometry'];
  lstStyles: LevelStyle[][];
};

/** Master text styles by placeholder category. */
export type TextStyles = { title: LevelStyle[]; body: LevelStyle[]; other: LevelStyle[] };

/** Everything needed to read the shapes of one part. */
export type ShapeContext = {
  theme: ThemeColors;
  rels: Map<string, string>;
  images: ImageLoader;
  slideSize: { cx: number; cy: number };
  textStyles: TextStyles;
  /** Inherited placeholder info, or null when the part's placeholders are not drawn. */
  placeholder: ((ph: Element) => PlaceholderInfo | undefined) | null;
  budget: { shapes: number; images: number };
  checkpoint: () => Promise<void>;
};

type Transform = (rect: EmuRect) => EmuRect;
const MAX_GROUP_DEPTH = 16;
const EMU_LIMIT = 1e12;

const emu = (element: Element | undefined, name: string): number => {
  const value = Number(element ? attrByName(element, name) : 0);
  return Number.isFinite(value) ? Math.min(Math.max(value, -EMU_LIMIT), EMU_LIMIT) : 0;
};

/** Reads an a:xfrm / p:xfrm element; undefined when it has no offset and extent. */
export function readXfrm(xfrm: Element | undefined): EmuRect | undefined {
  const off = xfrm ? childrenByName(xfrm, 'off')[0] : undefined;
  const ext = xfrm ? childrenByName(xfrm, 'ext')[0] : undefined;
  if (!xfrm || !off || !ext) return undefined;
  return { x: emu(off, 'x'), y: emu(off, 'y'), cx: Math.max(emu(ext, 'cx'), 0), cy: Math.max(emu(ext, 'cy'), 0), rot: emu(xfrm, 'rot') / 60000 };
}

/** Maps child coordinates of a group (chOff/chExt) into its parent's space. */
function groupTransform(group: Element, parent: Transform): Transform {
  const xfrm = childrenByName(childrenByName(group, 'grpSpPr')[0] ?? group, 'xfrm')[0];
  const own = readXfrm(xfrm);
  const chOff = xfrm ? childrenByName(xfrm, 'chOff')[0] : undefined;
  const chExt = xfrm ? childrenByName(xfrm, 'chExt')[0] : undefined;
  if (!own || !chOff || !chExt) return parent;
  const sx = emu(chExt, 'cx') > 0 ? own.cx / emu(chExt, 'cx') : 1;
  const sy = emu(chExt, 'cy') > 0 ? own.cy / emu(chExt, 'cy') : 1;
  return (rect) => parent({
    x: own.x + (rect.x - emu(chOff, 'x')) * sx, y: own.y + (rect.y - emu(chOff, 'y')) * sy, cx: rect.cx * sx, cy: rect.cy * sy, rot: rect.rot,
  });
}

/** An EMU rectangle as percent of the slide, clamped to a sane range. */
export function toSlideBox(rect: EmuRect, size: { cx: number; cy: number }): SlideBox {
  const box: SlideBox = { x: percentOf(rect.x, size.cx, -100, 200), y: percentOf(rect.y, size.cy, -100, 200), width: percentOf(rect.cx, size.cx, 0, 300), height: percentOf(rect.cy, size.cy, 0, 300) };
  const rotation = clampNumber(rect.rot, -360, 360);
  if (rotation) box.rotation = rotation;
  return box;
}

const ANCHORS: Record<string, SlideShape['anchor']> = { t: 'top', ctr: 'middle', b: 'bottom' };
const GEOMETRIES: Record<string, SlideShape['geometry']> = { ellipse: 'ellipse', roundRect: 'roundRect', rect: 'rect' };

/** Anchor, geometry, fill and list styles a shape defines for its placeholder descendants. */
export function placeholderInfoOf(sp: Element, theme: ThemeColors): PlaceholderInfo {
  const spPr = childrenByName(sp, 'spPr')[0];
  const txBody = childrenByName(sp, 'txBody')[0];
  const bodyPr = txBody ? childrenByName(txBody, 'bodyPr')[0] : undefined;
  const fill = fillOf(spPr, theme);
  const geometry = spPr ? GEOMETRIES[attrByName(childrenByName(spPr, 'prstGeom')[0] ?? spPr, 'prst') ?? ''] : undefined;
  return {
    xfrm: readXfrm(spPr ? childrenByName(spPr, 'xfrm')[0] : undefined),
    anchor: bodyPr ? ANCHORS[attrByName(bodyPr, 'anchor') ?? ''] : undefined,
    fill: fill === 'none' ? undefined : fill,
    geometry,
    lstStyles: [listStylesOf(txBody ? childrenByName(txBody, 'lstStyle')[0] : undefined, theme)],
  };
}

/** The p:ph element of a shape, if it is a placeholder. */
export const placeholderOf = (shape: Element): Element | undefined => {
  const nv = Array.from(shape.children).find((child) => child.localName.startsWith('nv'));
  const nvPr = nv ? childrenByName(nv, 'nvPr')[0] : undefined;
  return nvPr ? childrenByName(nvPr, 'ph')[0] : undefined;
};

const TITLE_TYPES = new Set(['title', 'ctrTitle']);
const OTHER_TYPES = new Set(['dt', 'ftr', 'sldNum', 'hdr']);

function textStylesFor(ph: Element | undefined, styles: TextStyles): LevelStyle[] {
  if (!ph) return styles.other;
  const type = attrByName(ph, 'type') ?? 'obj';
  if (TITLE_TYPES.has(type)) return styles.title;
  return OTHER_TYPES.has(type) ? styles.other : styles.body;
}

const styleRefColor = (sp: Element, name: string, theme: ThemeColors): string | undefined => {
  const style = childrenByName(sp, 'style')[0];
  const ref = style ? childrenByName(style, name)[0] : undefined;
  return ref && attrByName(ref, 'idx') !== '0' ? colorIn(ref, theme) : undefined;
};

function lineOf(spPr: Element | undefined, sp: Element, theme: ThemeColors): string | undefined {
  const ln = spPr ? childrenByName(spPr, 'ln')[0] : undefined;
  const fill = fillOf(ln, theme);
  if (fill === 'none') return undefined;
  return fill ?? styleRefColor(sp, 'lnRef', theme);
}

/** A p:sp as a preview shape; null when it is invisible or cannot be placed. */
function readSp(sp: Element, ctx: ShapeContext, transform: Transform): SlideShape | null {
  const ph = placeholderOf(sp);
  if (ph && !ctx.placeholder) return null;
  const inherited = ph ? ctx.placeholder?.(ph) : undefined;
  const own = placeholderInfoOf(sp, ctx.theme);
  const rect = own.xfrm ?? inherited?.xfrm;
  if (!rect) return null;
  const spPr = childrenByName(sp, 'spPr')[0];
  const fill = fillOf(spPr, ctx.theme);
  const cascade: TextCascade = [textStylesFor(ph, ctx.textStyles), fontRefStyle(sp, ctx.theme), ...(inherited?.lstStyles ?? [])];
  const shape: SlideShape = { box: toSlideBox(transform(rect), ctx.slideSize) };
  const paragraphs = readTextBody(childrenByName(sp, 'txBody')[0], cascade, ctx.theme);
  const resolvedFill = fill === 'none' ? undefined : fill ?? inherited?.fill ?? styleRefColor(sp, 'fillRef', ctx.theme);
  const line = lineOf(spPr, sp, ctx.theme);
  const geometry = own.geometry ?? inherited?.geometry;
  const anchor = own.anchor ?? inherited?.anchor;
  if (paragraphs.length > 0) shape.paragraphs = paragraphs;
  if (resolvedFill) shape.fill = resolvedFill;
  if (line) shape.line = line;
  if (geometry && geometry !== 'rect') shape.geometry = geometry;
  if (anchor) shape.anchor = anchor;
  return paragraphs.length > 0 || resolvedFill || line ? shape : null;
}

async function readPicture(pic: Element, ctx: ShapeContext, transform: Transform): Promise<SlideShape | null> {
  if (ctx.budget.images >= MAX_IMAGES_PER_SLIDE) return null;
  const ph = placeholderOf(pic);
  const spPr = childrenByName(pic, 'spPr')[0];
  const rect = readXfrm(spPr ? childrenByName(spPr, 'xfrm')[0] : undefined) ?? (ph ? ctx.placeholder?.(ph)?.xfrm : undefined);
  const blip = descendantsByName(childrenByName(pic, 'blipFill')[0] ?? pic, 'blip')[0];
  if (!rect || !blip) return null;
  ctx.budget.images += 1;
  const src = await ctx.images.load(ctx.rels.get(relationshipId(blip) || attrByName(blip, 'embed') || ''));
  if (!src) return null;
  const cNvPr = descendantsByName(pic, 'cNvPr')[0];
  return { box: toSlideBox(transform(rect), ctx.slideSize), image: { src, alt: (cNvPr && attrByName(cNvPr, 'descr')) || '' } };
}

function readGraphicFrame(frame: Element, ctx: ShapeContext, transform: Transform): SlideShape | null {
  const rect = readXfrm(childrenByName(frame, 'xfrm')[0]);
  const table = descendantsByName(frame, 'tbl')[0];
  if (!rect || !table) return null;
  return { box: toSlideBox(transform(rect), ctx.slideSize), table: readTable(table, ctx.theme) };
}

/** Prefers the fallback of mc:AlternateContent (plain DrawingML) over newer choices. */
const alternateContent = (element: Element): Element | undefined =>
  childrenByName(element, 'Fallback')[0] ?? childrenByName(element, 'Choice')[0];

async function readShape(element: Element, ctx: ShapeContext, transform: Transform): Promise<SlideShape | null> {
  const cNvPr = descendantsByName(element, 'cNvPr')[0];
  if (cNvPr && attrByName(cNvPr, 'hidden') === '1') return null;
  switch (element.localName) {
    case 'sp':
    case 'cxnSp': return readSp(element, ctx, transform);
    case 'pic': return readPicture(element, ctx, transform);
    case 'graphicFrame': return readGraphicFrame(element, ctx, transform);
    default: return null;
  }
}

/**
 * Reads a shape tree (p:spTree or a group) into `out` in drawing order,
 * honouring the per-slide shape and picture caps.
 */
export async function collectShapes(tree: Element, ctx: ShapeContext, out: SlideShape[], transform: Transform = (rect) => rect, depth = 0): Promise<void> {
  for (const child of Array.from(tree.children)) {
    if (ctx.budget.shapes >= MAX_SHAPES_PER_SLIDE) return;
    await ctx.checkpoint();
    const nested = child.localName === 'grpSp' ? child : child.localName === 'AlternateContent' ? alternateContent(child) : undefined;
    if (nested) {
      if (depth < MAX_GROUP_DEPTH) await collectShapes(nested, ctx, out, child === nested ? groupTransform(child, transform) : transform, depth + 1);
      continue;
    }
    const shape = await readShape(child, ctx, transform);
    if (!shape) continue;
    out.push(shape);
    ctx.budget.shapes += 1;
  }
}
