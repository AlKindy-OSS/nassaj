import DOMPurify from 'dompurify';
import { parse, type Container, type Declaration } from 'postcss';
import valueParser from 'postcss-value-parser';

import { api } from '../../../utils/api';

import { sanitizeCssText } from './office/cssSanitizer';
import { canonicalDataUrl } from './office/dataUrl';
import { bytesToBase64 } from './office/embeddedImages';
import { DOCUMENT_PREVIEW_CSP } from './office/previewSrcdoc';
import { PreviewTooLargeError, readResponseBounded } from './office/readBounded';

// Match the static share preview's resource and output budgets. The authenticated
// editor accepts a larger HTML source than the public share renderer.
const MiB = 1024 * 1024;
const MAX_SOURCE = 4 * MiB;
const MAX_OUTPUT = 8 * MiB;
const MAX_CSS = 256 * 1024;
const byteLength = (text: string) => new TextEncoder().encode(text).length;
const directory = (path: string) => path.slice(0, path.lastIndexOf('/') + 1);
const extensions = {
  image: /\.(?:png|jpe?g|gif|webp)$/i,
  font: /\.(?:woff2?|ttf|otf)$/i,
  css: /\.css$/i,
};
type Kind = keyof typeof extensions;
type Resolve = (reference: string, kind: Kind, base: string) => Promise<string>;

function companionPath(page: string, base: string, reference: string): string | null {
  if (reference.length > 512 || /[\\:%?#\p{Cc}]/u.test(reference)) return null;
  const relative = reference.replace(/^\.\//, '');
  if (relative.split('/').some(part => !part || part.startsWith('.'))) return null;
  const path = directory(base) + relative;
  const root = page.replace(/\.(?:x?html|htm)$/i, '.assets/');
  return root !== page && path.startsWith(root) ? path : null;
}

async function readResource(projectId: string, path: string, limit: number, signal: AbortSignal) {
  let response: Response | undefined;
  try {
    response = await api.readFileBlob(projectId, path, { signal });
    if (!response.ok) {
      await response.body?.cancel();
      return null;
    }
    return await readResponseBounded(response, limit);
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof PreviewTooLargeError) {
      if (response?.body && !response.body.locked) await response.body.cancel().catch(() => undefined);
      throw error;
    }
    return null; // A missing companion does not hide the page.
  }
}

function assetResolver(projectId: string, page: string, signal: AbortSignal, sourceBytes: number): Resolve {
  const loaded = new Map<string, string>();
  let remaining = 25 * MiB - sourceBytes;
  let output = MAX_OUTPUT - sourceBytes;
  return async (reference, kind, base) => {
    signal.throwIfAborted();
    if (kind === 'image' && /^data:/i.test(reference)) return canonicalDataUrl(reference, ['image']) ?? '';
    const path = companionPath(page, base, reference);
    if (!path || !extensions[kind].test(path)) return '';
    let value = loaded.get(path);
    if (value === undefined) {
      if (loaded.size >= 64) throw new PreviewTooLargeError();
      const limit = Math.min(remaining, kind === 'css' ? MAX_CSS : Math.floor(output * 3 / 4));
      const bytes = await readResource(projectId, path, limit, signal);
      signal.throwIfAborted();
      remaining -= bytes?.length ?? 0;
      value = bytes ? resourceValue(bytes, kind) : '';
      loaded.set(path, value);
    }
    output -= kind === 'css' ? byteLength(value) : value.length;
    if (output < 0) throw new PreviewTooLargeError();
    return value;
  };
}

function resourceValue(bytes: Uint8Array, kind: Kind): string {
  if (kind === 'css') return new TextDecoder().decode(bytes);
  const url = `data:application/octet-stream;base64,${bytesToBase64(bytes)}`;
  return canonicalDataUrl(url, [kind]) ?? '';
}

function collectDeclarations(sheet: Container, declarations: Declaration[], depth = 0): boolean {
  if (depth > 32) return false;
  for (const node of sheet.nodes ?? []) {
    if (node.type === 'decl') declarations.push(node);
    if (declarations.length > 2000) return false;
    if ('nodes' in node && !collectDeclarations(node, declarations, depth + 1)) return false;
  }
  return true;
}

function collectUrls(nodes: valueParser.Node[], urls: valueParser.FunctionNode[], depth = 0): boolean {
  if (depth > 32) return false;
  for (const node of nodes) {
    if (node.type !== 'function') continue;
    if (node.value.toLowerCase() === 'url') urls.push(node);
    else if (!collectUrls(node.nodes, urls, depth + 1)) return false;
  }
  return true;
}

async function inlineDeclaration(declaration: Declaration, base: string, resolve: Resolve) {
  const parsed = valueParser(declaration.value);
  const urls: valueParser.FunctionNode[] = [];
  if (!collectUrls(parsed.nodes, urls)) {
    declaration.remove();
    return;
  }
  const kind = declaration.prop.toLowerCase() === 'src' ? 'font' : 'image';
  for (const url of urls) {
    const target = url.nodes[0];
    if (url.nodes.length !== 1 || (target.type !== 'word' && target.type !== 'string')) continue;
    const data = await resolve(target.value, kind, base);
    if (data) target.value = data;
  }
  if (urls.length) declaration.value = parsed.toString();
}

async function inlineCss(css: string, base: string, resolve: Resolve) {
  if (byteLength(css) > MAX_CSS) return '';
  let sheet;
  try {
    sheet = parse(css, { map: false });
  } catch {
    return '';
  }
  const declarations: Declaration[] = [];
  if (!collectDeclarations(sheet, declarations)) return '';
  for (const declaration of declarations) await inlineDeclaration(declaration, base, resolve);
  // Re-tokenize after substitution to catch escaped URLs, @imports and style breakouts.
  return sanitizeCssText(sheet.toString());
}

function inertPage(source: string) {
  const root = DOMPurify.sanitize(source, {
    WHOLE_DOCUMENT: true, RETURN_DOM: true, USE_PROFILES: { html: true },
    ADD_TAGS: ['link'],
    FORBID_TAGS: ['base', 'meta', 'form', 'input', 'button', 'select', 'textarea', 'video', 'audio', 'source', 'track', 'template'],
    FORBID_ATTR: ['srcset', 'action', 'formaction', 'target', 'background', 'poster', 'ping', 'cite', 'contenteditable'],
  });
  if (!root || root.localName !== 'html') throw new Error('Unable to parse project HTML');
  if (root.querySelectorAll('*').length > 10_000) throw new PreviewTooLargeError();
  for (const element of root.querySelectorAll('[src], [href]')) {
    if (element.localName !== 'img') element.removeAttribute('src');
    if (element.localName !== 'link') element.removeAttribute('href');
  }
  return root;
}

async function inlineStyles(root: Element, page: string, resolve: Resolve) {
  for (const style of root.querySelectorAll('style')) {
    style.textContent = await inlineCss(style.textContent ?? '', page, resolve);
  }
  for (const node of root.querySelectorAll('[style]')) {
    node.setAttribute('style', await inlineCss(node.getAttribute('style') ?? '', page, resolve));
  }
  for (const link of root.querySelectorAll('link')) {
    const href = link.getAttribute('href') ?? '';
    const css = link.rel.toLowerCase() === 'stylesheet' ? await resolve(href, 'css', page) : '';
    if (!css) {
      link.remove();
      continue;
    }
    const style = root.ownerDocument.createElement('style');
    style.textContent = await inlineCss(css, directory(page) + href.replace(/^\.\//, ''), resolve);
    link.replaceWith(style);
  }
}

/** Prepares a static project copy for a srcDoc iframe with an empty sandbox. */
export async function prepareProjectHtml(
  projectId: string, filePath: string, html: string, signal: AbortSignal,
): Promise<string> {
  signal.throwIfAborted();
  const size = byteLength(html);
  if (size > MAX_SOURCE) throw new PreviewTooLargeError();
  const root = inertPage(html);
  const resolve = assetResolver(projectId, filePath, signal, size);
  await inlineStyles(root, filePath, resolve);
  for (const image of root.querySelectorAll('img[src]')) {
    const url = await resolve(image.getAttribute('src') ?? '', 'image', filePath);
    if (url) image.setAttribute('src', url);
    else image.removeAttribute('src');
  }
  signal.throwIfAborted();
  const policy = root.ownerDocument.createElement('meta');
  policy.httpEquiv = 'Content-Security-Policy';
  policy.content = DOCUMENT_PREVIEW_CSP;
  const head = root.querySelector('head');
  if (!head) throw new Error('Missing project HTML head');
  head.prepend(policy);
  const srcDoc = '<!doctype html>' + root.outerHTML;
  if (byteLength(srcDoc) > MAX_OUTPUT) throw new PreviewTooLargeError();
  return srcDoc;
}
