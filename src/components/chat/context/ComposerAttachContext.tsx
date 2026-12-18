import { createContext, useContext } from 'react';

import { DEFAULT_IMAGE_LIMITS, getImageLimits } from '../../../utils/storagePolicy';

/**
 * ComposerAttachContext — lets an image viewer hand an edited picture to the
 * chat composer without prop drilling through messages and markdown.
 *
 * It holds no state of its own: ChatInterface supplies a function that feeds
 * the file into the composer's existing paste/drop path (`handleImageFiles`).
 * The default `null` means no composer is reachable, so callers hide Attach.
 */

/** Per-image size limit of the composer (the paste/drop validation uses it too). */
export const MAX_IMAGE_BYTES = DEFAULT_IMAGE_LIMITS.maxMb * 1024 * 1024;

/** Default number of images before the owner policy loads. */
export const MAX_ATTACHED_IMAGES = DEFAULT_IMAGE_LIMITS.maxCount;

/**
 * `too-large` = the file exceeds the per-image limit; `limit` = the composer
 * already holds the maximum number of images. In both cases nothing was added.
 */
export type AttachOutcome = 'attached' | 'too-large' | 'limit';

/** Whether `file` may join a composer that already holds `attachedCount` images. */
export function attachOutcomeFor(file: File, attachedCount: number): AttachOutcome {
  const limits = getImageLimits();
  if (file.size > limits.maxMb * 1024 * 1024) return 'too-large';
  if (attachedCount >= limits.maxCount) return 'limit';
  return 'attached';
}

export interface ComposerAttach {
  attachImage: (file: File) => AttachOutcome;
}

export const ComposerAttachContext = createContext<ComposerAttach | null>(null);

/** The composer bridge, or null outside a chat composer. */
export function useComposerAttach(): ComposerAttach | null {
  return useContext(ComposerAttachContext);
}
