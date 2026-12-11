import { useTranslation } from 'react-i18next';
import { Maximize2, ZoomIn, ZoomOut } from 'lucide-react';

import { isSameWidth } from './lightboxZoomMath';
import { ZOOM_STEP } from './useLightboxZoom';
import type { ZoomView } from './useLightboxZoom';

/** Round toolbar button on the dark zoom pill (lightbox and file previews). */
export const ZOOM_CONTROL_CLASS = 'rounded-full p-2 text-white transition-colors hover:bg-white/15 '
  + 'focus:outline-none focus-visible:ring-2 focus-visible:ring-white disabled:cursor-not-allowed disabled:opacity-40 '
  + 'aria-disabled:cursor-not-allowed aria-disabled:opacity-40';

/** Same tolerance the toolbar has always used to disable a step at a limit. */
const LIMIT_TOLERANCE_PX = 0.5;

function zoomPercent(view: ZoomView): string {
  return view.ready ? `${Math.round((view.width / view.natural.width) * 100)}%` : '—';
}

interface ImageZoomControlsProps {
  view: ZoomView;
  zoomBy: (factor: number) => void;
  reset: () => void;
}

/**
 * Zoom out, the live zoom percentage, zoom in and fit — the one zoom control
 * set shared by the chat lightbox and the file image previews.
 */
const ImageZoomControls = ({ view, zoomBy, reset }: ImageZoomControlsProps) => {
  const { t } = useTranslation('chat');
  return (
    <>
      <button type="button" className={ZOOM_CONTROL_CLASS} aria-label={t('images.zoomOut')}
        disabled={!view.ready || view.width <= view.min + LIMIT_TOLERANCE_PX} onClick={() => zoomBy(1 / ZOOM_STEP)}>
        <ZoomOut className="h-5 w-5" aria-hidden="true" />
      </button>
      <span aria-live="polite" className="min-w-14 text-center text-sm tabular-nums">
        <bdi>{zoomPercent(view)}</bdi>
      </span>
      <button type="button" className={ZOOM_CONTROL_CLASS} aria-label={t('images.zoomIn')}
        disabled={!view.ready || view.width >= view.max - LIMIT_TOLERANCE_PX} onClick={() => zoomBy(ZOOM_STEP)}>
        <ZoomIn className="h-5 w-5" aria-hidden="true" />
      </button>
      <button type="button" className={ZOOM_CONTROL_CLASS} aria-label={t('images.resetZoom')}
        disabled={!view.ready || isSameWidth(view.width, view.fit)} onClick={reset}>
        <Maximize2 className="h-5 w-5" aria-hidden="true" />
      </button>
    </>
  );
};

export default ImageZoomControls;
