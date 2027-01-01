import { FRAME_NAVIGATION_SCRIPT } from './htmlPreviewFrame';
import { AssetReader, resolveReference, toDataUrl, type HtmlPreviewPage } from './htmlPreviewAssets';
import { PreviewTooLargeError } from './office/readBounded';

// The page is kept as written, scripts, forms and SVG included. Isolation comes
// from the frame's sandbox (htmlPreviewFrame.ts), not from here.

const MAX_IMPORT_DEPTH = 8;

// Comments and plain strings are matched only to be skipped. Groups: 1 @import,
// 2-4 url("…"), url('…'), url(…), 5-6 the "…" and '…' of a bare @import. A string
// body is unrolled and its end quote optional, so an unclosed one is passed once.
const CSS_REFERENCE = /\/\*[\s\S]*?(?:\*\/|$)|(@import\s+)?(?:url\(\s*(?:"([^"\\\n]*(?:\\[\s\S][^"\\\n]*)*)"|'([^'\\\n]*(?:\\[\s\S][^'\\\n]*)*)'|([^\s"'()\\]+))\s*\)|"([^"\\\n]*(?:\\[\s\S][^"\\\n]*)*)"?|'([^'\\\n]*(?:\\[\s\S][^'\\\n]*)*)'?)/gi;

async function replaceAsync(text: string, pattern: RegExp, replace: (match: RegExpMatchArray) => Promise<string>) {
  const matches = [...text.matchAll(pattern)];
  const replacements = await Promise.all(matches.map(replace));
  let end = 0;
  const parts = matches.map((match, index) => {
    const before = text.slice(end, match.index);
    end = (match.index ?? 0) + match[0].length;
    return before + replacements[index];
  });
  return parts.join('') + text.slice(end);
}

/** Embeds the files a stylesheet names, each resolved from the stylesheet's own folder. */
function inlineCss(css: string, from: string, assets: AssetReader, imported: string[] = []): Promise<string> {
  return replaceAsync(css, CSS_REFERENCE, async (match) => {
    const [whole, atImport, ...urls] = match;
    const url = urls.slice(0, 3).find(Boolean);
    if (atImport) {
      const nested = await readStylesheet(from, url ?? urls.slice(3).find(Boolean) ?? '', assets, imported);
      if (nested === null) return whole;
      // As a data: URL it keeps the media, supports() and layer that follow it.
      const data = toDataUrl('text/css', new TextEncoder().encode(nested));
      return assets.reserve(data.length) ? `${atImport}url("${data}")` : whole;
    }
    const data = url ? await assets.dataUrl(from, url, 'media') : null;
    return data ? `url("${data}")` : whole;
  });
}

async function readStylesheet(from: string, reference: string, assets: AssetReader, imported: string[] = []) {
  const path = resolveReference(from, reference);
  if (!path || imported.includes(path) || imported.length >= MAX_IMPORT_DEPTH) return null;
  const bytes = await assets.read(path, 'css');
  if (!bytes || !assets.reserve(bytes.length)) return null;
  return inlineCss(new TextDecoder().decode(bytes), path, assets, [...imported, path]);
}

/** Text of a <style> element is written raw, so it must not contain its end tag. */
const styleText = (css: string) => css.replace(/<\/(?=style)/gi, '<\\/');

async function inlineStylesheetLink(link: Element, base: string, assets: AssetReader) {
  const rel = (link.getAttribute('rel') ?? '').toLowerCase().split(/\s+/);
  if (!rel.includes('stylesheet') || rel.includes('alternate') || link.hasAttribute('disabled')) return;
  const css = await readStylesheet(base, link.getAttribute('href') ?? '', assets);
  if (css === null) return;
  const style = link.ownerDocument.createElement('style');
  for (const { name, value } of link.attributes) {
    if (!['rel', 'href', 'type', 'integrity', 'crossorigin'].includes(name)) style.setAttribute(name, value);
  }
  style.textContent = styleText(css);
  link.replaceWith(style);
}

async function inlineAttribute(element: Element, name: string, kind: 'script' | 'media', base: string, assets: AssetReader) {
  const data = await assets.dataUrl(base, element.getAttribute(name) ?? '', kind);
  if (data) element.setAttribute(name, data);
}

async function inlineSrcset(element: Element, base: string, assets: AssetReader) {
  const candidates = [...(element.getAttribute('srcset') ?? '').matchAll(/([^\s,]\S*[^\s,]|[^\s,])(\s+[^\s,][^,]*)?/g)];
  const inlined = await Promise.all(candidates.map(async ([, url, descriptor = '']) =>
    (await assets.dataUrl(base, url, 'media') ?? url) + descriptor.trimEnd()));
  element.setAttribute('srcset', inlined.join(', '));
}

function inlineElements(root: Element, base: string, assets: AssetReader): Promise<unknown> {
  const each = (selector: string, inline: (element: Element) => Promise<void>) =>
    [...root.querySelectorAll(selector)].map(inline);
  const attribute = (selector: string, name: string, kind: 'script' | 'media' = 'media') =>
    each(selector, element => inlineAttribute(element, name, kind, base, assets));
  return Promise.all([
    ...each('link[href]', link => inlineStylesheetLink(link, base, assets)),
    ...each('style', async (style) => {
      style.textContent = styleText(await inlineCss(style.textContent ?? '', base, assets));
    }),
    ...each('[style]', async (element) => {
      element.setAttribute('style', await inlineCss(element.getAttribute('style') ?? '', base, assets));
    }),
    ...each('img[srcset], source[srcset]', element => inlineSrcset(element, base, assets)),
    ...attribute('img[src], input[src]', 'src'),
    ...attribute('video[poster]', 'poster'),
    ...attribute('image[href]', 'href'),
    // A data: URL keeps async, defer and order, and needs no </script> escaping.
    ...attribute('script[src]', 'src', 'script'),
  ]);
}

/**
 * Replaces the page's <base> with one that keeps "#anchor" links in the frame
 * (by default they resolve against Nassaj's own URL). Returns the path its
 * relative references start from, or null when the page points them at a website.
 */
function replaceBase(document: Document, filePath: string): string | null {
  const href = document.querySelector('base[href]')?.getAttribute('href') ?? '';
  document.querySelectorAll('base').forEach(element => element.remove());
  const isWebsite = /^\s*(?:https?:)?\/\//i.test(href);
  const base = document.createElement('base');
  base.setAttribute('href', isWebsite ? href : 'about:srcdoc');
  document.head.prepend(base);
  // The added letter makes "assets/" name a file in that folder.
  return isWebsite ? null : resolveReference(filePath, `${href}_`) ?? filePath;
}

/** A page's own CSP would refuse the embedded files; a refresh would leave the preview. */
function removeBlockingMeta(document: Document) {
  for (const meta of document.querySelectorAll('meta[http-equiv]')) {
    const name = meta.getAttribute('http-equiv')?.trim().toLowerCase();
    if (name === 'refresh' || name === 'content-security-policy') meta.remove();
  }
}

/** `incomplete` tells that some files were left out because of the budgets. */
export type PreparedPage = { srcDoc: string; incomplete: boolean };

/**
 * Builds a self-contained copy of a project page for a sandboxed srcdoc frame,
 * with its relative styles, images, fonts and scripts embedded. Web resources
 * stay as they are, and a file that is missing or past the budgets never hides the page.
 * @throws {PreviewTooLargeError} when the page's own source is too large to render.
 */
export async function prepareHtmlPreview(source: string, page: HtmlPreviewPage, signal: AbortSignal): Promise<PreparedPage> {
  // Stops the reads still in flight when one of them ends the preparation.
  const reads = new AbortController();
  const assets = new AssetReader(page, reads.signal);
  if (!assets.reserve(source.length)) throw new PreviewTooLargeError();
  const document = new DOMParser().parseFromString(source, 'text/html');
  removeBlockingMeta(document);
  const base = replaceBase(document, page.filePath);
  const stopReads = () => reads.abort();
  signal.addEventListener('abort', stopReads, { once: true });
  try {
    signal.throwIfAborted();
    if (base) await inlineElements(document.documentElement, base, assets);
  } finally {
    signal.removeEventListener('abort', stopReads);
    stopReads();
  }
  const navigation = document.createElement('script');
  navigation.textContent = FRAME_NAVIGATION_SCRIPT;
  document.head.prepend(navigation);
  const doctype = document.doctype ? new XMLSerializer().serializeToString(document.doctype) : '';
  return { srcDoc: doctype + document.documentElement.outerHTML, incomplete: assets.incomplete };
}
