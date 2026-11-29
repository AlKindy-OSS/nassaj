import { useCallback, useEffect, useRef, useState } from 'react';

import { sourceFileName } from '../../utils/imageStrokes';

/** A picture ready for editing: its bytes plus a same-origin blob: URL. */
export interface EditableImage {
  file: File;
  url: string;
}

export type EditMode = 'crop' | 'draw';

export type EditPhase =
  | { kind: 'idle' }
  | { kind: 'loading'; mode: EditMode }
  | { kind: 'error' }
  | { kind: 'crop' | 'draw'; source: EditableImage }
  | { kind: 'result'; result: EditableImage };

/**
 * Fetch the lightbox source (blob:, data: or our own http URL) into a fresh
 * blob: URL. Drawing an image loaded this way never taints the canvas.
 */
export async function loadEditableImage(src: string, name: string): Promise<EditableImage> {
  const response = await fetch(src);
  if (!response.ok) throw new Error(`Image fetch failed: HTTP ${response.status}`);
  const blob = await response.blob();
  if (!blob.type.startsWith('image/')) throw new Error(`Not an image: ${blob.type || 'unknown type'}`);
  const file = new File([blob], name, { type: blob.type });
  return { file, url: URL.createObjectURL(file) };
}

function urlsOf(phase: EditPhase): string[] {
  if (phase.kind === 'crop' || phase.kind === 'draw') return [phase.source.url];
  if (phase.kind === 'result') return [phase.result.url];
  return [];
}

/**
 * Editing state for one lightbox: load → crop/draw → result. Every blob: URL
 * it creates is revoked when the phase moves on or the lightbox unmounts.
 */
export function useImageEditSession(src: string, alt: string | undefined) {
  const [phase, setPhase] = useState<EditPhase>({ kind: 'idle' });
  const requestRef = useRef(0);

  useEffect(() => {
    const urls = urlsOf(phase);
    return () => urls.forEach((url) => URL.revokeObjectURL(url));
  }, [phase]);

  const start = useCallback((mode: EditMode) => {
    const request = ++requestRef.current;
    setPhase({ kind: 'loading', mode });
    loadEditableImage(src, sourceFileName(alt))
      .then((source) => {
        if (request === requestRef.current) setPhase({ kind: mode, source });
        else URL.revokeObjectURL(source.url);
      })
      .catch((error: unknown) => {
        console.error('[ImageLightbox] could not load the image for editing:', error);
        if (request === requestRef.current) setPhase({ kind: 'error' });
      });
  }, [src, alt]);

  const finish = useCallback((file: File) => {
    requestRef.current += 1;
    setPhase({ kind: 'result', result: { file, url: URL.createObjectURL(file) } });
  }, []);

  const cancel = useCallback(() => {
    requestRef.current += 1;
    setPhase({ kind: 'idle' });
  }, []);

  return { phase, start, finish, cancel };
}
