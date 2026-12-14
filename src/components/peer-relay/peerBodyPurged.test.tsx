/**
 * B-1880 / ADR-241 D3: when one side of a relayed message is hard-deleted the
 * server blanks the body and marks `bodyPurged`; the surviving side shows a
 * neutral "removed with its session" line instead of an empty bubble (Arabic too).
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from '@testing-library/react';

import i18n from '../../i18n/config.js';

import PeerMessageCard from './PeerMessageCard';
import { parsePeerMessageView, type PeerMessageView } from './peerMessageStore';

vi.mock('../../utils/api', () => ({ authenticatedFetch: vi.fn() }));

const A = 'sess-a';
const B = 'sess-b';
const NOW = Date.UTC(2026, 11, 5, 12, 0);

const message = (over: Partial<PeerMessageView> = {}): PeerMessageView => ({
  id: 'pm-1', chainId: 'pm-1', hop: 0, state: 'failed', cause: 'session_deleted', fromSessionId: A, fromName: 'Docs',
  fromMode: 'default', toSessionId: B, toName: 'Build', summary: null, body: '', bodyPurged: true,
  createdAt: NOW, updatedAt: NOW, deliveredAt: null, deliveryPath: null, ...over,
});

beforeAll(async () => { await i18n.init(); });
afterEach(async () => {
  cleanup();
  await i18n.changeLanguage('en');
});

describe('parsing', () => {
  it('reads bodyPurged from a message view, false when absent', () => {
    const raw = { ...message(), bodyPurged: true };
    expect(parsePeerMessageView(raw)?.bodyPurged).toBe(true);
    expect(parsePeerMessageView({ ...raw, bodyPurged: undefined })?.bodyPurged).toBe(false);
  });
});

describe('rendering a purged body', () => {
  it.each([['inbound', B], ['outbound', A]])('%s message shows the neutral line once', async (_side, viewer) => {
    await i18n.changeLanguage('en');
    const { container } = render(<PeerMessageCard message={message()} currentSessionId={viewer} />);
    const purged = container.querySelectorAll('[data-peer-body-purged]');
    expect(purged).toHaveLength(1);
    expect(purged[0].textContent).toBe('Message removed because its session was deleted.');
    expect(container.querySelector('[data-peer-body]')).toBeNull();
    expect(container.textContent).not.toContain('peerRelay.');
  });

  it('the Arabic neutral line', async () => {
    await i18n.changeLanguage('ar');
    const { container } = render(<PeerMessageCard message={message()} currentSessionId={B} />);
    expect(container.querySelector('[data-peer-body-purged]')?.textContent).toBe('حُذفت الرسالة لأن جلستها حُذفت.');
  });

  it('a living body is unchanged', async () => {
    const { container } = render(
      <PeerMessageCard message={message({ state: 'delivered', cause: null, body: 'hi', bodyPurged: false })} currentSessionId={B} />,
    );
    expect(container.querySelector('[data-peer-body]')?.textContent).toBe('hi');
    expect(container.querySelector('[data-peer-body-purged]')).toBeNull();
  });
});
