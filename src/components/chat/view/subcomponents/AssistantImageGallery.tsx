import { useCallback, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';

import { GalleryContext } from './assistantImageGalleryContext';
import type { GalleryPicture } from './assistantImageGalleryContext';
import ImageLightbox from './ImageLightbox';
import { directionOf } from './lightboxNav';
import type { GalleryDir, Step } from './lightboxNav';

/**
 * T-2170 — a run of consecutive ```` ```image ```` fences shown as one grid,
 * with ONE lightbox that steps through every picture of the grid.
 *
 * Each tile fetches its own picture (authenticated blob) and registers the
 * resolved URL here; the lightbox walks only the pictures that loaded, in
 * document order, so a failed tile is skipped instead of opening blank.
 */

const GRID_CLASS = 'not-prose my-3 grid items-start gap-x-3 gap-y-4 '
  + 'grid-cols-[repeat(auto-fill,minmax(min(100%,13rem),1fr))]';

function useGalleryState() {
  const [pictures, setPictures] = useState<Record<number, GalleryPicture>>({});
  const [openIndex, setOpenIndex] = useState<number | null>(null);
  const register = useCallback((index: number, picture: GalleryPicture | null) => {
    setPictures((prev) => {
      if (picture === null) {
        if (!(index in prev)) return prev;
        const rest = { ...prev };
        delete rest[index];
        return rest;
      }
      const same = prev[index];
      if (same && same.src === picture.src && same.caption === picture.caption) return prev;
      return { ...prev, [index]: picture };
    });
  }, []);
  const order = useMemo(() => Object.keys(pictures).map(Number).sort((a, b) => a - b), [pictures]);
  return { pictures, order, openIndex, setOpenIndex, register };
}

/** Rendered for the `nassaj-image-gallery` element produced by rehypeImageGallery. */
const AssistantImageGallery = ({ children }: { children?: ReactNode }) => {
  const rootRef = useRef<HTMLDivElement>(null);
  const [dir, setDir] = useState<GalleryDir>('ltr');
  const { pictures, order, openIndex, setOpenIndex, register } = useGalleryState();
  const open = useCallback((index: number) => {
    setDir(directionOf(rootRef.current));
    setOpenIndex(index);
  }, [setOpenIndex]);
  const api = useMemo(() => ({ register, open }), [register, open]);

  const position = openIndex === null ? -1 : order.indexOf(openIndex);
  const current = position >= 0 ? pictures[openIndex!] : null;
  const onStep = useCallback((step: Step) => {
    const target = order[position + step];
    if (target !== undefined) setOpenIndex(target);
  }, [order, position, setOpenIndex]);

  return (
    <GalleryContext.Provider value={api}>
      <div ref={rootRef} data-image-gallery="true" className={GRID_CLASS}>{children}</div>
      {current && (
        <ImageLightbox
          src={current.src}
          alt={current.caption || current.alt}
          onClose={() => setOpenIndex(null)}
          nav={{ index: position, total: order.length, dir, caption: current.caption, onStep }}
        />
      )}
    </GalleryContext.Provider>
  );
};

export default AssistantImageGallery;
