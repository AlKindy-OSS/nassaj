import { afterEach, describe, expect, it, vi } from 'vitest';

import { prepareProjectHtml } from './prepareProjectHtml';
import { DOCUMENT_PREVIEW_CSP } from './office/previewSrcdoc';

const readFileBlob = vi.hoisted(() => vi.fn());
vi.mock('../../../utils/api', () => ({ api: { readFileBlob } }));

const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
const pngUrl = 'data:image/png;base64,iVBORw0KGgo=';
const preview = (source: string, signal = new AbortController().signal) =>
  prepareProjectHtml('project', 'docs/portal.html', source, signal);

describe('static preview of the project copy', () => {
  afterEach(() => { readFileBlob.mockReset(); });

  it('renders portal.html over 512 KiB with six local fonts, a logo and background images', async () => {
    const signal = new AbortController().signal;
    const fonts = Array.from({ length: 6 }, (_, i) =>
      `@font-face {font-family:Portal; font-weight:${i + 1}00; src:url('./portal.assets/font${i}.woff2') format('woff2')}`);
    readFileBlob.mockImplementation(async (_, path: string) =>
      new Response(path.endsWith('.woff2') ? 'wOF2' : png));
    const output = await preview(`<!doctype html><html lang="ar" dir="rtl">
      <head><style>${fonts.join('\n')} body {background-image:url(portal.assets/bg.png)}</style></head>
      <body style="background:url('portal.assets/bg.png')">
      <img src="portal.assets/logo.png" alt="الشعار"><main>${'س'.repeat(270_000)}</main></body></html>`, signal);
    const page = new DOMParser().parseFromString(output, 'text/html');
    expect(page.documentElement.dir).toBe('rtl');
    expect(page.documentElement.lang).toBe('ar');
    expect(page.head.firstElementChild?.getAttribute('content')).toBe(DOCUMENT_PREVIEW_CSP);
    expect(page.querySelector('style')?.textContent?.match(/data:font\/woff2;base64,d09GMg==/g)).toHaveLength(6);
    expect(page.querySelector('style')?.textContent).toContain(pngUrl);
    expect(page.body.getAttribute('style')).toContain(pngUrl);
    expect(page.images[0]?.getAttribute('src')).toBe(pngUrl);
    expect(page.images[0]?.alt).toBe('الشعار');
    expect(page.querySelector('main')?.textContent).toHaveLength(270_000);
    expect(readFileBlob).toHaveBeenCalledTimes(8);
    expect(readFileBlob).toHaveBeenCalledWith('project', 'docs/portal.assets/logo.png', { signal });
    expect(output).not.toMatch(/portal\.assets|\/api\/|Authorization/i);
  });

  it('keeps only companion styles and raster images, resolving CSS URLs beside the stylesheet', async () => {
    readFileBlob.mockImplementation(async (_, path: string) => new Response(
      path.endsWith('.css') ? '@import "other.css"; .photo {background:url(./a.png)}' : png,
    ));
    const page = await preview(`<link rel="stylesheet" href="portal.assets/sub/page.css">
      <link rel="preconnect" href="https://remote.invalid"><p class="photo">محتوى</p>`);
    expect(readFileBlob.mock.calls.map(([, path]) => path)).toEqual([
      'docs/portal.assets/sub/page.css', 'docs/portal.assets/sub/a.png',
    ]);
    expect(page).toContain(pngUrl);
    expect(page).not.toMatch(/@import|remote\.invalid|<link/);
  });

  it('rejects active content, navigation, remote references, traversal and unrelated paths', async () => {
    const bad = ['https://remote.invalid/a.png', '//remote.invalid/a.png', '/portal.assets/a.png',
      '../portal.assets/a.png', 'portal.assets/../a.png', 'portal.assets/%2e%2e/a.png',
      'portal.assets/a.png?token', 'portal.assets/secret.svg', 'portal.assets/.hidden/a.png',
      'portal.assets-other/a.png', 'other.assets/a.png', 'portal.assets/a\\b.png'];
    const page = await preview(`<base href="https://remote.invalid"><meta http-equiv="refresh" content="0">
      <script>alert(1)</script><form><input></form><a href="https://remote.invalid" ping="/x">رابط</a>
      <iframe srcdoc="x"></iframe><svg></svg><style>a{background:url(https://remote.invalid/a.png)}</style>
      ${bad.map(src => `<img src="${src}" srcset="bad" onload="alert(1)">`).join('')}`);
    expect(readFileBlob).not.toHaveBeenCalled();
    expect(page).not.toMatch(/<script|<base|<form|<input|<iframe|<svg|refresh|remote\.invalid|href=|src=|onload=|srcset=|ping=/i);
    expect(page).toContain('رابط');
  });

  it('never confirms a secret and rejects a disguised image without losing text', async () => {
    readFileBlob.mockResolvedValueOnce(new Response('secret', { status: 428 }))
      .mockResolvedValueOnce(new Response('<svg></svg>'));
    const signal = new AbortController().signal;
    const page = await preview('<p>Hello</p><img src="portal.assets/a.png"><img src="portal.assets/b.png">', signal);
    expect(page).toContain('Hello');
    expect(page).not.toMatch(/secret|src=/);
    expect(readFileBlob.mock.calls.map(([, , options]) => options)).toEqual([{ signal }, { signal }]);
  });

  it('stops at the project resource limit and honours cancellation', async () => {
    readFileBlob.mockImplementation(async () => new Response(png));
    const images = Array.from({ length: 65 }, (_, i) => `<img src="portal.assets/${i}.png">`).join('');
    await expect(preview(images)).rejects.toMatchObject({ name: 'PreviewTooLargeError' });
    expect(readFileBlob).toHaveBeenCalledTimes(64);
    const controller = new AbortController();
    controller.abort();
    await expect(preview(images, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(readFileBlob).toHaveBeenCalledTimes(64);
  });

  it('bounds repeated resources before assembling the output', async () => {
    const large = new Uint8Array(1024 * 1024);
    large.set(png);
    readFileBlob.mockImplementation(async () => new Response(large));
    await expect(preview('<img src="portal.assets/a.png">'.repeat(7))).rejects.toMatchObject({ name: 'PreviewTooLargeError' });
    expect(readFileBlob).toHaveBeenCalledOnce();
  });

  it('stops oversized downloads and refuses pages beyond the editor limit', async () => {
    const cancel = vi.fn();
    const body = new ReadableStream({ cancel });
    readFileBlob.mockResolvedValueOnce(new Response(body, { headers: { 'content-length': '9000000' } }));
    await expect(preview('<img src="portal.assets/huge.png">')).rejects.toMatchObject({ name: 'PreviewTooLargeError' });
    expect(cancel).toHaveBeenCalledOnce();
    await expect(preview('a'.repeat(4 * 1024 * 1024 + 1))).rejects.toMatchObject({ name: 'PreviewTooLargeError' });
  });

  it('skips oversized or deeply nested CSS before reading any of its assets', async () => {
    const rule = 'body{background:url(portal.assets/a.png)}';
    const source = `<style>${' '.repeat(256 * 1024)}${rule}</style>
      <style>${'@media print{'.repeat(33)}${rule}${'}'.repeat(33)}</style>
      <style>p{${'color:red;'.repeat(2001)}}${rule}</style><p>محتوى</p>`;
    expect(await preview(source)).toContain('محتوى');
    expect(readFileBlob).not.toHaveBeenCalled();
  });
});
