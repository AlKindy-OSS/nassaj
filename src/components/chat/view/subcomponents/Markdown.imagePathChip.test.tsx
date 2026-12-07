/**
 * RUNNER: vitest — an inline-code image path in an assistant message opens the
 * image in the editor side panel (like document links) and keeps a copy button;
 * any other text stays a copy chip.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

import { ChatActionsContext, type ChatActionsContextValue } from '../../context/ChatActionsContext';

import { Markdown } from './Markdown';

vi.mock('react-i18next', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'ar' } }),
}));
vi.mock('../../../document-sharing/DocumentShareButton', () => ({ default: () => null }));
vi.mock('../../../auth', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  useAuth: () => ({ user: null }),
}));
vi.mock('../../../../hooks/useRawExecConfig', () => ({
  useRawExecConfig: () => ({ canUseRaw: false, loading: false }),
  useRawExecQueue: () => ({ commands: [], canUseRaw: false, loading: false, refresh: () => {} }),
  invalidateRawExecConfig: () => {},
  refreshRawExecConfig: () => {},
}));

const base: ChatActionsContextValue = {
  catalog: [], runAction: async () => ({ status: 'error', code: 'test' }), userRole: 'owner',
  inlineExecEnabled: true, liveStatusOf: () => null, sessionId: 's', shareProjectId: 'p',
  projectRoot: '/srv/projects/TEX',
};
const IMG = 'TEX/docs/trips/sample-trip/gallery/cover-photo-1500.jpg';

const renderMd = (text: string, ctx: Partial<ChatActionsContextValue> = {}, streaming = false) => render(
  <ChatActionsContext.Provider value={{ ...base, ...ctx }}>
    <Markdown streaming={streaming}>{text}</Markdown>
  </ChatActionsContext.Provider>,
);

afterEach(cleanup);

describe('image path chips', () => {
  it('opens the image in the side panel with a project-relative path', () => {
    const open = vi.fn();
    renderMd(`الصورة: \`${IMG}\``, { onShareFileOpen: open });
    fireEvent.click(screen.getByRole('button', { name: new RegExp('cover-photo-1500\\.jpg') }));
    expect(open).toHaveBeenCalledWith('docs/trips/sample-trip/gallery/cover-photo-1500.jpg');
    expect(screen.getByRole('button', { name: 'inlineCode.copyPath' })).toBeTruthy();
  });

  it('keeps non-image text as a copy chip', () => {
    const open = vi.fn();
    renderMd('`src/app.ts`', { onShareFileOpen: open });
    fireEvent.click(screen.getByText('src/app.ts'));
    expect(open).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'inlineCode.copyPath' })).toBeNull();
  });

  const fallbacks: Array<[string, Partial<ChatActionsContextValue>, boolean, string]> = [
    ['no open callback', {}, false, IMG],
    ['streaming', { onShareFileOpen: vi.fn() }, true, IMG],
    ['outside the project', { onShareFileOpen: vi.fn() }, false, '/etc/a.png'],
  ];
  it.each(fallbacks)('stays a copy chip when %s', (_n, ctx, streaming, text) => {
    renderMd(`\`${text}\``, ctx, streaming);
    expect(screen.queryByRole('button', { name: 'inlineCode.copyPath' })).toBeNull();
  });

  it('opens an image markdown link in the side panel', () => {
    const open = vi.fn();
    renderMd('[الخريطة](docs/map.png)', { onShareFileOpen: open });
    fireEvent.click(screen.getByRole('button', { name: 'الخريطة' }));
    expect(open).toHaveBeenCalledWith('docs/map.png');
  });
});
