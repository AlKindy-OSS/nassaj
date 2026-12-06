import { createCheckpoint } from './cancellation';
import { type ThemeColors, colorIn, fillOf, listStylesOf, readThemeColors } from './drawingml';
import { ImageLoader } from './embeddedImages';
import {
  type PlaceholderInfo, type ShapeContext, type TextStyles,
  collectShapes, placeholderInfoOf, placeholderOf,
} from './pptxShapes';
import { MAX_SHAPES_PER_SLIDE, MAX_SLIDES, MAX_TEXT_CHARS, type PresentationData, type SlideShape, type SlideText } from './previewModel';
import { OfficeParseError, attrByName, childrenByName, descendantsByName, relationshipId, type OfficePackage } from './zipXml';

// Slides are drawn at their real size: shapes placed by their transforms (or
// their layout/master placeholder's), with master decorations underneath.

const EMU_PER_PT = 12700;
const DEFAULT_SLIDE_SIZE = { cx: 9144000, cy: 6858000 };
const MAX_SLIDE_EMU = 51206400; // PowerPoint's 56 in maximum

/** Text paragraphs of one slide part, in reading order, empty ones dropped. */
export function slideParagraphs(doc: Document): string[] {
  return descendantsByName(doc, 'p')
    .filter((p) => p.namespaceURI?.includes('drawingml'))
    .map((p) => descendantsByName(p, 't').map((t) => t.textContent ?? '').join('').trim())
    .filter((text) => text !== '');
}

type Background = { color?: string; image?: string };
type PlaceholderEntry = { type: string; idx: string | null; info: PlaceholderInfo };

/** A parsed master or layout: what slides below it inherit, plus its own decorations. */
type TemplatePart = {
  theme: ThemeColors;
  textStyles: TextStyles;
  placeholders: PlaceholderEntry[];
  background?: Background;
  decorations: SlideShape[];
  showMasterShapes: boolean;
  master?: TemplatePart;
};

const relsPathOf = (path: string): string => {
  const slash = path.lastIndexOf('/');
  return `${path.slice(0, slash + 1)}_rels/${path.slice(slash + 1)}.rels`;
};
const dirOf = (path: string): string => path.slice(0, path.lastIndexOf('/'));
const findRel = (rels: Map<string, string>, folder: string): string | undefined =>
  Array.from(rels.values()).find((target) => target.includes(`/${folder}/`) || target.startsWith(`${folder}/`));

function readSlideSize(presentation: Document): { cx: number; cy: number } {
  const size = descendantsByName(presentation, 'sldSz')[0];
  const read = (name: string) => Number(size ? attrByName(size, name) : NaN);
  const [cx, cy] = [read('cx'), read('cy')];
  const valid = (value: number) => Number.isFinite(value) && value >= EMU_PER_PT && value <= MAX_SLIDE_EMU;
  return valid(cx) && valid(cy) ? { cx, cy } : DEFAULT_SLIDE_SIZE;
}

const showsMasterShapes = (doc: Document): boolean => attrByName(doc.documentElement, 'showMasterSp') !== '0';

async function readBackground(doc: Document, rels: Map<string, string>, theme: ThemeColors, images: ImageLoader): Promise<Background | undefined> {
  const bg = descendantsByName(doc, 'bg')[0];
  if (!bg) return undefined;
  const bgPr = childrenByName(bg, 'bgPr')[0];
  const bgRef = childrenByName(bg, 'bgRef')[0];
  const fill = bgPr ? fillOf(bgPr, theme) : colorIn(bgRef, theme);
  const blip = bgPr ? descendantsByName(bgPr, 'blip')[0] : undefined;
  const image = blip ? await images.load(rels.get(relationshipId(blip))) : null;
  const background: Background = {};
  if (fill && fill !== 'none') background.color = fill;
  if (image) background.image = image;
  return background;
}

function placeholderEntries(doc: Document, theme: ThemeColors): PlaceholderEntry[] {
  const tree = descendantsByName(doc, 'spTree')[0];
  return (tree ? descendantsByName(tree, 'sp') : []).flatMap((sp) => {
    const ph = placeholderOf(sp);
    return ph ? [{ type: attrByName(ph, 'type') ?? 'obj', idx: attrByName(ph, 'idx'), info: placeholderInfoOf(sp, theme) }] : [];
  });
}

const TITLE_TYPES = new Set(['title', 'ctrTitle']);
const sameKind = (a: string, b: string) => a === b || (TITLE_TYPES.has(a) && TITLE_TYPES.has(b));
const masterType = (type: string) => (TITLE_TYPES.has(type) ? 'title' : ['dt', 'ftr', 'sldNum', 'hdr'].includes(type) ? type : 'body');

/** Finds a placeholder in a template part by idx, then by type. */
function matchPlaceholder(entries: PlaceholderEntry[], type: string, idx: string | null): PlaceholderInfo | undefined {
  return (idx !== null ? entries.find((entry) => entry.idx === idx) : undefined)?.info
    ?? entries.find((entry) => sameKind(entry.type, type))?.info;
}

/** Placeholder inheritance for shapes of a part whose template is `layout` (or a master). */
function placeholderLookup(template: TemplatePart): (ph: Element) => PlaceholderInfo | undefined {
  return (ph) => {
    const type = attrByName(ph, 'type') ?? 'obj';
    const near = matchPlaceholder(template.placeholders, type, attrByName(ph, 'idx'));
    const far = template.master ? matchPlaceholder(template.master.placeholders, masterType(type), null) : undefined;
    if (!near && !far) return undefined;
    return {
      xfrm: near?.xfrm ?? far?.xfrm,
      anchor: near?.anchor ?? far?.anchor,
      fill: near?.fill ?? far?.fill,
      geometry: near?.geometry ?? far?.geometry,
      lstStyles: [...(far?.lstStyles ?? []), ...(near?.lstStyles ?? [])],
    };
  };
}

/** Loads and caches masters and layouts, reading each part only once. */
class TemplateCache {
  private readonly parts = new Map<string, Promise<TemplatePart | undefined>>();

  constructor(private readonly pkg: OfficePackage, private readonly slideSize: { cx: number; cy: number },
    private readonly images: ImageLoader, private readonly checkpoint: () => Promise<void>) {}

  /** A layout part with its master, or undefined when the layout is absent. */
  layout(path: string | undefined): Promise<TemplatePart | undefined> {
    return path ? this.cached(path, () => this.load(path, 'slideMasters')) : Promise.resolve(undefined);
  }

  private master(path: string | undefined): Promise<TemplatePart | undefined> {
    return path ? this.cached(path, () => this.load(path, null)) : Promise.resolve(undefined);
  }

  private cached(path: string, load: () => Promise<TemplatePart | undefined>): Promise<TemplatePart | undefined> {
    let part = this.parts.get(path);
    if (!part) {
      part = load();
      this.parts.set(path, part);
    }
    return part;
  }

  private async load(path: string, masterFolder: string | null): Promise<TemplatePart | undefined> {
    const doc = await this.pkg.readXml(path);
    if (!doc) return undefined;
    const rels = await this.pkg.readRelationships(relsPathOf(path), dirOf(path));
    const master = masterFolder ? await this.master(findRel(rels, masterFolder)) : undefined;
    const theme = master?.theme ?? readThemeColors(await this.pkg.readXml(findRel(rels, 'theme') ?? ''));
    const part: TemplatePart = {
      theme,
      textStyles: master?.textStyles ?? readTextStyles(doc, theme),
      placeholders: placeholderEntries(doc, theme),
      background: await readBackground(doc, rels, theme, this.images),
      decorations: [],
      showMasterShapes: showsMasterShapes(doc),
      master,
    };
    part.decorations = await drawTree(doc, this.context(part, rels, null));
    return part;
  }

  /** A shape-reading context for a part under `template`. */
  context(template: TemplatePart, rels: Map<string, string>, placeholderTemplate: TemplatePart | null): ShapeContext {
    return {
      theme: template.theme, rels, images: this.images, slideSize: this.slideSize, textStyles: template.textStyles,
      placeholder: placeholderTemplate ? placeholderLookup(placeholderTemplate) : null,
      budget: { shapes: 0, images: 0 }, checkpoint: this.checkpoint,
    };
  }
}

function readTextStyles(master: Document, theme: ThemeColors): TextStyles {
  const txStyles = descendantsByName(master, 'txStyles')[0];
  const styles = (name: string) => listStylesOf(txStyles ? childrenByName(txStyles, name)[0] : undefined, theme);
  return { title: styles('titleStyle'), body: styles('bodyStyle'), other: styles('otherStyle') };
}

async function drawTree(doc: Document, ctx: ShapeContext): Promise<SlideShape[]> {
  const shapes: SlideShape[] = [];
  const tree = descendantsByName(doc, 'spTree')[0];
  if (tree) await collectShapes(tree, ctx, shapes);
  return shapes;
}

const EMPTY_TEMPLATE: TemplatePart = {
  theme: new Map(), textStyles: { title: [], body: [], other: [] }, placeholders: [], decorations: [], showMasterShapes: true,
};

/** Positioned shapes and background of one slide (decorations from master and layout first). */
async function drawSlide(doc: Document, rels: Map<string, string>, layout: TemplatePart | undefined, templates: TemplateCache): Promise<Pick<SlideText, 'shapes' | 'background' | 'backgroundImage'>> {
  const template = layout ?? EMPTY_TEMPLATE;
  const ctx = templates.context(template, rels, template);
  const own = await drawTree(doc, ctx);
  const showLayout = showsMasterShapes(doc);
  const decorations = [
    ...(showLayout && template.showMasterShapes ? template.master?.decorations ?? [] : []),
    ...(showLayout ? template.decorations : []),
  ];
  const background = (await readBackground(doc, rels, template.theme, ctx.images)) ?? template.background ?? template.master?.background;
  const result: Pick<SlideText, 'shapes' | 'background' | 'backgroundImage'> = { shapes: [...decorations, ...own].slice(-MAX_SHAPES_PER_SLIDE) };
  if (background?.color) result.background = background.color;
  if (background?.image) result.backgroundImage = background.image;
  return result;
}

/** Extracts each slide of a PPTX-family package (pptx/pptm/ppsx/potx): text plus positioned layout. */
export async function parsePptx(pkg: OfficePackage, signal?: AbortSignal): Promise<PresentationData> {
  const checkpoint = createCheckpoint(signal);
  const presentation = await pkg.readXml('ppt/presentation.xml');
  if (!presentation) throw new OfficeParseError('Missing ppt/presentation.xml');
  const relationships = await pkg.readRelationships('ppt/_rels/presentation.xml.rels', 'ppt');
  const slideSize = readSlideSize(presentation);
  const templates = new TemplateCache(pkg, slideSize, new ImageLoader(pkg), checkpoint);
  const slideIds = descendantsByName(presentation, 'sldId');
  const slides: SlideText[] = [];
  let chars = 0;
  let truncated = slideIds.length > MAX_SLIDES;
  for (const [index, slideId] of slideIds.slice(0, MAX_SLIDES).entries()) {
    await checkpoint();
    const target = relationships.get(relationshipId(slideId));
    const doc = target ? await pkg.readXml(target) : null;
    if (!doc || !target) continue;
    const paragraphs = slideParagraphs(doc);
    chars += paragraphs.reduce((total, text) => total + text.length, 0);
    if (chars > MAX_TEXT_CHARS) {
      truncated = true;
      break;
    }
    const rels = await pkg.readRelationships(relsPathOf(target), dirOf(target));
    const layout = await templates.layout(findRel(rels, 'slideLayouts'));
    slides.push({ number: index + 1, paragraphs, ...(await drawSlide(doc, rels, layout, templates)) });
  }
  // A template (.potx) may legitimately have no slides; show it as empty.
  const size = { width: Math.round(slideSize.cx / EMU_PER_PT * 100) / 100, height: Math.round(slideSize.cy / EMU_PER_PT * 100) / 100 };
  return { slides, truncated, size };
}
