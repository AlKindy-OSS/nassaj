/**
 * B-1880 / ADR-241 D10: preview reading, the UI-language phrase and the
 * localized message for each hard-delete error code.
 */
import type { TFunction } from 'i18next';
import { describe, expect, it } from 'vitest';

import {
  HARD_DELETE_ERROR_CODES,
  hardDeleteErrorMessage,
  isRetryableDeleteCode,
  phraseForLanguage,
  readDeletePreview,
} from './hardDelete';

const t = ((key: string, options?: { ns?: string }) => `${options?.ns ?? ''}:${key}`) as unknown as TFunction;

function response(body: unknown, status = 200): Response {
  return { ok: status < 400, status, json: async () => body } as Response;
}

describe('readDeletePreview', () => {
  it('reads the enveloped preview', async () => {
    const preview = {
      confirmPhrase: 'alpha',
      counts: { sessions: 2, teamMessages: 1, peerMessages: 0, scheduled: 3 },
      filesKept: true,
    };
    await expect(readDeletePreview(response({ success: true, data: preview }))).resolves.toEqual({ preview });
  });

  it('defaults missing counts to zero and rejects a missing phrase', async () => {
    await expect(readDeletePreview(response({ success: true, data: { confirmPhrase: 'x' } })))
      .resolves.toEqual({ preview: {
        confirmPhrase: 'x', counts: { sessions: 0, teamMessages: 0, peerMessages: 0, scheduled: 0 }, filesKept: true,
      } });
    await expect(readDeletePreview(response({ success: true, data: {} })))
      .resolves.toEqual({ error: { status: 200, code: null, message: null } });
  });

  it('returns the error code and message of a refusal', async () => {
    await expect(readDeletePreview(response({
      success: false, error: { code: 'DELETION_UNAVAILABLE', message: 'later' },
    }, 503))).resolves.toEqual({ error: { status: 503, code: 'DELETION_UNAVAILABLE', message: 'later' } });
  });
});

describe('phraseForLanguage', () => {
  it('picks Arabic for an Arabic UI and English otherwise', () => {
    const phrases = { en: 'delete 2 conversations', ar: 'احذف 2 محادثة' };
    expect(phraseForLanguage(phrases, 'ar')).toBe('احذف 2 محادثة');
    expect(phraseForLanguage(phrases, 'ar-SA')).toBe('احذف 2 محادثة');
    expect(phraseForLanguage(phrases, 'en')).toBe('delete 2 conversations');
    expect(phraseForLanguage(phrases, undefined)).toBe('delete 2 conversations');
  });
});

describe('hardDeleteErrorMessage', () => {
  it.each(HARD_DELETE_ERROR_CODES)('maps %s to its own common-namespace message', (code) => {
    expect(hardDeleteErrorMessage(t, code)).toBe(`common:hardDelete.errors.${code}`);
  });

  it('returns null for codes it does not own', () => {
    expect(hardDeleteErrorMessage(t, 'SESSION_NOT_FOUND')).toBeNull();
    expect(hardDeleteErrorMessage(t, null)).toBeNull();
  });

  it('treats only the two retry codes as retryable', () => {
    expect(isRetryableDeleteCode('TRANSCRIPT_REMOVAL_RETRY')).toBe(true);
    expect(isRetryableDeleteCode('OPENCODE_DELETE_RETRY')).toBe(true);
    expect(isRetryableDeleteCode('SESSION_BUSY')).toBe(false);
  });
});
