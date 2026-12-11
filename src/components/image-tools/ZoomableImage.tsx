import type { CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';

import ImageZoomControls from '../chat/view/subcomponents/ImageZoomControls';
import { useLightboxZoom } from '../chat/view/subcomponents/useLightboxZoom';

type ZoomableImageProps = {
  src: string;
  alt: string;
  /** Sizes the viewing area; it must have a definite height (e.g. flex-1 or h-[60vh]). */
  className?: string;
};

/** Native one-finger pan; the two-finger pinch is handled by the zoom hook. */
const PAN_TOUCH: CSSProperties = { touchAction: 'pan-x pan-y' };

/**
 * A file image inside a bounded area, zoomable and pannable with the chat
 * lightbox's own controller: the toolbar, ctrl/⌘ + wheel, pinch, double-click
 * and drag-to-pan. A very tall screenshot opens at the area's width and scrolls.
 */
export default function ZoomableImage({ src, alt, className = '' }: ZoomableImageProps) {
  const { t } = useTranslation('chat');
  const zoom = useLightboxZoom();
  const { overlayRef, scrollerRef, imgRef, view, zoomBy, resetZoom } = zoom;

  return (
    <div ref={overlayRef} style={PAN_TOUCH} className={`relative select-none overflow-hidden ${className}`}>
      {/* Physical (LTR) scroll axes keep the focal-point math direction-free. */}
      <div
        ref={scrollerRef}
        dir="ltr"
        tabIndex={0}
        style={PAN_TOUCH}
        className="absolute inset-0 flex overflow-auto overscroll-contain focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <img
          ref={imgRef}
          src={src}
          alt={alt}
          draggable={false}
          onLoad={zoom.handleImageLoad}
          onDoubleClick={zoom.handleDoubleClick}
          style={view.ready ? { width: view.width } : undefined}
          className={view.ready
            ? 'm-auto block h-auto max-w-none flex-none'
            : 'm-auto block max-h-full max-w-full flex-none object-contain'}
        />
      </div>
      <div
        role="toolbar"
        aria-label={t('images.toolbar')}
        className="absolute inset-x-3 bottom-3 mx-auto flex w-fit items-center gap-1 rounded-full bg-black/70 p-1 text-white shadow-lg"
      >
        <ImageZoomControls view={view} zoomBy={zoomBy} reset={resetZoom} />
      </div>
    </div>
  );
}
