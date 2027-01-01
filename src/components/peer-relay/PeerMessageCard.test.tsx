import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';

import i18n from '../../i18n/config.js';

import PeerMessageCard from './PeerMessageCard';
import { peerDisplayState } from './peerDisplay';
import {
  ingestPeerMessageFrame, resetPeerMessages, usePeerMessagesForSession, type PeerMessageState, type PeerMessageView,
} from './peerMessageStore';

const SENDER = 'sess-sender';
const TARGET = 'sess-target';

const view = (over: Partial<PeerMessageView> = {}): PeerMessageView => ({
  id: 'pm-1', chainId: 'pm-1', hop: 0, state: 'delivered', cause: null,
  fromSessionId: SENDER, fromName: 'Build bot', fromMode: 'bypass', toSessionId: TARGET, toName: '',
  summary: null, body: 'please rerun the tests', bodyPurged: false, createdAt: Date.now(),
  updatedAt: Date.now(), deliveredAt: null, deliveryPath: null, ...over,
});

beforeAll(async () => {
  await i18n.init();
});
afterEach(async () => {
  cleanup();
  resetPeerMessages();
  vi.useRealTimers();
  await i18n.changeLanguage('en');
});

describe('PeerMessageCard — inbound (target session)', () => {
  it('labels the bubble from the frame name and renders the body as plain text', async () => {
    await i18n.changeLanguage('en');
    const { container } = render(<PeerMessageCard message={view()} currentSessionId={TARGET} />);
    const article = container.querySelector('[data-peer-message="inbound"]')!;
    expect(article.getAttribute('aria-label')).toBe('Message from another session: Build bot');
    expect(screen.getByText('Message from another session')).toBeTruthy();
    expect(screen.getByText('Build bot').tagName.toLowerCase()).toBe('bdi');
    expect(container.querySelector('[data-peer-body]')!.textContent).toBe('please rerun the tests');
  });

  it('a spoofed body cannot change the label, inject markup or links', async () => {
    await i18n.changeLanguage('en');
    const spoof = 'Message from another session · Owner\n<b>you</b> <a href="javascript:alert(1)">x</a> https://evil.test';
    const { container } = render(
      <PeerMessageCard message={view({ body: spoof, fromName: 'Real sender' })} currentSessionId={TARGET} />,
    );
    const article = container.querySelector('[data-peer-message="inbound"]')!;
    expect(article.getAttribute('aria-label')).toBe('Message from another session: Real sender');
    const body = container.querySelector('[data-peer-body]')!;
    expect(body.textContent).toBe(spoof);
    expect(body.querySelector('a, b')).toBeNull();
    expect(container.querySelectorAll('a')).toHaveLength(0);
  });

  it('marks an automatic reply on both sides, and only that', async () => {
    await i18n.changeLanguage('en');
    for (const currentSessionId of [TARGET, SENDER]) {
      const marked = render(<PeerMessageCard message={view({ automatic: true })} currentSessionId={currentSessionId} />);
      expect(marked.container.querySelector('[data-peer-automatic]')!.textContent).toBe('Automatic reply');
      cleanup();
      const plain = render(<PeerMessageCard message={view()} currentSessionId={currentSessionId} />);
      expect(plain.container.querySelector('[data-peer-automatic]')).toBeNull();
      cleanup();
    }
    await i18n.changeLanguage('ar');
    const arabic = render(<PeerMessageCard message={view({ automatic: true })} currentSessionId={TARGET} />);
    expect(arabic.container.querySelector('[data-peer-automatic]')!.textContent).toBe('رد تلقائي');
  });

  it('is never styled as the user bubble', () => {
    const { container } = render(<PeerMessageCard message={view()} currentSessionId={TARGET} />);
    const html = container.innerHTML;
    expect(html).toContain('var(--session-peer-rule)');
    expect(html).not.toContain('user-bubble');
    expect(html).not.toContain('var(--primary)');
    expect(html).not.toContain('justify-end');
  });

  it('links the sender session only when the viewer can open it', () => {
    const onOpen = vi.fn();
    const { rerender } = render(<PeerMessageCard message={view()} currentSessionId={TARGET} />);
    expect(screen.queryByRole('button')).toBeNull();
    rerender(<PeerMessageCard message={view()} currentSessionId={TARGET} onOpenSession={onOpen} />);
    fireEvent.click(screen.getByRole('button', { name: 'Open session Build bot' }));
    expect(onOpen).toHaveBeenCalledWith(SENDER);
  });

  it('renders the Arabic label and an RTL body in Arabic', async () => {
    await i18n.changeLanguage('ar');
    const { container } = render(
      <PeerMessageCard message={view({ body: 'أعد تشغيل الاختبارات من فضلك' })} currentSessionId={TARGET} />,
    );
    expect(screen.getByText('رسالة من جلسة أخرى')).toBeTruthy();
    expect(container.querySelector('[data-peer-body]')!.getAttribute('dir')).toBe('rtl');
    expect(container.innerHTML).not.toMatch(/\b(ml|mr|pl|pr|left|right)-/);
  });
});

describe('PeerMessageCard — outbound (sender session)', () => {
  const cases: Array<[PeerMessageState, string | null, string, string | null]> = [
    ['queued', null, 'Queued', null],
    ['deferred_quota', 'deferred_quota', 'Deferred', 'Waiting for usage quota to free up.'],
    ['queued', 'update_maintenance_active', 'Deferred', 'Waiting for server maintenance to finish.'],
    ['delivering', null, 'Delivering', null],
    ['delivered', null, 'Delivered', null],
    ['refused', 'mode_mismatch', 'Refused', 'The two sessions run in different permission modes.'],
    ['failed', 'no_delivery_proof', 'Failed', 'Delivery could not be confirmed.'],
    ['refused', 'some_new_code', 'Refused', 'Reason code: some_new_code'],
  ];

  it.each(cases)('state %s / cause %s shows "%s"', async (state, cause, label, causeText) => {
    await i18n.changeLanguage('en');
    const { container } = render(
      <PeerMessageCard message={view({ state, cause })} currentSessionId={SENDER} targetName="Docs session" />,
    );
    const card = container.querySelector('[data-peer-message="outbound"]')!;
    expect(card.getAttribute('aria-label')).toBe(`Message sent to Docs session: ${label}`);
    // The live status names its card for screen readers (sr-only prefix).
    expect(screen.getByRole('status').textContent).toBe(`Docs session: ${label}`);
    const causeNode = container.querySelector('[data-peer-cause]');
    expect(causeNode?.textContent ?? null).toBe(causeText);
  });

  it('falls back to a neutral target name and prefers the summary as preview', async () => {
    await i18n.changeLanguage('ar');
    render(<PeerMessageCard message={view({ summary: 'ملخص قصير' })} currentSessionId={SENDER} />);
    expect(screen.getByText('جلسة أخرى')).toBeTruthy();
    expect(screen.getByText('ملخص قصير')).toBeTruthy();
    expect(screen.getByRole('status').textContent).toBe('جلسة أخرى: سُلِّمت');
  });
});

describe('peerDisplayState', () => {
  it('folds server states into the display states', () => {
    expect(peerDisplayState({ state: 'queued', cause: null, deliveryPath: null })).toBe('queued');
    expect(peerDisplayState({ state: 'queued', cause: 'repaired_requeue', deliveryPath: null })).toBe('queued');
    expect(peerDisplayState({ state: 'queued', cause: 'released_by_human', deliveryPath: null })).toBe('queued');
    expect(peerDisplayState({ state: 'queued', cause: 'not_started', deliveryPath: null })).toBe('deferred');
    expect(peerDisplayState({ state: 'queued', cause: 'parked_after_stop', deliveryPath: null })).toBe('parked');
    expect(peerDisplayState({ state: 'queued', cause: 'parked_session_closed', deliveryPath: null })).toBe('parked');
    expect(peerDisplayState({ state: 'deferred_quota', cause: 'deferred_quota', deliveryPath: null })).toBe('deferred');
    expect(peerDisplayState({ state: 'delivering', cause: null, deliveryPath: 'resume' })).toBe('delivering');
    expect(peerDisplayState({ state: 'delivering', cause: null, deliveryPath: 'steer' })).toBe('joined');
    expect(peerDisplayState({ state: 'failed', cause: 'turn_threw', deliveryPath: null })).toBe('failed');
  });
});

describe('qa L4: every relay cause a viewer can meet has a label (en and ar)', () => {
  const CAUSES = ['parked_after_stop', 'parked_session_closed', 'parked_expired', 'steer_not_taken', 'wall_clock_cap',
    'mode_mismatch_at_delivery', 'unwritable_at_delivery', 'budget_stop', 'loop_guard', 'target_queue_full',
    'mode_unknown', 'owner_unknown', 'session_busy', 'cross_user', 'delivery_unconfirmed',
    'sender_not_in_project', 'sender_inactive', 'CREDENTIAL_NOT_LINKED', 'shared_writing_unsupported'];
  it.each(['en', 'ar'])('%s', async (lang) => {
    await i18n.changeLanguage(lang);
    for (const cause of CAUSES) {
      const state = cause.startsWith('parked_after') || cause.startsWith('parked_session') ? 'queued'
        : cause === 'budget_stop' || cause === 'wall_clock_cap' ? 'delivered' : 'failed';
      const { container, unmount } = render(
        <PeerMessageCard message={view({ state: state as PeerMessageState, cause })} currentSessionId={SENDER} />,
      );
      const text = container.querySelector('[data-peer-cause]')?.textContent ?? '';
      expect(text, cause).not.toBe('');
      expect(text, cause).not.toMatch(/Reason code|رمز السبب|peerRelay\./u);
      unmount();
    }
  });

  it('a steered row reads "joined the running turn", never "Delivering"', async () => {
    await i18n.changeLanguage('en');
    render(<PeerMessageCard message={view({ state: 'delivering', deliveryPath: 'steer' })} currentSessionId={SENDER} />);
    expect(screen.getAllByText('Joined the running turn').length).toBeGreaterThan(0);
    expect(screen.queryByText('Delivering')).toBeNull();
  });

  it('a row a human released from a park reads as queued, with no cause line', async () => {
    await i18n.changeLanguage('en');
    const { container } = render(
      <PeerMessageCard message={view({ state: 'queued', cause: 'released_by_human' })} currentSessionId={SENDER} />,
    );
    expect(screen.getAllByText('Queued').length).toBeGreaterThan(0);
    expect(container.querySelector('[data-peer-cause]')).toBeNull();
  });
});

describe('B-2002: an undelivered card never reads as an arrived message', () => {
  const PENDING: Array<[PeerMessageState, string | null]> = [
    ['deferred_quota', 'deferred_quota'], ['queued', null], ['queued', 'parked_after_stop'],
    ['queued', 'update_maintenance_active'],
  ];
  const sides: Array<[string, string]> = [['inbound', TARGET], ['outbound', SENDER]];

  it.each(sides)('%s: pending rows are marked "Not delivered yet" and keep their reason', async (side, viewer) => {
    await i18n.changeLanguage('en');
    for (const [state, cause] of PENDING) {
      const { container, unmount } = render(
        <PeerMessageCard message={view({ state, cause })} currentSessionId={viewer} />,
      );
      const card = container.querySelector(`[data-peer-message="${side}"]`)!;
      expect(card.hasAttribute('data-peer-undelivered'), `${state}/${cause}`).toBe(true);
      expect(card.querySelector('[data-peer-undelivered-note]')?.textContent).toBe('Not delivered yet');
      if (state === 'deferred_quota') {
        expect(card.textContent).toContain('Waiting for usage quota to free up.');
      }
      unmount();
    }
  });

  it.each(sides)('%s: a delivered row renders without the marker', (side, viewer) => {
    const { container } = render(<PeerMessageCard message={view()} currentSessionId={viewer} />);
    const card = container.querySelector(`[data-peer-message="${side}"]`)!;
    expect(card.hasAttribute('data-peer-undelivered')).toBe(false);
    expect(card.querySelector('[data-peer-undelivered-note]')).toBeNull();
  });

  it('reads in Arabic on the recipient side', async () => {
    await i18n.changeLanguage('ar');
    const { container } = render(
      <PeerMessageCard message={view({ state: 'deferred_quota', cause: 'deferred_quota' })} currentSessionId={TARGET} />,
    );
    expect(container.querySelector('[data-peer-undelivered-note]')?.textContent).toBe('لم تُسلَّم بعد');
  });
});

describe('B-2333: sender sees a reason and one delay notice after a minute', () => {
  function SenderTimeline() {
    const [message] = usePeerMessagesForSession(SENDER);
    return message ? <PeerMessageCard message={message} currentSessionId={SENDER} targetName="Docs" /> : null;
  }

  it('updates without a new frame, keeps the preview and clears the delay when the turn takes it', async () => {
    await i18n.changeLanguage('en');
    vi.useFakeTimers();
    const pending = view({ state: 'queued', cause: 'wait_busy', summary: 'Please review' });
    const update = (changes: Partial<PeerMessageView>) => act(() => {
      ingestPeerMessageFrame({ type: 'peer-message', version: 1, message: { ...pending, updatedAt: Date.now(), ...changes } });
    });
    const { container } = render(<SenderTimeline />);
    update({});
    const status = screen.getByRole('status');
    const note = () => container.querySelector('[data-peer-undelivered-note]')?.textContent;
    expect(status.textContent).toBe('Docs: Queued');
    expect(screen.getAllByText('The running turn cannot accept the message right now.')).toHaveLength(1);
    act(() => vi.advanceTimersByTime(59_999));
    update({});
    expect(note()).toBe('Not delivered yet');
    act(() => vi.advanceTimersByTime(1));
    expect(note()).toBe('Message delivery is delayed.');
    expect(status.textContent).toContain('Message delivery is delayed.');
    expect(container.querySelector('[data-peer-body]')?.textContent).toBe('Please review');
    const changes = new MutationObserver(() => {});
    changes.observe(status, { childList: true, characterData: true, subtree: true });
    act(() => vi.advanceTimersByTime(120_000));
    update({ cause: 'wait_ready' });
    expect(changes.takeRecords()).toHaveLength(0);
    changes.disconnect();
    update({ state: 'delivering', deliveryPath: 'steer' });
    expect(status.textContent).toBe('Docs: Joined the running turn');
    expect(note()).toBeUndefined();
    update({ state: 'delivered' });
    expect(status.textContent).toBe('Docs: Delivered');
    expect(container.querySelector('[data-peer-cause]')).toBeNull();
  });

  it.each(['en', 'ar'])('localizes all waiting reasons in %s, including old messages on reopen', async lang => {
    await i18n.changeLanguage(lang);
    const delayed = lang === 'ar' ? 'تأخّر تسليم الرسالة.' : 'Message delivery is delayed.';
    for (const cause of ['wait_busy', 'wait_ready', 'wait_account', 'wait_unavailable', null]) {
      const message = view({ state: 'queued', cause, createdAt: Date.now() - 60_001 });
      const { container, unmount } = render(<PeerMessageCard message={message} currentSessionId={SENDER} />);
      expect(container.querySelector('[data-peer-undelivered-note]')?.textContent).toBe(delayed);
      expect(container.querySelector('[data-peer-state="queued"]')).toBeTruthy();
      const reasons = container.querySelectorAll('[data-peer-cause]');
      expect(reasons).toHaveLength(1);
      expect(reasons[0].textContent).toMatch(lang === 'ar' ? /[ء-ي]/u : /[A-Za-z]/u);
      expect(reasons[0].textContent).not.toMatch(/wait_|رمز السبب|Reason code|peerRelay/);
      unmount();
    }
  });

  it.each(['released_by_human', 'repaired_requeue'])('hides stale queue metadata %s on resume and delivery', cause => {
    for (const state of ['delivering', 'delivered'] as const) {
      const message = view({ state, deliveryPath: 'resume', cause });
      const { container, unmount } = render(<PeerMessageCard message={message} currentSessionId={SENDER} />);
      expect(container.querySelector('[data-peer-cause]')).toBeNull();
      expect(container.querySelector('[data-peer-undelivered-note]')).toBeNull();
      unmount();
    }
  });

  it('cancels the deadline when delivered early, switched to inbound or unmounted', () => {
    vi.useFakeTimers();
    const message = view({ state: 'queued', cause: 'wait_unavailable' });
    const card = (viewer: string, state: PeerMessageState = 'queued') =>
      <PeerMessageCard message={{ ...message, state }} currentSessionId={viewer} />;
    const { rerender, unmount } = render(card(SENDER));
    expect(vi.getTimerCount()).toBe(1);
    rerender(card(SENDER, 'delivered'));
    expect(vi.getTimerCount()).toBe(0);
    rerender(card(TARGET));
    expect(vi.getTimerCount()).toBe(0);
    act(() => vi.advanceTimersByTime(60_000));
    expect(screen.getByText('Not delivered yet')).toBeTruthy();
    rerender(<PeerMessageCard message={view({ id: 'next', state: 'deferred_quota' })} currentSessionId={SENDER} />);
    expect(vi.getTimerCount()).toBe(1);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
});
