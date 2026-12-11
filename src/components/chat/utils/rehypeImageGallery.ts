/**
 * T-2170 — groups consecutive ```` ```image ```` fences into one gallery.
 *
 * Two or more image fences separated only by whitespace become children of a
 * `nassaj-image-gallery` element (rendered by AssistantImageGallery), each
 * `<pre>` tagged with its position (`data-gallery-index`). A lone fence, or
 * fences split by any prose, is left as is. Run only after streaming ends: the
 * fences render as images only then, so grouping earlier would grid code boxes.
 */

interface HastNode {
  type: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
}

/** Element name the Markdown renderer maps to AssistantImageGallery. */
export const GALLERY_TAG = 'nassaj-image-gallery';

/** Position stamped on a gallery's `<pre>`, or null for a fence outside a gallery. */
export function galleryIndexOf(node: unknown): number | null {
  const value = (node as HastNode | undefined)?.properties?.dataGalleryIndex;
  return typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : null;
}

/** True for `<pre><code class="language-image">`: the hast shape of an image fence. */
export function isImageFencePre(node: unknown): boolean {
  const pre = node as HastNode | undefined;
  if (pre?.type !== 'element' || pre.tagName !== 'pre') return false;
  const code = pre.children?.find((child) => child.type === 'element');
  const classes = code?.tagName === 'code' ? code.properties?.className : undefined;
  return Array.isArray(classes) && classes.includes('language-image');
}

const isBlankText = (node: HastNode) => node.type === 'text' && !node.value?.trim();

/** Replaces each run of 2+ image fences in `children` with one gallery element. */
function groupChildren(children: HastNode[]): HastNode[] {
  const out: HastNode[] = [];
  let run: HastNode[] = [];
  let gap: HastNode[] = [];
  const flush = () => {
    if (run.length > 1) {
      run.forEach((pre, index) => {
        pre.properties = { ...pre.properties, dataGalleryIndex: String(index) };
      });
      out.push({ type: 'element', tagName: GALLERY_TAG, properties: {}, children: run });
    } else {
      out.push(...run);
    }
    out.push(...gap);
    run = [];
    gap = [];
  };
  for (const child of children) {
    if (isImageFencePre(child)) {
      run.push(child);
      gap = [];
    } else if (run.length > 0 && isBlankText(child)) {
      gap.push(child);
    } else {
      flush();
      out.push(child);
    }
  }
  flush();
  return out;
}

function visit(node: HastNode): void {
  if (!node.children) return;
  node.children.forEach(visit);
  node.children = groupChildren(node.children);
}

/** rehype plugin: see the file header. */
export function rehypeImageGallery() {
  return (tree: HastNode) => visit(tree);
}
