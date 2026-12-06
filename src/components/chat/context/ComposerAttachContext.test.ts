import { describe, expect, it } from 'vitest';

import { MAX_ATTACHED_IMAGES, MAX_IMAGE_BYTES, attachOutcomeFor } from './ComposerAttachContext';

const imageOf = (bytes: number) => new File([new Uint8Array(bytes)], 'a.png', { type: 'image/png' });

describe('attachOutcomeFor', () => {
  it('accepts an image under the size limit while there is room', () => {
    expect(attachOutcomeFor(imageOf(10), 0)).toBe('attached');
    expect(attachOutcomeFor(imageOf(10), MAX_ATTACHED_IMAGES - 1)).toBe('attached');
  });

  it('refuses an image over the size limit', () => {
    expect(attachOutcomeFor(imageOf(MAX_IMAGE_BYTES + 1), 0)).toBe('too-large');
  });

  it('refuses when the composer already holds the maximum number of images', () => {
    expect(MAX_ATTACHED_IMAGES).toBe(15);
    expect(attachOutcomeFor(imageOf(10), MAX_ATTACHED_IMAGES)).toBe('limit');
  });
});
