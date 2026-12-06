// OpenDocument styles (styles.xml + content.xml automatic styles) resolved
// through their parent chains into validated preview values.

import type { RunStyle } from './drawingml';
import type { TextAlign } from './previewModel';
import { clampNumber, safeColor, safeFontSize } from './styleValues';
import { attrByName, childrenByName } from './zipXml';

const MAX_CHAIN = 16;
const STYLE_CONTAINERS = new Set(['styles', 'automatic-styles', 'master-styles']);
const POINTS_PER_UNIT: Record<string, number> = { pt: 1, pc: 12, in: 72, cm: 72 / 2.54, mm: 72 / 25.4, px: 0.75 };
const LENGTH = /^(-?\d+(?:\.\d+)?)(pt|pc|in|cm|mm|px)$/;

/** An ODF length ("2.5cm", "12pt", …) in points, clamped to ±10000pt; undefined when malformed. */
export function odfLengthPt(value: string | null | undefined): number | undefined {
  const match = LENGTH.exec(value?.trim() ?? '');
  return match ? clampNumber(Number(match[1]) * POINTS_PER_UNIT[match[2]], -10_000, 10_000) : undefined;
}

export type ParagraphStyle = { align?: TextAlign; rtl?: boolean };
export type GraphicStyle = { fill?: string; line?: string; anchor?: 'top' | 'middle' | 'bottom' };

const ALIGNS: Record<string, TextAlign> = { start: 'start', end: 'end', left: 'left', right: 'right', center: 'center', justify: 'justify' };
const GRAPHIC_KEYS = ['fill', 'fill-color', 'stroke', 'stroke-color', 'textarea-vertical-align'];
const ANCHORS: Record<string, GraphicStyle['anchor']> = { top: 'top', middle: 'middle', bottom: 'bottom' };

const fontWeight = (value: string | null): boolean | undefined =>
  (value === null ? undefined : value === 'bold' || Number(value) >= 600);
const fontStyle = (value: string | null): boolean | undefined =>
  (value === null ? undefined : value === 'italic' || value === 'oblique');
const lineStyle = (value: string | null): boolean | undefined => (value === null ? undefined : value !== 'none');

/** Character formatting from one style:text-properties element; `size` resolves percentages. */
function textPropsOf(props: Element, inheritedSize: number | undefined): RunStyle {
  const style: RunStyle = {};
  const set = <K extends keyof RunStyle>(key: K, value: RunStyle[K] | undefined) => { if (value !== undefined) style[key] = value; };
  set('bold', fontWeight(attrByName(props, 'font-weight') ?? attrByName(props, 'font-weight-complex')));
  set('italic', fontStyle(attrByName(props, 'font-style') ?? attrByName(props, 'font-style-complex')));
  set('underline', lineStyle(attrByName(props, 'text-underline-style')));
  set('strike', lineStyle(attrByName(props, 'text-line-through-style')));
  set('color', safeColor(attrByName(props, 'color')));
  set('highlight', safeColor(attrByName(props, 'background-color')));
  const size = (attrByName(props, 'font-size') ?? attrByName(props, 'font-size-complex'))?.trim();
  if (size?.endsWith('%')) set('sizePt', inheritedSize === undefined ? undefined : safeFontSize(inheritedSize * Number(size.slice(0, -1)) / 100));
  else set('sizePt', safeFontSize(odfLengthPt(size)));
  return style;
}

/** All named styles of the given documents (later documents win), with family defaults. */
export class OdfStyles {
  private readonly named = new Map<string, Element>();
  private readonly defaults = new Map<string, Element>();
  private readonly lists = new Map<string, Element>();
  private readonly layouts = new Map<string, Element>();
  private readonly masters = new Map<string, Element>();

  constructor(documents: (Document | null)[]) {
    for (const doc of documents) if (doc) this.index(doc);
  }

  private index(doc: Document): void {
    for (const container of Array.from(doc.documentElement?.children ?? [])) {
      if (!STYLE_CONTAINERS.has(container.localName)) continue;
      for (const element of Array.from(container.children)) this.indexStyle(element);
    }
  }

  private indexStyle(element: Element): void {
    const name = attrByName(element, 'name');
    const family = attrByName(element, 'family');
    if (element.localName === 'default-style' && family) this.defaults.set(family, element);
    if (!name) return;
    if (element.localName === 'style' && family) this.named.set(`${family}|${name}`, element);
    else if (element.localName === 'list-style') this.lists.set(name, element);
    else if (element.localName === 'page-layout') this.layouts.set(name, element);
    else if (element.localName === 'master-page') this.masters.set(name, element);
  }

  /** The style chain of `family|name`, base first, optionally preceded by the family default. */
  private chain(family: string, name: string | null, withDefault: boolean): Element[] {
    const chain: Element[] = [];
    let current = name ? this.named.get(`${family}|${name}`) : undefined;
    while (current && chain.length < MAX_CHAIN && !chain.includes(current)) {
      chain.unshift(current);
      const parent = attrByName(current, 'parent-style-name');
      current = parent ? this.named.get(`${family}|${parent}`) : undefined;
    }
    const fallback = this.defaults.get(family);
    return withDefault && fallback ? [fallback, ...chain] : chain;
  }

  /** Character formatting of a style chain applied over `base`. */
  textStyle(family: string, name: string | null, base: RunStyle = {}, withDefault = false): RunStyle {
    let style = { ...base };
    for (const element of this.chain(family, name, withDefault)) {
      const props = childrenByName(element, 'text-properties')[0];
      if (props) style = { ...style, ...textPropsOf(props, style.sizePt) };
    }
    return style;
  }

  /** Alignment and direction of a paragraph (or presentation/graphic) style chain. */
  paragraphStyle(family: string, name: string | null, base: ParagraphStyle = {}): ParagraphStyle {
    const style = { ...base };
    const fallback = this.defaults.get(family);
    for (const element of this.chain(family, name, true)) {
      const props = childrenByName(element, 'paragraph-properties')[0];
      if (!props) continue;
      const align = ALIGNS[attrByName(props, 'text-align') ?? ''];
      const mode = attrByName(props, 'writing-mode');
      if (align) style.align = align;
      if (mode?.startsWith('rl')) style.rtl = true;
      // A left-to-right family default is boilerplate, not a statement about
      // this paragraph, so it leaves the direction to be inferred.
      else if (mode?.startsWith('lr') && element !== fallback) style.rtl = false;
    }
    return style;
  }

  /** Fill, stroke and text anchor of a graphic/presentation/drawing-page style chain. */
  graphicStyle(family: string, name: string | null): GraphicStyle {
    const found: Record<string, string> = {};
    const propsName = family === 'drawing-page' ? 'drawing-page-properties' : 'graphic-properties';
    for (const element of this.chain(family, name, true)) {
      const props = childrenByName(element, propsName)[0];
      for (const key of GRAPHIC_KEYS) {
        const value = props ? attrByName(props, key) : null;
        if (value !== null) found[key] = value;
      }
    }
    const style: GraphicStyle = {};
    const fill = safeColor(found['fill-color']);
    if (found.fill === 'solid' && fill) style.fill = fill;
    if (found.stroke && found.stroke !== 'none') style.line = safeColor(found['stroke-color']) ?? '#000000';
    const anchor = ANCHORS[found['textarea-vertical-align'] ?? ''];
    if (anchor) style.anchor = anchor;
    return style;
  }

  /** Background colour of a table cell style. */
  cellFill(name: string | null): string | undefined {
    const element = name ? this.named.get(`table-cell|${name}`) : undefined;
    const props = element ? childrenByName(element, 'table-cell-properties')[0] : undefined;
    return props ? safeColor(attrByName(props, 'background-color')) : undefined;
  }

  /** True when a table style is right-to-left. */
  tableRtl(name: string | null): boolean {
    const element = name ? this.named.get(`table|${name}`) : undefined;
    const props = element ? childrenByName(element, 'table-properties')[0] : undefined;
    return (props ? attrByName(props, 'writing-mode') : null)?.startsWith('rl') ?? false;
  }

  /** The list-level style element for `level` (1-based) of a list style. */
  listLevel(listStyle: string | null, level: number): Element | undefined {
    const list = listStyle ? this.lists.get(listStyle) : undefined;
    return list ? Array.from(list.children).find((child) => attrByName(child, 'level') === String(level)) : undefined;
  }

  /** The list style a paragraph style attaches to its paragraphs, if any. */
  paragraphListStyle(name: string | null): string | null {
    for (const element of this.chain('paragraph', name, false).reverse()) {
      const list = attrByName(element, 'list-style-name');
      if (list) return list;
    }
    return null;
  }

  /** Page size in points of a master page (or the first one), when declared. */
  pageSize(masterName: string | null): { width: number; height: number } | undefined {
    const master = (masterName ? this.masters.get(masterName) : undefined) ?? this.masters.values().next().value;
    const layout = master ? this.layouts.get(attrByName(master, 'page-layout-name') ?? '') : undefined;
    const props = layout ? childrenByName(layout, 'page-layout-properties')[0] : undefined;
    const width = odfLengthPt(props ? attrByName(props, 'page-width') : null);
    const height = odfLengthPt(props ? attrByName(props, 'page-height') : null);
    return width && height && width > 0 && height > 0 ? { width, height } : undefined;
  }

  /** The drawing-page style name of a master page. */
  masterPageStyle(masterName: string | null): string | null {
    const master = masterName ? this.masters.get(masterName) : undefined;
    return master ? attrByName(master, 'style-name') : null;
  }
}
