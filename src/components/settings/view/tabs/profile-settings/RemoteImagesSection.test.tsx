import { cleanup, fireEvent, render, renderHook, screen, act } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import { useRemoteImages } from '../../../../../hooks/useRemoteImages';

import RemoteImagesSection from './RemoteImagesSection';

let id: number | undefined;
vi.mock('../../../../auth', () => ({ useAuth: () => ({ user: { id } }) }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
});

it('keeps site consent on reload, isolates accounts and revokes immediately', () => {
  id = 1;
  const view = render(<RemoteImagesSection />);
  const hook = renderHook(useRemoteImages);
  expect(screen.getAllByRole('radio')).toHaveLength(3);
  expect(hook.result.current.mode).toBe('off');
  fireEvent.click(screen.getByText('remoteImages.ask'));
  expect(hook.result.current.mode).toBe('ask');
  const site = 'https://images.example.com';
  act(() => hook.result.current.allow(site));
  view.unmount();
  render(<RemoteImagesSection />);
  expect(screen.getByText(site)).toBeDefined();
  id = 2;
  hook.rerender();
  expect(hook.result.current.origins).toEqual([]);
  expect(hook.result.current.mode).toBe('off');
  id = 1;
  hook.rerender();
  expect(hook.result.current.origins).toEqual([site]);
  fireEvent.click(screen.getByText('remoteImages.revoke'));
  expect(hook.result.current.origins).toEqual([]);
  fireEvent.click(screen.getByText('remoteImages.always'));
  expect(hook.result.current.mode).toBe('always');
});

it('fails closed on missing identity, storage corruption or a failed write', () => {
  id = undefined;
  const hook = renderHook(useRemoteImages);
  act(() => hook.result.current.setMode('always'));
  expect(hook.result.current.mode).toBe('off');
  id = 3;
  hook.rerender();
  act(() => hook.result.current.setMode('always'));
  const key = hook.result.current.accountKey;
  localStorage.setItem(key, '{');
  act(() => window.dispatchEvent(new StorageEvent('storage', { key })));
  expect(hook.result.current.mode).toBe('off');
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw Error(); });
  act(() => hook.result.current.setMode('always'));
  expect(hook.result.current.mode).toBe('off');
  expect(hook.result.current.failed).toBe(true);
});

it('applies changes from another tab and accepts exact eligible origins only', () => {
  id = 4;
  const hook = renderHook(useRemoteImages);
  const key = hook.result.current.accountKey;
  const site = 'https://images.example.com';
  act(() => hook.result.current.allow(site));
  expect(hook.result.current.origins).toEqual([]);
  localStorage.setItem(key, JSON.stringify({ mode: 'ask', origins: [] }));
  act(() => window.dispatchEvent(new StorageEvent('storage', { key })));
  expect(hook.result.current.mode).toBe('ask');
  for (const unsafe of ['http://example.com', 'https://localhost', site + '/path']) {
    act(() => hook.result.current.allow(unsafe));
  }
  expect(hook.result.current.origins).toEqual([]);
  act(() => hook.result.current.allow(site));
  act(() => hook.result.current.allow(site));
  expect(hook.result.current.origins).toEqual([site]);
  localStorage.removeItem(key);
  act(() => window.dispatchEvent(new StorageEvent('storage', { key })));
  expect(hook.result.current.mode).toBe('off');
  expect(hook.result.current.origins).toEqual([]);
});
