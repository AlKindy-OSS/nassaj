import { createContext, useContext, useMemo } from 'react';

/** T-2170 — wiring between a gallery (AssistantImageGallery) and its tiles. */

export interface GalleryPicture {
  src: string;
  alt: string;
  caption: string;
}

interface GalleryApi {
  register: (index: number, picture: GalleryPicture | null) => void;
  open: (index: number) => void;
}

export const GalleryContext = createContext<GalleryApi | null>(null);
/** Position of the fence inside its gallery, set by the `<pre>` the fence came from. */
export const GalleryIndexContext = createContext<number | null>(null);

/** Tile wiring for an image inside a gallery, or null outside one. */
export function useGalleryTile(): (GalleryApi & { index: number }) | null {
  const api = useContext(GalleryContext);
  const index = useContext(GalleryIndexContext);
  return useMemo(() => (api && index !== null ? { ...api, index } : null), [api, index]);
}
