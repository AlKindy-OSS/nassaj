/**
 * T-1737 — بوابة عرض سياج `image` في Markdown.
 *
 * يتحقق أن:
 * - سياج ```image يُصيَّر صورة (أو حالة خطأ) بدلاً من كتلة كود.
 * - المسارات المحلية تُبنى بشكل صحيح مع sessionId.
 * - المصادر الفارغة والروابط البعيدة تُظهر حالة خطأ مرئية.
 * - البثّ يمنع العرض حتى اكتمال النصّ.
 *
 * Run: NODE_ENV=test npx vitest run src/components/chat/view/subcomponents/Markdown.imageFence.test.tsx
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';

import { ChatActionsContext, type ChatActionsContextValue } from '../../context/ChatActionsContext';

import { Markdown } from './Markdown';

// ─── محاكاة الاعتماديات ─────────────────────────────────────────────────

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useTranslation: () => ({
    t: (key: string, opts?: { defaultValue?: string }) => opts?.defaultValue ?? key,
  }),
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

// نحاكي authenticatedFetch لإعادة blob فارغ ناجح (200)
const mockFetch = vi.fn().mockResolvedValue({
  ok: true,
  blob: () => Promise.resolve(new Blob([''], { type: 'image/png' })),
  status: 200,
});

vi.mock('../../../../utils/api', () => ({
  authenticatedFetch: (...args: Parameters<typeof mockFetch>) => mockFetch(...args),
}));

// URL.createObjectURL غير متاح في jsdom
global.URL.createObjectURL = vi.fn(() => 'blob:mock-url');
global.URL.revokeObjectURL = vi.fn();

// ─── بناء السياق والاختبار ─────────────────────────────────────────────

const BASE_CTX: ChatActionsContextValue = {
  catalog: [],
  runAction: async () => ({ status: 'error' as const, code: 'test' }),
  userRole: 'owner',
  inlineExecEnabled: true,
  liveStatusOf: () => null,
  sessionId: 'session-abc',
};

function renderFence(
  fenceBody: string,
  {
    streaming = false,
    ctx = BASE_CTX,
  }: { streaming?: boolean; ctx?: ChatActionsContextValue } = {},
) {
  const md = '```image\n' + fenceBody + '\n```';
  return render(
    <ChatActionsContext.Provider value={ctx}>
      <Markdown streaming={streaming}>{md}</Markdown>
    </ChatActionsContext.Provider>,
  );
}

afterEach(() => {
  cleanup();
  mockFetch.mockClear();
});

// ─── الاختبارات ────────────────────────────────────────────────────────

describe('سياج image — عرض المكوّن', () => {
  it('لا يُصيَّر figure أثناء البثّ', () => {
    renderFence('/srv/x.png', { streaming: true });
    // أثناء البثّ: لا figure — السياج يُعرَض كسياج ثانوي ريثما يكتمل المسار
    expect(document.querySelector('figure')).toBeNull();
    // ولا عنصر img بدور 'img' (لا صورة ولا خطأ من AssistantImageBlock)
    expect(screen.queryByRole('img')).toBeNull();
  });

  it('يُصيَّر بعد اكتمال البثّ (streaming=false)', () => {
    renderFence('/home/operator/x.png', { streaming: false });
    // الصورة أو حالة خطأ يجب أن تكون موجودة
    const fig = document.querySelector('figure');
    expect(fig).not.toBeNull();
  });

  it('يُرسَل الطلب إلى نقطة نهاية assistant-images مع path وsession', async () => {
    renderFence('/home/operator/x.png');
    // انتظر إكمال useEffect
    await new Promise((r) => setTimeout(r, 0));
    const calls = mockFetch.mock.calls;
    expect(calls.length).toBeGreaterThan(0);
    const [url] = calls[0] as [string];
    expect(url).toContain('/api/assistant-images');
    expect(url).toContain('path=');
    expect(url).toContain('session=session-abc');
  });

  it('يُظهر خطأ "الروابط البعيدة معطّلة" لـ https://', () => {
    renderFence('https://example.com/img.png');
    expect(screen.getByRole('img', { name: 'الروابط البعيدة معطّلة' })).toBeDefined();
  });

  it('يُظهر خطأ لمصدر فارغ', () => {
    renderFence('');
    expect(screen.getByRole('img', { name: 'طلب صورة غير صالح' })).toBeDefined();
  });

  it('يُظهر caption تحت الصورة', async () => {
    renderFence('/home/operator/img.png\nوصف الصورة');
    await new Promise((r) => setTimeout(r, 0));
    // الـfigure يجب أن يحوي caption
    const caption = document.querySelector('figcaption');
    expect(caption?.textContent).toBe('وصف الصورة');
  });

  it('يُمرَّر data: URL مباشرةً كـ<img>', async () => {
    const dataUrl = 'data:image/png;base64,AA==';
    renderFence(dataUrl);
    await new Promise((r) => setTimeout(r, 0));
    // لا استدعاء fetch لـdata: URL (no needsAuth)
    const img = document.querySelector('img') as HTMLImageElement | null;
    expect(img?.src).toBe(dataUrl);
  });

  it('يُظهر خطأ عند غياب sessionId لمسار محلي', () => {
    const ctxNoSession: ChatActionsContextValue = { ...BASE_CTX, sessionId: null };
    renderFence('/home/operator/img.png', { ctx: ctxNoSession });
    expect(screen.getByRole('img', { name: 'طلب صورة غير صالح' })).toBeDefined();
  });
});

describe('سياج image — تمييز رموز HTTP (loadErrorMessageFor)', () => {
  /**
   * يتحقق أن resolveAssistantImageError يُستدعى برمز HTTP الفعلي من
   * authenticatedFetch لا برمز ثابت — الإصلاح الأساسي لهذه الدورة.
   */
  async function renderFenceWithStatus(httpStatus: number): Promise<void> {
    mockFetch.mockResolvedValueOnce({ ok: false, status: httpStatus, blob: () => Promise.resolve(new Blob()) });
    renderFence('/home/operator/img.png');
    await new Promise((r) => setTimeout(r, 0));
  }

  it('يُظهر "المسار غير مسموح" لرمز 403', async () => {
    await renderFenceWithStatus(403);
    expect(screen.getByRole('img', { name: 'المسار غير مسموح' })).toBeDefined();
  });

  it('يُظهر "نوع غير مدعوم" لرمز 415', async () => {
    await renderFenceWithStatus(415);
    expect(screen.getByRole('img', { name: 'نوع غير مدعوم' })).toBeDefined();
  });

  it('يُظهر "الملف غير موجود" لرمز 404', async () => {
    await renderFenceWithStatus(404);
    expect(screen.getByRole('img', { name: 'الملف غير موجود' })).toBeDefined();
  });

  it('يُظهر "الصورة أكبر من الحدّ" لرمز 413', async () => {
    await renderFenceWithStatus(413);
    expect(screen.getByRole('img', { name: 'الصورة أكبر من الحدّ' })).toBeDefined();
  });

  it('يُظهر "تعذّر تحميل الصورة" لخطأ الشبكة', async () => {
    mockFetch.mockRejectedValueOnce(new Error('network failure'));
    renderFence('/home/operator/img.png');
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.getByRole('img', { name: 'تعذّر تحميل الصورة' })).toBeDefined();
  });
});

describe('سياج image — الشكل (T-2170)', () => {
  function renderMarkdown(md: string, streaming = false) {
    return render(
      <ChatActionsContext.Provider value={BASE_CTX}>
        <Markdown streaming={streaming}>{md}</Markdown>
      </ChatActionsContext.Provider>,
    );
  }
  const fence = (body: string) => '```image\n' + body + '\n```';

  it('لا صندوق كود حول الصورة: الـfigure خارج أي <pre> ومستثنى من prose', () => {
    renderFence('/home/operator/x.png\nالنموذج A: صف التبويبات');
    const fig = document.querySelector('figure');
    expect(fig?.closest('pre')).toBeNull();
    expect(fig?.className).toContain('not-prose');
  });

  it('الوصف بخط الواجهة لا الخط الأحادي، واتجاهه من أول حرف قوي فيه', () => {
    renderFence('/home/operator/x.png\nالنموذج A: صف التبويبات');
    const caption = document.querySelector('figcaption')!;
    expect(caption.closest('pre, code')).toBeNull();
    expect(caption.className).not.toContain('font-mono');
    expect(caption.className).toContain('[unicode-bidi:plaintext]');
    expect(caption.className).toContain('text-start');
    expect(caption.className).not.toContain('text-center');
    expect(caption.hasAttribute('dir')).toBe(false);
  });

  it('النائب يحجز إطار الصورة نفسه فلا قفزة عند التحميل', async () => {
    mockFetch.mockImplementationOnce(() => new Promise(() => {}));
    renderFence('/home/operator/x.png');
    const placeholder = screen.getByTestId('chat-image-placeholder');
    expect(placeholder.className).toContain('aspect-[4/3]');
  });

  it('الصورة المحمَّلة في الإطار نفسه، والنقر يفتح العرض المكبَّر ويغلقه Esc', async () => {
    renderFence('/home/operator/x.png\nلقطة الشاشة');
    const trigger = await screen.findByRole('button', { name: /لقطة الشاشة/ });
    expect(trigger.querySelector('img')?.className).toContain('aspect-[4/3]');
    fireEvent.click(trigger);
    expect(screen.getByRole('dialog')).toBeDefined();
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('النقر خارج الصورة في العرض المكبَّر يغلقه', async () => {
    renderFence('/home/operator/x.png\nلقطة');
    fireEvent.click(await screen.findByRole('button', { name: /لقطة/ }));
    fireEvent.click(screen.getByRole('dialog'));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('حالة الخطأ هادئة: أيقونة ونصّ قصير بلا شريط أحمر', async () => {
    mockFetch.mockResolvedValueOnce({ ok: false, status: 403, blob: () => Promise.resolve(new Blob()) });
    renderFence('/home/operator/x.png');
    const notice = await screen.findByRole('img', { name: 'المسار غير مسموح' });
    expect(notice.className).not.toMatch(/bg-destructive|border-destructive/);
    expect(notice.className).toContain('text-muted-foreground');
    expect(notice.querySelector('svg')).not.toBeNull();
  });

  it('خطأ الرفض قبل الجلب يأخذ الشكل الهادئ نفسه', () => {
    renderFence('https://example.com/img.png');
    const notice = screen.getByRole('img', { name: 'الروابط البعيدة معطّلة' });
    expect(notice.className).not.toMatch(/bg-destructive|border-destructive/);
  });

  it('سياجان متتاليان يصيران معرضاً واحداً', () => {
    renderMarkdown(`${fence('/home/operator/a.png\nأ')}\n\n${fence('/home/operator/b.png\nب')}`);
    const galleries = document.querySelectorAll('[data-image-gallery]');
    expect(galleries).toHaveLength(1);
    expect(galleries[0].querySelectorAll('figure')).toHaveLength(2);
  });

  it('صورة واحدة، أو صورتان يفصلهما نصّ، لا معرض', () => {
    renderMarkdown(`${fence('/home/operator/a.png')}\n\nفاصل\n\n${fence('/home/operator/b.png')}`);
    expect(document.querySelector('[data-image-gallery]')).toBeNull();
    expect(document.querySelectorAll('figure')).toHaveLength(2);
  });

  it('لا معرض أثناء البثّ', () => {
    renderMarkdown(`${fence('/home/operator/a.png')}\n\n${fence('/home/operator/b.png')}`, true);
    expect(document.querySelector('[data-image-gallery]')).toBeNull();
  });
});

describe('معرض الصور — العرض المكبَّر والتنقّل (T-2170)', () => {
  const fence = (body: string) => '```image\n' + body + '\n```';
  const gallery = [
    'نموذجان للمقارنة:',
    '',
    fence('/home/operator/a.png\nالنموذج A'),
    '',
    fence('/home/operator/b.png\nالنموذج B'),
  ].join('\n');

  it('صور المعرض مربّعات مرقّمة، والوصف مقصوص على سطرين', async () => {
    render(
      <ChatActionsContext.Provider value={BASE_CTX}>
        <Markdown>{gallery}</Markdown>
      </ChatActionsContext.Provider>,
    );
    const tile = await screen.findByRole('button', { name: /النموذج A/ });
    expect(tile.className).toContain('aspect-square');
    expect(document.querySelector('figcaption')?.className).toContain('line-clamp-2');
  });

  it('النقر على صورة يفتح عرضاً واحداً يتنقّل بين صور المعرض باتجاهه (RTL)', async () => {
    render(
      <ChatActionsContext.Provider value={BASE_CTX}>
        <Markdown>{gallery}</Markdown>
      </ChatActionsContext.Provider>,
    );
    await screen.findByRole('button', { name: /النموذج B/ });
    fireEvent.click(screen.getByRole('button', { name: /النموذج A/ }));
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    const prev = () => screen.getByRole('button', { name: 'images.previous' }) as HTMLButtonElement;
    const next = () => screen.getByRole('button', { name: 'images.next' }) as HTMLButtonElement;
    expect(prev().disabled).toBe(true);
    expect(next().disabled).toBe(false);
    fireEvent.keyDown(document, { key: 'ArrowLeft' });
    await waitFor(() => expect(next().disabled).toBe(true));
    expect(prev().disabled).toBe(false);
    expect(screen.getByRole('dialog').getAttribute('aria-label')).toBe('النموذج B');
  });
});
