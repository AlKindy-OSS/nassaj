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

/** `too-large` = the file exceeds the composer's per-image limit and was not added. */
export type AttachOutcome = 'attached' | 'too-large';

export interface ComposerAttach {
  attachImage: (file: File) => AttachOutcome;
}

export const ComposerAttachContext = createContext<ComposerAttach | null>(null);

/** The composer bridge, or null outside a chat composer. */
export function useComposerAttach(): ComposerAttach | null {
  return useContext(ComposerAttachContext);
}
