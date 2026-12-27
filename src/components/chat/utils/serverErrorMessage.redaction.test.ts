/**
 * T-2273: a Claude chat that was not started because secrets would reach the model says so in the
 * member's language, and a member whose own setting caused it is told which setting to remove.
 *
 * RUNNER: vitest.
 */
import { describe, expect, it } from 'vitest';

import ar from '../../../i18n/locales/ar/chat.json';
import en from '../../../i18n/locales/en/chat.json';
import type { NormalizedMessage } from '../../../stores/useSessionStore';
import { normalizedToChatMessages } from '../hooks/useChatMessages';

import { resolveServerErrorMessage, serverErrorKey } from './serverErrorMessage';

const lookup = (locale: unknown, key: string) =>
  key.split('.').reduce<unknown>((node, part) => (node as Record<string, unknown> | undefined)?.[part], locale) as string | undefined;
const say = (locale: unknown, frame: Record<string, unknown>) =>
  resolveServerErrorMessage(frame, (key) => lookup(locale, key) ?? key);

const CODE = 'claude_redaction_unavailable';
const broken = { kind: 'error', code: CODE, content: 'server text' };
const ownSetting = { ...broken, reason: 'hooks_disabled' };

describe('T-2273: Claude was not started because secrets would not be hidden', () => {
  it('says exactly what happened and who can fix it, with no code or server text beside it', () => {
    expect(say(ar, broken)).toBe('لم يبدأ Claude ولم يُرسَل شيء: الفحص الذي يُخفي الأسرار عن النموذج لا يعمل هنا. أبلغ مالك الخادم.');
    expect(say(en, broken)).toBe('Claude was not started and nothing was sent: the check that hides secrets from the model does not work here. Tell the server owner.');
  });

  it('names the setting to a member whose own settings turned the check off, and does not send them to the owner', () => {
    for (const locale of [ar, en]) {
      expect(say(locale, ownSetting)).toContain('disableAllHooks');
      expect(say(locale, ownSetting)).toContain('settings.json');
    }
    expect(say(en, ownSetting)).toMatch(/nothing was sent/);
    expect(say(ar, ownSetting)).toMatch(/لم يُرسَل شيء/);
    expect(say(en, ownSetting)).not.toMatch(/owner/);
    expect(say(ar, ownSetting)).not.toMatch(/مالك/);
  });

  it('names `env` and HOME when a value there hides the list of secrets from the check', () => {
    const own = { ...broken, reason: 'settings_env' };
    for (const locale of [ar, en]) expect(say(locale, own)).toMatch(/env.*HOME.*settings\.json/);
    expect(say(en, own)).toMatch(/nothing was sent/);
    expect(say(ar, own)).toMatch(/لم يُرسَل شيء/);
    expect(say(en, own)).not.toMatch(/owner/);
  });

  it('explains the missing Windows protection confirmation in the current language', () => {
    const frame = { ...broken, reason: 'hooks_unconfirmed' };
    expect(say(ar, frame)).toBe('لم تُرسل رسالتك. لم يؤكّد Claude Code على ويندوز تفعيل فحوص الحماية. حدّثه ثم أعد المحاولة.');
    expect(say(en, frame)).toBe('Your message was not sent. Claude Code on Windows did not confirm the protection checks. Update it and try again.');
  });

  it('tells the member to install a Claude Code that is not there, not to update it', () => {
    const missing = { ...broken, reason: 'claude_not_found' };
    expect(say(en, missing)).toMatch(/nothing was sent.*not found.*Install/);
    expect(say(ar, missing)).toMatch(/لم يُرسَل شيء.*ثبّت/);
    expect(say(en, missing)).not.toMatch(/Update/);
  });

  it('does not say that nothing was sent when Claude had started without its check', () => {
    const stopped = { ...broken, reason: 'callbacks_not_run' };
    expect(say(en, stopped)).toMatch(/was stopped.*message was sent.*Update/);
    expect(say(ar, stopped)).toMatch(/أُوقف Claude.*أُرسلت رسالتك.*حدّث/);
    expect(say(en, stopped)).not.toMatch(/not started|nothing was sent/);
  });

  it('a reloaded chat row keeps the cause', () => {
    const [row] = normalizedToChatMessages([{ id: 'e1', sessionId: 's1', timestamp: '2026-12-23T00:00:00.000Z',
      provider: 'claude', ...ownSetting } as unknown as NormalizedMessage]);
    expect(say(en, row.serverError as Record<string, unknown>)).toContain('disableAllHooks');
  });

  it('only that refusal reads its cause from the detail', () => {
    expect(serverErrorKey(CODE, 'hooks_disabled')).toBe('serverError.claude_redaction_hooks_disabled');
    expect(serverErrorKey(CODE, null)).toBe('serverError.claude_redaction_unavailable');
    expect(serverErrorKey('spawn_failed', 'hooks_disabled')).toBe('serverError.spawn_failed');
    expect(serverErrorKey('no_such_code', null)).toBeNull();
  });
});
