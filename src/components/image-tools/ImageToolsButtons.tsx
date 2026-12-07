import { Crop, Download } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import type { ImageTools } from './useImageTools';

const BUTTON_CLASS = 'flex items-center justify-center rounded-md p-1.5 text-muted-foreground '
  + 'hover:bg-accent hover:text-foreground focus-visible:outline focus-visible:outline-2 '
  + 'focus-visible:outline-ring disabled:pointer-events-none disabled:opacity-40';
const PRESSED_CLASS = 'bg-accent text-foreground';

/** Header actions shared by both image viewers: Download, and Crop for raster images. */
export default function ImageToolsButtons({ tools }: { tools: ImageTools }) {
  const { t } = useTranslation('codeEditor');
  const ready = Boolean(tools.url);

  return (
    <>
      <button
        type="button"
        onClick={tools.download}
        disabled={!ready}
        className={BUTTON_CLASS}
        aria-label={t('imageTools.download')}
        title={t('imageTools.download')}
      >
        <Download className="h-4 w-4" aria-hidden="true" />
      </button>
      {tools.cropMime && (
        <button
          ref={tools.cropButtonRef}
          type="button"
          onClick={tools.cropping ? tools.cancelCrop : tools.startCrop}
          disabled={!ready}
          aria-pressed={tools.cropping}
          className={`${BUTTON_CLASS} ${tools.cropping ? PRESSED_CLASS : ''}`}
          aria-label={t('imageTools.crop')}
          title={t('imageTools.crop')}
        >
          <Crop className="h-4 w-4" aria-hidden="true" />
        </button>
      )}
    </>
  );
}
