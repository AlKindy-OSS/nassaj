import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { createInstance } from 'i18next';
import { I18nextProvider } from 'react-i18next';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { PendingPermissionRequest } from '../../types/types';

import PermissionRequestsBanner from './PermissionRequestsBanner';

import ar from '@/i18n/locales/ar/chat.json';
import en from '@/i18n/locales/en/chat.json';

afterEach(cleanup);

const ids = ['12345678-1234-1234-1234-123456789abc', 'x'.repeat(128)];
const closeRequest = {
  requestId: 'close-1',
  provider: 'codex',
  toolName: 'mcp__nassaj_relay__control_sessions',
  input: { action: 'close', session_ids: ids, reason: 'Only in details' },
  externalIdentity: true,
  starterUserId: 1,
};

async function showRequest(locale: string, overrides: Partial<PendingPermissionRequest>, viewerUserId: number | null = 1) {
  const i18n = createInstance();
  await i18n.init({ lng: locale, resources: { ar: { chat: ar }, en: { chat: en } } });
  const decide = vi.fn();
  render(
    <I18nextProvider i18n={i18n}>
      <PermissionRequestsBanner
        sessionProvider="codex"
        pendingPermissionRequests={[{ ...closeRequest, ...overrides }]}
        handlePermissionDecision={decide}
        handleGrantToolPermission={vi.fn()}
        viewerUserId={viewerUserId}
      />
    </I18nextProvider>,
  );
  return decide;
}

describe('Codex session closure approval', () => {
  it.each([
    ['ar', closeRequest.toolName, 'إغلاق الجلسات المحددة', ar.permissions.allowOnce],
    ['en', 'mcp__nassaj_relay_2__control_sessions', 'Close selected sessions', en.permissions.allowOnce],
    ['en', 'mcp__nassaj_relay_42__control_sessions', 'Close selected sessions', en.permissions.allowOnce],
  ])('shows every full ID before the collapsed input and allows only this request (%s)', async (locale, toolName, title, allow) => {
    const decide = await showRequest(locale, { toolName });
    const list = screen.getByRole('list', { name: title });
    const details = screen.getByRole('alert').querySelector('details')!;
    expect(details.open).toBe(false);
    expect(list.compareDocumentPosition(details) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const targets = within(list).getAllByRole('listitem');
    expect(targets.map((row) => row.textContent)).toEqual(ids);
    expect(targets.every((row) => row.closest('[dir="ltr"]'))).toBe(true);
    expect(screen.getAllByRole('button')).toHaveLength(2);
    fireEvent.click(screen.getByRole('button', { name: allow }));
    expect(decide.mock.calls).toEqual([['close-1', { allow: true }]]);
  });

  it('keeps the new summary out of the read-only notice', async () => {
    await showRequest('en', {}, 2);
    expect(within(screen.getByRole('status')).queryByRole('list')).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('shows no summary before the viewer is identified', async () => {
    await showRequest('en', {}, null);
    expect(screen.queryByRole('list')).toBeNull();
  });

  it.each([
    { provider: 'claude' },
    { externalIdentity: undefined },
    { externalIdentity: false },
    { starterUserId: null },
    { starterUserId: 0 },
    { toolName: 'mcp__nassaj_relay_0__control_sessions' },
    { toolName: 'mcp__nassaj_relay_1__control_sessions' },
    { toolName: 'mcp__nassaj_relay_02__control_sessions' },
    { input: { action: 'close', session_ids: ['.x'] } },
    { input: { action: 'close', session_ids: ['a..b'] } },
    { toolName: 'mcp__nassaj_relay_x__control_sessions' },
    { input: { action: 'rename', session_ids: ids } },
    { input: { action: 'close', session_ids: [] } },
    { input: { action: 'close', session_ids: [ids[0], null] } },
  ])('does not infer closure from unrelated or malformed input %#', async (overrides) => {
    await showRequest('en', overrides);
    expect(screen.queryByText('Close selected sessions')).toBeNull();
    expect(screen.getByText(en.permissions.viewInput)).toBeTruthy();
  });
});
