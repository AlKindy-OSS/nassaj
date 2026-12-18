/**
 * B-2019: the composer attachment hint states what the server really forwards.
 *  - Codex: images become `local_image` inputs (server/openai-codex.js prepareCodexInput);
 *    non-image files are not dispatched for Codex (useChatComposerState codex branch).
 *  - OpenCode: images and files both go out as `opencode run --file`
 *    (server/opencode-cli.js prepareOpenCodeAttachments).
 */
import { describe, expect, it } from 'vitest';

import ar from '../../../i18n/locales/ar/chat.json';
import en from '../../../i18n/locales/en/chat.json';
import { attachmentHintKey, getProviderCapabilities } from './providerCapabilities';

describe('B-2019 composer attachment capability', () => {
  it.each([
    ['claude', true, true, 'input.attachFilesAndImages'],
    ['opencode', true, true, 'input.attachFilesAndImages'],
    ['codex', true, false, 'input.imagesOnlyAttachmentHint'],
    ['dsh', false, false, 'input.attachmentsUnsupportedHint'],
    ['glm', false, false, 'input.attachmentsUnsupportedHint'],
    ['deepseek', false, false, 'input.attachmentsUnsupportedHint'],
    ['antigravity', false, false, 'input.attachmentsUnsupportedHint'],
    ['some-future-provider', false, false, 'input.attachmentsUnsupportedHint'],
  ] as const)('%s: images=%s files=%s → %s', (provider, images, files, key) => {
    const caps = getProviderCapabilities(provider);
    expect(caps.command.supportsImages).toBe(images);
    expect(caps.command.supportsFiles).toBe(files);
    expect(attachmentHintKey(caps)).toBe(key);
  });

  it.each([['ar', ar], ['en', en]] as const)('every hint key has %s text and none says "Claude only"', (_n, locale) => {
    for (const key of ['attachFilesAndImages', 'imagesOnlyAttachmentHint', 'attachmentsUnsupportedHint'] as const) {
      const text = (locale.input as unknown as Record<string, unknown>)[key];
      expect(typeof text).toBe('string');
      expect(text).not.toMatch(/Claude/);
    }
    expect((locale.input as unknown as Record<string, unknown>).nonClaudeAttachmentHint).toBeUndefined();
  });
});
