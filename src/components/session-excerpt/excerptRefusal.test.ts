import { describe, expect, it, vi } from 'vitest';

import { SESSION_EXCERPT_REFUSAL_CODES } from '../../../shared/session-excerpt.contract';

import { excerptRefusalMessage, handleExcerptRefusal, type ExcerptRefusalDeps } from './excerptRefusal';

const tKey = ((key: string) => key) as unknown as Parameters<typeof excerptRefusalMessage>[0];

function deps(over: Partial<ExcerptRefusalDeps> = {}) {
  const calls = { restored: [] as string[], errors: [] as string[], removed: [] as string[], cleared: [] as string[] };
  const value: ExcerptRefusalDeps = {
    isOwnSend: () => true,
    outboxSessionId: () => 's1',
    viewSessionId: 's1',
    withdrawOptimistic: () => 'راجع 0f3c2a1e-9b7d-4c55-8e21-6a4d9f0b1c2d',
    outboxText: () => null,
    removeOutbox: (id) => { calls.removed.push(id); },
    restoreToComposer: (text) => { calls.restored.push(text); },
    showError: (code) => { calls.errors.push(code); },
    clearRunState: (sid) => { calls.cleared.push(sid); },
    ...over,
  };
  return { value, calls };
}

const frame = (code: string) => ({ kind: 'complete', success: false, notStarted: true, code, clientMsgId: 'cmid_1', sessionId: 's1' });

describe('a send refused because of a pasted session', () => {
  it('keeps the typed text in the composer and says why, in plain words', () => {
    const { value, calls } = deps();
    expect(handleExcerptRefusal(frame('excerpt_access_revoked'), value)).toBe(true);
    expect(calls.restored).toEqual(['راجع 0f3c2a1e-9b7d-4c55-8e21-6a4d9f0b1c2d']);
    expect(calls.errors).toEqual(['excerpt_access_revoked']);
    expect(calls.removed).toEqual(['cmid_1']);
    expect(calls.cleared).toEqual(['s1']);
  });

  it('handles every excerpt refusal code and has a sentence for each', () => {
    for (const code of SESSION_EXCERPT_REFUSAL_CODES) {
      const { value } = deps();
      expect(handleExcerptRefusal(frame(code), value)).toBe(true);
      expect(excerptRefusalMessage(tKey, code)).toBe(`sessionExcerpt.refusal.${code}`);
    }
  });

  it('leaves other refusals to their own handlers', () => {
    const { value } = deps();
    expect(handleExcerptRefusal(frame('session_busy'), value)).toBe(false);
    expect(handleExcerptRefusal({ ...frame('excerpt_unavailable'), notStarted: false }, value)).toBe(false);
  });

  it('does nothing visible for another member’s refused send', () => {
    const restore = vi.fn();
    const { value } = deps({ isOwnSend: () => false, restoreToComposer: restore });
    expect(handleExcerptRefusal(frame('excerpt_unavailable'), value)).toBe(true);
    expect(restore).not.toHaveBeenCalled();
  });

  it('falls back to a generic sentence for an unknown code', () => {
    expect(excerptRefusalMessage(tKey, 'something_new')).toBe('sessionExcerpt.refusal.generic');
  });
});
