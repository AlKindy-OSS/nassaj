import { beforeEach, describe, expect, it, vi } from 'vitest';

import { HTML_PREVIEW_SANDBOX, watchFrameLinks } from './htmlPreviewFrame';
import { resolveReference } from './htmlPreviewAssets';
import { PreviewTooLargeError } from './office/readBounded';
import { prepareHtmlPreview } from './prepareHtmlPreview';

const { readFileBlob } = vi.hoisted(() => ({ readFileBlob: vi.fn() }));
vi.mock('../../../utils/api', () => ({ api: { readFileBlob } }));

const files: Record<string, string | Uint8Array> = {};
const base64 = (text: string) => btoa(text);
const page = { projectId: 'p1', filePath: 'docs/ux/index.html', sessionId: 's1' };
const signal = () => new AbortController().signal;
const prepare = async (source: string, target = page) =>
  new DOMParser().parseFromString((await prepareHtmlPreview(source, target, signal())).srcDoc, 'text/html');
const requested = () => readFileBlob.mock.calls.map(([, path]) => path);

beforeEach(() => {
  Object.keys(files).forEach(key => delete files[key]);
  readFileBlob.mockReset().mockImplementation(async (_project: string, path: string) =>
    (path in files ? new Response(files[path] as BodyInit) : new Response(null, { status: 404 })));
});

describe('resolveReference', () => {
  it.each([
    ['index.assets/a.css', 'docs/ux/index.assets/a.css'],
    ['./a.png?v=2#x', 'docs/ux/a.png'],
    ['../fonts/x.woff2', 'docs/fonts/x.woff2'],
    ['../../root.png', 'root.png'],
    ['%D8%B5%D9%88%D8%B1%D8%A9%201.png', 'docs/ux/صورة 1.png'],
  ])('resolves %s', (reference, expected) => {
    expect(resolveReference(page.filePath, reference)).toBe(expected);
  });

  it.each([
    '../../../etc/passwd.png', '.env.css', '.git/a.png', '%2e%2e/%2e%2e/%2e%2e/a.png', 'a/../.hidden/b.png',
    'a\\b.png', '%zz.png', '/api/x.png', '//cdn.test/x.png', 'https://cdn.test/x.png', 'data:image/png;base64,AA', '#x', '',
  ])('refuses %s', (reference) => {
    expect(resolveReference(page.filePath, reference)).toBeNull();
  });

  it('stops at the top of an absolute path', () => {
    expect(resolveReference('/a/index.html', '../b.png')).toBe('/b.png');
    expect(resolveReference('/a/index.html', '../../b.png')).toBeNull();
  });
});

describe('prepareHtmlPreview', () => {
  it('embeds stylesheets with fonts and images resolved from the stylesheet folder', async () => {
    files['docs/ux/index.assets/css/page.css'] = '@font-face{src:url(../fonts/x.woff2)}.i{background:url("../icons/x.png")}';
    files['docs/ux/index.assets/fonts/x.woff2'] = 'FONT';
    files['docs/ux/index.assets/icons/x.png'] = 'ICON';
    const doc = await prepare('<link rel="stylesheet" media="screen" href="index.assets/css/page.css">');
    const style = doc.querySelector('style');
    expect(style?.media).toBe('screen');
    expect(style?.textContent).toContain(`url("data:font/woff2;base64,${base64('FONT')}")`);
    expect(style?.textContent).toContain(`url("data:image/png;base64,${base64('ICON')}")`);
    expect(readFileBlob).toHaveBeenCalledWith('p1', 'docs/ux/index.assets/css/page.css', expect.objectContaining({ sessionId: 's1' }));
    expect(readFileBlob.mock.calls.every(([, , options]) => !('confirmSecret' in options))).toBe(true);
  });

  it('follows relative @import with its conditions and survives an import cycle', async () => {
    files['docs/ux/a.css'] = '@import "css/b.css" print;';
    files['docs/ux/css/b.css'] = '@import url(../a.css); b{color:red}';
    const doc = await prepare('<link rel="stylesheet" href="a.css">');
    const css = doc.querySelector('style')?.textContent ?? '';
    const nested = /^@import url\("data:text\/css;base64,([^"]+)"\) print;$/.exec(css);
    expect(atob(nested?.[1] ?? '')).toBe('@import url(../a.css); b{color:red}');
  });

  it('leaves CSS comments and strings alone', async () => {
    const css = '/* url(a.png) it\'s */ i{content:"url(b.png)"}';
    expect((await prepare(`<style>${css}</style>`)).querySelector('style')?.textContent).toBe(css);
    expect(readFileBlob).not.toHaveBeenCalled();
  });

  it('embeds images, srcset, inline styles, posters and SVG images, reading each file once', async () => {
    files['docs/ux/a.png'] = 'A';
    const data = `data:image/png;base64,${base64('A')}`;
    const doc = await prepare('<img src="a.png" srcset="a.png 1x, https://cdn.test/b.png 2x"><i style="background:url(a.png)"></i><video poster="a.png"></video><svg><image href="a.png"/></svg>');
    expect(doc.querySelector('img')?.getAttribute('src')).toBe(data);
    expect(doc.querySelector('img')?.getAttribute('srcset')).toBe(`${data} 1x, https://cdn.test/b.png 2x`);
    expect(doc.querySelector('i')?.getAttribute('style')).toBe(`background:url("${data}")`);
    expect(doc.querySelector('video')?.getAttribute('poster')).toBe(data);
    expect(doc.querySelector('image')?.getAttribute('href')).toBe(data);
    expect(requested()).toEqual(['docs/ux/a.png']);
  });

  it('embeds scripts safely and keeps inline scripts, buttons and SVG', async () => {
    files['docs/ux/app.js'] = 'x="</script><b>"';
    const doc = await prepare('<script defer src="app.js"></script><button onclick="go()">Go</button><svg><path d="M0 0"/></svg><script>inline()</script>');
    const script = doc.querySelector('script[src]');
    expect(script?.getAttribute('src')).toBe(`data:text/javascript;base64,${base64('x="</script><b>"')}`);
    expect(script?.hasAttribute('defer')).toBe(true);
    expect(doc.querySelector('button')?.getAttribute('onclick')).toBe('go()');
    expect(doc.querySelector('path')).not.toBeNull();
    expect(doc.querySelector('b')).toBeNull();
    expect(doc.documentElement.outerHTML).toContain('inline()');
  });

  it('cannot be broken out of by a stylesheet holding its own end tag', async () => {
    files['docs/ux/a.css'] = 'i{content:"</style><script>evil()</script>"}';
    const doc = await prepare('<link rel="stylesheet" href="a.css">');
    expect(doc.querySelectorAll('script')).toHaveLength(1);
    expect(doc.querySelector('style')?.textContent).toContain('<\\/style>');
  });

  it('keeps the page visible when files are missing, refused or not allowed', async () => {
    const doc = await prepare('<link rel="stylesheet" href="gone.css"><img src="gone.png"><script src="data.json"></script><p>Text</p>');
    expect(doc.querySelector('p')?.textContent).toBe('Text');
    expect(requested()).toEqual(['docs/ux/gone.css', 'docs/ux/gone.png']);
  });

  it('keeps web resources, the doctype, the language and the direction', async () => {
    const { srcDoc: html } = await prepareHtmlPreview('<!DOCTYPE html><html lang="ar" dir="rtl"><head><link rel="stylesheet" href="https://fonts.test/x.css"></head></html>', page, signal());
    expect(html).toMatch(/^<!DOCTYPE html><html lang="ar" dir="rtl">/i);
    expect(html).toContain('href="https://fonts.test/x.css"');
  });

  it('keeps anchors in the frame, and honours a relative or a website base', async () => {
    files['docs/ux/sub/a.png'] = 'A';
    const relative = await prepare('<base href="sub/"><img src="a.png">');
    expect(relative.querySelector('base')?.getAttribute('href')).toBe('about:srcdoc');
    expect(relative.querySelector('img')?.getAttribute('src')).toMatch(/^data:/);
    const website = await prepare('<base href="https://site.test/"><img src="a.png">');
    expect(website.querySelector('base')?.getAttribute('href')).toBe('https://site.test/');
    expect(website.querySelector('img')?.getAttribute('src')).toBe('a.png');
  });

  it('drops a page policy or refresh that would blank the preview', async () => {
    const doc = await prepare('<meta http-equiv="Refresh" content="0;url=https://x.test"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'"><meta name="viewport" content="width=device-width">');
    expect(doc.querySelector('meta[http-equiv]')).toBeNull();
    expect(doc.querySelector('meta[name="viewport"]')).not.toBeNull();
  });

  it('never confirms a secret file, and takes the type from the allowed extension only', async () => {
    readFileBlob.mockResolvedValueOnce(new Response('secret', { status: 428 }))
      .mockResolvedValueOnce(new Response('<script>evil()</script>', { headers: { 'content-type': 'text/html' } }));
    const doc = await prepare('<p>Hello</p><img src="a.png"><img src="b.png">');
    expect(doc.querySelector('p')?.textContent).toBe('Hello');
    expect(doc.images[0].getAttribute('src')).toBe('a.png');
    expect(doc.images[1].getAttribute('src')).toMatch(/^data:image\/png;base64,/);
    expect(readFileBlob).toHaveBeenCalledTimes(2);
    expect(readFileBlob.mock.calls.every(([, , options]) => !('confirmSecret' in options))).toBe(true);
  });

  it('cancels an oversized download and shows the page without it', async () => {
    const cancel = vi.fn();
    readFileBlob.mockResolvedValueOnce(new Response(new ReadableStream({ cancel }), { headers: { 'content-length': '11000000' } }));
    expect((await prepare('<img src="huge.png"><p>Text</p>')).querySelector('p')?.textContent).toBe('Text');
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('gets through broken CSS in linear time', async () => {
    const css = `i{background:url(${' '.repeat(200_000)}`;
    expect((await prepare(`<style>${css}</style>`)).querySelector('style')?.textContent).toBe(css);
  });

  it.each([
    ['escaped quotes without an end', `i{content:"${'\\"'.repeat(50_000)}`],
    ['escaped line ends without an end', `i{content:"${'\\"\\\n'.repeat(30_000)}`],
    ['unclosed quoted urls', 'url("x '.repeat(20_000)],
  ])('stays fast on %s', async (_name, css) => {
    const started = performance.now();
    expect((await prepare(`<style>${css}</style>`)).querySelector('style')?.textContent).toBe(css);
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it('keeps a very large quoted data URL', async () => {
    const css = `i{background:url("data:image/png;base64,${'A'.repeat(9 * 1024 * 1024)}")}`;
    expect((await prepare(`<style>${css}</style>`)).querySelector('style')?.textContent).toHaveLength(css.length);
  });

  it('does not start reading once it is already aborted', async () => {
    await expect(prepareHtmlPreview('<img src="a.png">', page, AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' });
    expect(readFileBlob).not.toHaveBeenCalled();
  });

  describe('leaves out the files past a budget, and says so', () => {
    const run = async (source: string) => {
      const { srcDoc, incomplete } = await prepareHtmlPreview(`<p>Text</p>${source}`, page, signal());
      expect(srcDoc).toContain('<p>Text</p>');
      return { embedded: srcDoc.split('src="data:').length - 1, incomplete };
    };
    beforeEach(() => {
      const big = new Uint8Array(9 * 1024 * 1024);
      for (const name of ['a', 'b', 'c']) files[`docs/ux/${name}.png`] = big;
    });

    it('for the total size read', async () => {
      expect(await run('<img src="a.png"><img src="b.png"><img src="c.png">')).toEqual({ embedded: 2, incomplete: true });
    });

    it('for the size of the page produced', async () => {
      // 9 MiB becomes 12 MiB of base64, so the fourth copy no longer fits in 48 MiB.
      expect(await run('<img src="a.png">'.repeat(5))).toEqual({ embedded: 3, incomplete: true });
    });

    it('but not for a missing file', async () => {
      expect(await run('<img src="a.png"><img src="gone.png">')).toEqual({ embedded: 1, incomplete: false });
    });

    it('for the number of files', async () => {
      const images = Array.from({ length: 201 }, (_, index) => `<img src="${index}.png">`).join('');
      expect((await run(images)).incomplete).toBe(true);
      expect(readFileBlob).toHaveBeenCalledTimes(200);
    });
  });

  it('refuses only a page whose own source is too large', async () => {
    await expect(prepare('a'.repeat(48 * 1024 * 1024 + 1))).rejects.toBeInstanceOf(PreviewTooLargeError);
  });

  it('stops reading when it is aborted', async () => {
    const controller = new AbortController();
    readFileBlob.mockImplementation((_project: string, _path: string, options: { signal: AbortSignal }) =>
      new Promise((_resolve, reject) => { options.signal.addEventListener('abort', () => reject(new Error('aborted'))); }));
    const result = prepareHtmlPreview('<img src="a.png">', page, controller.signal);
    await vi.waitFor(() => expect(readFileBlob).toHaveBeenCalled());
    controller.abort();
    await expect(result).rejects.toMatchObject({ name: 'AbortError' });
  });
});

describe('the preview frame', () => {
  it('never shares the Nassaj origin and cannot navigate or open windows itself', () => {
    expect(HTML_PREVIEW_SANDBOX.split(' ')).toEqual(['allow-scripts', 'allow-forms']);
  });

  it('offers web and mail links of its own frame, one at a time, and opens nothing', () => {
    vi.useFakeTimers();
    const frame = document.body.appendChild(document.createElement('iframe'));
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    const show = vi.fn();
    const links = watchFrameLinks(window, frame, show);
    const send = (url: unknown, source = frame.contentWindow) => window.dispatchEvent(
      new MessageEvent('message', { data: { type: 'nassaj-html-preview-link', url }, source }));
    const next = () => { links.close(); vi.advanceTimersByTime(1000); show.mockClear(); };

    send('https://site.test/', window);
    expect(show).not.toHaveBeenCalled();
    send('https://site.test/');
    send('https://other.test/');
    expect(show.mock.calls).toEqual([[{ href: 'https://site.test/' }]]);
    next();
    send('mailto:a@site.test');
    expect(show).toHaveBeenLastCalledWith({ href: 'mailto:a@site.test' });
    for (const url of ['javascript:alert(1)', 'data:text/html,x', 'blob:https://x.test/1', 'other.html', '/settings', '//x.test', 7]) {
      next();
      send(url);
      expect(show.mock.calls).toEqual([[{ href: null }]]);
    }
    links.stop();
    next();
    send('https://site.test/');
    expect(show).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
    vi.useRealTimers();
    open.mockRestore();
    frame.remove();
  });

  it('refuses a click that lands just as the address appears, and a new address just after one closes', () => {
    vi.useFakeTimers();
    const frame = document.body.appendChild(document.createElement('iframe'));
    const show = vi.fn();
    const links = watchFrameLinks(window, frame, show);
    const send = () => window.dispatchEvent(new MessageEvent('message',
      { data: { type: 'nassaj-html-preview-link', url: 'https://site.test/' }, source: frame.contentWindow }));
    const click = () => { const event = { preventDefault: vi.fn() }; links.confirm(event); return event.preventDefault; };
    send();
    expect(click()).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(600);
    expect(click()).not.toHaveBeenCalled();
    expect(show).toHaveBeenLastCalledWith(null);
    send();
    expect(show).toHaveBeenLastCalledWith(null);
    links.stop();
    vi.useRealTimers();
    frame.remove();
  });
});
