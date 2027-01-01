import { describe, expect, it } from 'vitest';

import en from '../../../../i18n/locales/en/chat.json';
import ar from '../../../../i18n/locales/ar/chat.json';

import { noticeText } from './noticeText';

const t = ((key: string) => `t:${key}`) as never;

describe('noticeText: redaction hook drift (T-1801 M6, qa T5)', () => {
  it('translates the drift notice instead of showing the server text', () => {
    expect(noticeText({ noticeCode: 'redaction_hook_drift', content: 'server text' }, t)).toBe('t:chatNotice.redactionHookDrift');
  });

  it('has an English and an Arabic text', () => {
    expect(en.chatNotice.redactionHookDrift).toMatch(/owner/);
    expect(ar.chatNotice.redactionHookDrift).toMatch(/المالك/);
  });

  it('T-2273: each reason a chat started with a warning has its own text; an unknown one keeps the general text', () => {
    const say = (noticeReason?: string) => noticeText({ noticeCode: 'redaction_hook_drift', noticeReason, content: 'server text' }, t);
    for (const reason of ['unprotected', 'busy', 'stale', 'foreign_hook', 'codex_transport']) {
      expect(say(reason)).toBe(`t:chatNotice.redactionStart.${reason}`);
    }
    expect(say('something_new')).toBe('t:chatNotice.redactionHookDrift');
  });

  it('T-2273: the texts say that the chat started, and unprotected transports that secrets may reach the model', () => {
    const [enTexts, arTexts] = [en.chatNotice.redactionStart, ar.chatNotice.redactionStart];
    expect(Object.keys(enTexts).sort()).toEqual(['busy', 'codex_transport', 'foreign_hook', 'stale', 'unprotected']);
    expect(Object.keys(arTexts)).toEqual(Object.keys(enTexts));
    for (const text of Object.values(enTexts)) expect(text).toMatch(/^The chat started, but/);
    for (const text of Object.values(arTexts)) expect(text).toMatch(/^بدأت المحادثة، لكن/);
    expect(enTexts.unprotected).toMatch(/secrets may reach the model/);
    expect(enTexts.codex_transport).toMatch(/Codex SDK/);
    expect(arTexts.codex_transport).toMatch(/قد تصل الأسرار إلى النموذج/);
    expect(arTexts.unprotected).toMatch(/قد تصل الأسرار إلى النموذج/);
    expect(enTexts.busy).not.toMatch(/may reach the model/);
  });
});

describe('noticeText: a wake-up dropped by a grant expiry (ADR-248, owner decision 2026-12-09)', () => {
  const LOCALES = ['ar', 'de', 'en', 'it', 'ja', 'ko', 'ru', 'tr', 'zh-CN'];

  it('translates the grant_expired close instead of showing the server text', () => {
    expect(noticeText({ noticeCode: 'scheduled_wakeup_closed', noticeReason: 'grant_expired', content: 'server text' }, t))
      .toBe('t:chatNotice.wakeupClosed.grant_expired');
  });

  it('says, in Arabic and English, that the follow-up was cancelled and can be sent again', () => {
    expect(en.chatNotice.wakeupClosed.grant_expired).toMatch(/cancelled/);
    expect(en.chatNotice.wakeupClosed.grant_expired).toMatch(/again/);
    expect(ar.chatNotice.wakeupClosed.grant_expired).toMatch(/أُلغيت/);
    expect(ar.chatNotice.wakeupClosed.grant_expired).toMatch(/مجدداً/);
  });

  it('every locale that has wake-up notices has this one', async () => {
    for (const locale of LOCALES) {
      const chat = (await import(`../../../../i18n/locales/${locale}/chat.json`)).default;
      expect(typeof chat.chatNotice.wakeupClosed.grant_expired, locale).toBe('string');
    }
  });
});

describe('noticeText: a background-task wait ended by a restart (B-1132)', () => {
  it('translates the proven-idle close instead of showing the server text', () => {
    expect(noticeText({ noticeCode: 'background_hold_closed', noticeReason: 'drain_proven_idle', content: 'server text' }, t))
      .toBe('t:chatNotice.backgroundHoldClosed.drain_proven_idle');
  });

  it('shows the server text for a reason it does not know', () => {
    expect(noticeText({ noticeCode: 'background_hold_closed', noticeReason: 'other', content: 'server text' }, t))
      .toBe('server text');
  });

  it('has an English and an Arabic text', () => {
    expect(en.chatNotice.backgroundHoldClosed.drain_proven_idle).toMatch(/restart/);
    expect(ar.chatNotice.backgroundHoldClosed.drain_proven_idle).toMatch(/إعادة تشغيل/);
  });
});

describe('noticeText: a shared writer\'s turn saved to a private copy (ADR-269)', () => {
  it('translates the link-replaced notice instead of showing the server text', () => {
    expect(noticeText({ noticeCode: 'shared_write_link_replaced', content: 'server text' }, t))
      .toBe('t:chatNotice.sharedWriteLinkReplaced');
  });

  it('tells the writer, in Arabic and English, that the turn was not saved and nothing was deleted', () => {
    expect(en.chatNotice.sharedWriteLinkReplaced).toMatch(/wasn't saved/);
    expect(en.chatNotice.sharedWriteLinkReplaced).toMatch(/nothing was deleted/);
    expect(ar.chatNotice.sharedWriteLinkReplaced).toMatch(/لم تُحفظ/);
    expect(ar.chatNotice.sharedWriteLinkReplaced).toMatch(/لم يُحذف/);
  });
});

it('translates a peer time limit only for the known reason (B-2321)', () => {
  const notice = { noticeCode: 'peer_time_limit', content: 'server text' };
  expect(noticeText({ ...notice, noticeReason: 'wall_clock_cap' }, t)).toBe('t:chatNotice.peerTimeLimit');
  expect(noticeText({ ...notice, noticeReason: 'other' }, t)).toBe(notice.content);
});
