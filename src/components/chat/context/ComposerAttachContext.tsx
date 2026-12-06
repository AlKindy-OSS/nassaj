import { createContext, useContext } from 'react';

/**
 * ComposerAttachContext — lets an image viewer hand an edited picture to the
 * chat composer without prop drilling through messages and markdown.
 *
 * It holds no state of its own: ChatInterface supplies a function that feeds
 * the file into the composer's existing paste/drop path (`handleImageFiles`).
 * The default `null` means no composer is reachable, so callers hide Attach.
 */

/** Per-image size limit of the composer (the paste/drop validation uses it too). */
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

/** Images one message may carry; matches the server's `upload.array('images', 15)`. */
export const MAX_ATTACHED_IMAGES = 15;

/**
 * `too-large` = the file exceeds the per-image limit; `limit` = the composer
 * already holds MAX_ATTACHED_IMAGES. In both cases nothing was added.
 */
export type AttachOutcome = 'attached' | 'too-large' | 'limit';

/** Whether `file` may join a composer that already holds `attachedCount` images. */
export function attachOutcomeFor(file: File, attachedCount: number): AttachOutcome {
  if (file.size > MAX_IMAGE_BYTES) return 'too-large';
  if (attachedCount >= MAX_ATTACHED_IMAGES) return 'limit';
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
