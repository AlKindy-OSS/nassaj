/**
 * B-1667: plain Markdown images `![alt](src)` by default must not let a remote URL reach
 * any viewer's browser, in assistant messages and in Markdown tool cards.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

import { ChatActionsContext, type ChatActionsContextValue } from '../../context/ChatActionsContext';
import { MarkdownContent } from '../../tools/components/ContentRenderers/MarkdownContent';

import { Markdown } from './Markdown';

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useTranslation: () => ({ t: (key: string, opts?: { defaultValue?: string }) => opts?.defaultValue ?? key }),
}));
vi.mock('../../../auth', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useAuth: () => ({ user: { id: 1, username: 'owner' } }),
}));
vi.mock('../../../../hooks/useRawExecConfig', () => ({
  useRawExecConfig: () => ({ canUseRaw: false, loading: false }),
  useRawExecQueue: () => ({ commands: [], canUseRaw: false, loading: false, refresh: () => {} }),
  invalidateRawExecConfig: () => {},
  refreshRawExecConfig: () => {},
}));
const prefs = vi.hoisted(() => ({
  accountKey: '1', mode: 'off', origins: [] as string[], allow: vi.fn(),
}));
vi.mock('../../../../hooks/useRemoteImages', () => ({ useRemoteImages: () => prefs }));
const mockFetch = vi.hoisted(() => vi.fn());
vi.mock('../../../../utils/api', () => ({ authenticatedFetch: (...args: unknown[]) => mockFetch(...args) }));

const CTX: ChatActionsContextValue = {
  catalog: [], runAction: async () => ({ status: 'error' as const, code: 'test' }), userRole: 'owner',
  inlineExecEnabled: true, liveStatusOf: () => null, sessionId: 'session-abc',
};

function renderMd(md: string, Component: typeof Markdown | typeof MarkdownContent = Markdown) {
  const node = Component === Markdown ? <Markdown>{md}</Markdown> : <MarkdownContent content={md} />;
  return render(<ChatActionsContext.Provider value={CTX}>{node}</ChatActionsContext.Provider>);
}

const imgSources = () => Array.from(document.querySelectorAll('img')).map((img) => img.getAttribute('src') ?? '');

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  mockFetch.mockReset();
  prefs.mode = 'off';
  prefs.allow.mockReset();
  prefs.origins = [];
});

describe('Markdown img renderer (B-1667)', () => {
  it.each([
    'https://evil.example/p.png?d=secret',
    'http://evil.example/p.png',
    'HTTPS://evil.example/p.png',
    '//evil.example/p.png',
  ])('%s → visible error and no <img> carrying the remote source', (src) => {
    renderMd(`look ![x](${src}) here`);
    expect(screen.getByRole('img', { name: 'الروابط البعيدة معطّلة' })).toBeDefined();
    expect(imgSources().some((value) => value.includes('evil.example'))).toBe(false);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('a remote image inside a Markdown tool card is blocked too', () => {
    renderMd('![leak](https://evil.example/t.png)', MarkdownContent);
    expect(screen.getByRole('img', { name: 'الروابط البعيدة معطّلة' })).toBeDefined();
    expect(imgSources()).toEqual([]);
  });

  it('an /api/ path outside the image allowlist is not fetched with the viewer token', () => {
    renderMd('![x](/api/user/delete-account)');
    expect(screen.getByRole('img', { name: 'طلب صورة غير صالح' })).toBeDefined();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('an absolute path goes through the authenticated assistant-images endpoint', async () => {
    mockFetch.mockReturnValue(new Promise(() => {}));
    renderMd('![shot](/home/operator/shot.png)');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(mockFetch.mock.calls[0][0]).toBe('/api/assistant-images?path=%2Fhome%2Foperator%2Fshot.png&session=session-abc');
  });

  it('a data: image renders directly', () => {
    renderMd('![inline](data:image/png;base64,AA==)');
    expect(imgSources()).toEqual(['data:image/png;base64,AA==']);
  });

  it('an empty source shows the invalid-request error', () => {
    renderMd('![empty]()');
    expect(screen.getByRole('img', { name: 'طلب صورة غير صالح' })).toBeDefined();
  });

  it('a remote LINK (not an image) still renders as a link', () => {
    renderMd('[docs](https://example.com/docs)');
    expect(screen.getByRole('link', { name: 'docs' }).getAttribute('href')).toBe('https://example.com/docs');
  });
});

describe('viewer-controlled remote images (T-2253)', () => {
  const origin = 'https://images.odoo.com';
  const src = origin + '/secret.png';
  const fence = ['```image', src, '```'].join('\n');

  it.each([fence, '![CRM](' + src + ')'])('asks by exact site without sending data before permission: %s', async md => {
    const fetcher = vi.fn(async () => new Response(new Uint8Array([1]), { headers: { 'Content-Type': 'image/png' } }));
    vi.stubGlobal('fetch', fetcher);
    const revoke = vi.fn();
    vi.stubGlobal('URL', class extends URL {
      static createObjectURL = () => 'blob:test';
      static revokeObjectURL = revoke;
    });
    prefs.mode = 'ask';
    prefs.origins = ['https://odoo.com'];
    const view = renderMd(md);
    expect(screen.getByText(/images\.odoo\.com/, { selector: 'bdi:not(.sr-only)' })).toBeDefined();
    expect(document.body.textContent).not.toContain('secret');
    expect(fetcher).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: /السماح دائمًا لهذا الموقع/ }));
    expect(prefs.allow).toHaveBeenCalledWith(origin);
    view.unmount();
    prefs.origins = [origin];
    const allowed = renderMd(md);
    await waitFor(() => expect(imgSources()).toEqual(['blob:test']));
    expect(fetcher).toHaveBeenCalledWith(src, expect.objectContaining({
      credentials: 'omit', redirect: 'error', mode: 'cors', referrerPolicy: 'no-referrer',
    }));
    expect(mockFetch).not.toHaveBeenCalled();
    expect(document.querySelector('img')?.alt).not.toContain('secret');
    allowed.unmount();
    expect(revoke).toHaveBeenCalledWith('blob:test');
  });

  it('cancels pending work on revocation and rejects SVG even when always enabled', async () => {
    const pending = vi.fn().mockReturnValue(new Promise(() => {}));
    prefs.mode = 'ask';
    prefs.origins = [origin];
    vi.stubGlobal('fetch', pending);
    const view = renderMd(fence);
    const signal = pending.mock.calls[0][1].signal;
    prefs.origins = [];
    view.rerender(<ChatActionsContext.Provider value={CTX}><Markdown>{fence + '\n'}</Markdown></ChatActionsContext.Provider>);
    expect(signal.aborted).toBe(true);
    expect(screen.getByRole('button', { name: /السماح/ })).toBeDefined();
    view.unmount();
    prefs.mode = 'always';
    pending.mockResolvedValue(new Response('<svg/>', { headers: { 'Content-Type': 'image/svg+xml' } }));
    renderMd(fence);
    expect(await screen.findByRole('img', { name: /تعذّر/ })).toBeDefined();
    expect(imgSources()).toEqual([]);
  });

  it('does not request an internal URL even in always mode', () => {
    prefs.mode = 'always';
    vi.stubGlobal('fetch', vi.fn());
    renderMd('![private](https://127.0.0.1/secret)');
    expect(fetch).not.toHaveBeenCalled();
    expect(mockFetch).not.toHaveBeenCalled();
    expect(imgSources()).toEqual([]);
  });

  it('handles CORS failure without falling back to an external img', async () => {
    prefs.mode = 'always';
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('CORS')));
    renderMd(fence);
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    expect(await screen.findByRole('img', { name: /تعذّر/ })).toBeDefined();
    expect(imgSources()).toEqual([]);
  });
});
