/**
 * T-2170 — moving between the pictures of one gallery inside the lightbox.
 *
 * Convention (Google Photos, PhotoSwipe, Apple Photos): ←/→ step through the
 * set, mapped visually: → reaches the picture on the right. In an RTL gallery
 * the first item sits on the right, so ← is "next" and → is "previous".
 * ↑/↓ never navigate (they pan a zoomed picture). No wrap at the ends.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      opts && 'current' in opts ? `${opts.current} / ${opts.total}` : key,
  }),
}));

import ImageLightbox from './ImageLightbox';
import type { LightboxNav } from './ImageLightbox';

const stubbed: Array<[object, string, PropertyDescriptor | undefined]> = [];
function stubGetter(target: object, key: string, value: number) {
  stubbed.push([target, key, Object.getOwnPropertyDescriptor(target, key)]);
  Object.defineProperty(target, key, { configurable: true, get: () => value });
}

afterEach(() => {
  cleanup();
  while (stubbed.length) {
    const [target, key, descriptor] = stubbed.pop()!;
    if (descriptor) Object.defineProperty(target, key, descriptor);
    else delete (target as Record<string, unknown>)[key];
  }
});

function renderNav(partial: Partial<LightboxNav> = {}, src = 'data:image/png;base64,AA==') {
  const onStep = vi.fn();
  const nav: LightboxNav = { index: 1, total: 3, dir: 'rtl', caption: 'النموذج B: لوحة عائمة', onStep, ...partial };
  const utils = render(<ImageLightbox src={src} alt="صورة" onClose={vi.fn()} nav={nav} />);
  return { onStep, nav, ...utils };
}

const press = (key: string, target: Element | Document = document) => fireEvent.keyDown(target, { key });

describe('ImageLightbox — التنقّل بين صور المعرض (T-2170)', () => {
  it('RTL: السهم الأيسر = التالية، والأيمن = السابقة', () => {
    const { onStep } = renderNav({ dir: 'rtl' });
    press('ArrowLeft');
    expect(onStep).toHaveBeenLastCalledWith(1);
    press('ArrowRight');
    expect(onStep).toHaveBeenLastCalledWith(-1);
  });

  it('LTR: السهم الأيمن = التالية، والأيسر = السابقة', () => {
    const { onStep } = renderNav({ dir: 'ltr' });
    press('ArrowRight');
    expect(onStep).toHaveBeenLastCalledWith(1);
    press('ArrowLeft');
    expect(onStep).toHaveBeenLastCalledWith(-1);
  });

  it('الأعلى والأسفل لا يتنقّلان', () => {
    const { onStep } = renderNav();
    press('ArrowUp');
    press('ArrowDown');
    expect(onStep).not.toHaveBeenCalled();
  });

  it('لا التفاف عند الطرفين، والزرّ معطّل', () => {
    const first = renderNav({ index: 0, dir: 'rtl' });
    expect((screen.getByRole('button', { name: 'images.previous' }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: 'images.next' }) as HTMLButtonElement).disabled).toBe(false);
    press('ArrowRight');
    expect(first.onStep).not.toHaveBeenCalled();
    first.unmount();

    const last = renderNav({ index: 2, dir: 'rtl' });
    expect((screen.getByRole('button', { name: 'images.next' }) as HTMLButtonElement).disabled).toBe(true);
    press('ArrowLeft');
    expect(last.onStep).not.toHaveBeenCalled();
  });

  it('الأزرار على الشاشة تتنقّل، والعدّاد والوصف ظاهران', () => {
    const { onStep } = renderNav();
    fireEvent.click(screen.getByRole('button', { name: 'images.next' }));
    expect(onStep).toHaveBeenLastCalledWith(1);
    fireEvent.click(screen.getByRole('button', { name: 'images.previous' }));
    expect(onStep).toHaveBeenLastCalledWith(-1);
    expect(screen.getByText('2 / 3')).toBeDefined();
    expect(screen.getByText('النموذج B: لوحة عائمة')).toBeDefined();
  });

  it('صورة واحدة: لا أسهم ولا عدّاد، والأسهم لا تفعل شيئاً', () => {
    const { onStep } = renderNav({ index: 0, total: 1 });
    expect(screen.queryByRole('button', { name: 'images.next' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'images.previous' })).toBeNull();
    expect(screen.queryByText('1 / 1')).toBeNull();
    press('ArrowLeft');
    expect(onStep).not.toHaveBeenCalled();
  });

  it('شريط الأدوات كاملاً مع التنقّل: تكبير وتصغير ونسبة وملاءمة وتنزيل وقصّ ورسم', () => {
    renderNav();
    const toolbar = screen.getByRole('toolbar', { name: 'images.toolbar' });
    for (const name of ['images.zoomOut', 'images.zoomIn', 'images.resetZoom', 'imageEdit.crop', 'imageEdit.draw']) {
      expect(screen.getByRole('button', { name })).toBeDefined();
    }
    expect(screen.getByRole('link', { name: 'images.download' })).toBeDefined();
    expect(toolbar.querySelector('bdi')).not.toBeNull();
  });

  it('لا تنقّل والتركيز في حقل نصّ', () => {
    const { onStep } = renderNav();
    const input = document.createElement('input');
    document.body.appendChild(input);
    press('ArrowLeft', input);
    expect(onStep).not.toHaveBeenCalled();
    input.remove();
  });

  it('لا تنقّل أثناء وضع التحرير', () => {
    const { onStep } = renderNav();
    fireEvent.click(screen.getByRole('button', { name: 'imageEdit.draw' }));
    press('ArrowLeft');
    expect(onStep).not.toHaveBeenCalled();
  });

  it('السحب باللمس أفقياً يتنقّل بالاتجاه المرئي نفسه', () => {
    const { onStep } = renderNav({ dir: 'rtl' });
    const dialog = screen.getByRole('dialog');
    // إصبع يسحب يساراً يُظهر ما على اليمين = السابقة في RTL.
    fireEvent.touchStart(dialog, { touches: [{ clientX: 300, clientY: 400 }] });
    fireEvent.touchEnd(dialog, { changedTouches: [{ clientX: 180, clientY: 410 }] });
    expect(onStep).toHaveBeenLastCalledWith(-1);
    // وسحب عمودي ليس تنقّلاً.
    fireEvent.touchStart(dialog, { touches: [{ clientX: 300, clientY: 400 }] });
    fireEvent.touchEnd(dialog, { changedTouches: [{ clientX: 290, clientY: 200 }] });
    expect(onStep).toHaveBeenCalledTimes(1);
  });

  it('تغيير الصورة يعيد التكبير إلى الملاءمة', () => {
    stubGetter(HTMLImageElement.prototype, 'naturalWidth', 1170);
    stubGetter(HTMLImageElement.prototype, 'naturalHeight', 2000);
    stubGetter(HTMLElement.prototype, 'clientWidth', 390);
    stubGetter(HTMLElement.prototype, 'clientHeight', 844);
    const { nav, rerender } = renderNav({}, 'blob:https://app.example/a');
    const img = screen.getByRole('img') as HTMLImageElement;
    fireEvent.load(img);
    const fit = img.style.width;
    press('+');
    expect(img.style.width).not.toBe(fit);

    rerender(<ImageLightbox src="blob:https://app.example/b" alt="صورة" onClose={vi.fn()} nav={{ ...nav, index: 2 }} />);
    fireEvent.load(screen.getByRole('img'));
    expect((screen.getByRole('img') as HTMLImageElement).style.width).toBe(fit);
  });
});
