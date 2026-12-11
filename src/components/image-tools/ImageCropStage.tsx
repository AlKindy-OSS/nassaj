import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import CropOverlay from './CropOverlay';
import CropToolbar from './CropToolbar';
import ZoomableImage from './ZoomableImage';
import { croppedFileName, toNaturalRect, type CropRect } from './cropMath';
import { cropImageToBlob, downloadBlob } from './imageExport';
import { useCropSelection, type ImageBox } from './useCropSelection';
import type { ImageTools } from './useImageTools';

type ImageCropStageProps = {
  tools: ImageTools;
  src: string;
  alt: string;
  /** Classes of the outer column (image area + crop toolbar). */
  className?: string;
  /** Classes of the area that centres the image. */
  imageAreaClassName?: string;
  imgClassName?: string;
};

const naturalSelection = (image: HTMLImageElement | null, box: ImageBox, rect: CropRect): CropRect | null => {
  if (!image || !box.width || !box.height || !image.naturalWidth) return null;
  return toNaturalRect(rect, box, { width: image.naturalWidth, height: image.naturalHeight });
};

/** Escape leaves crop mode before the editor's own Escape (close) sees it. */
const useEscapeToCancel = (active: boolean, cancel: () => void) => {
  useEffect(() => {
    if (!active) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopImmediatePropagation();
      cancel();
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [active, cancel]);
};

/**
 * The displayed image: zoomable and pannable while viewing, and in crop mode
 * the fitted image with the selection overlay and toolbar.
 * The cropped copy is rendered on a canvas at the image's natural resolution
 * and downloaded in the browser; nothing is saved to the project.
 */
export default function ImageCropStage({
  tools, src, alt, className = '', imageAreaClassName = '', imgClassName = '',
}: ImageCropStageProps) {
  const { t } = useTranslation('codeEditor');
  const imageRef = useRef<HTMLImageElement | null>(null);
  const selectionRef = useRef<HTMLDivElement>(null);
  const active = tools.cropping && Boolean(tools.cropMime);
  const { box, rect, setRect, aspect, setAspect } = useCropSelection(imageRef, active);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  useEscapeToCancel(active, tools.cancelCrop);
  useEffect(() => {
    setFailed(false);
    if (active) selectionRef.current?.focus();
  }, [active]);

  const natural = naturalSelection(imageRef.current, box, rect);

  const confirm = useCallback(async () => {
    const mime = tools.cropMime;
    if (!mime || !imageRef.current || !natural) return;
    setBusy(true);
    setFailed(false);
    try {
      const blob = await cropImageToBlob(imageRef.current, natural, mime);
      downloadBlob(blob, croppedFileName(tools.fileName, mime));
      tools.cancelCrop();
    } catch (error) {
      console.error('Image crop failed:', error);
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }, [natural, tools]);

  if (!active) {
    return (
      <div className={`flex flex-col items-center ${className}`}>
        <ZoomableImage src={src} alt={alt} className={imageAreaClassName} />
      </div>
    );
  }

  return (
    <div className={`flex flex-col items-center ${className}`}>
      <div className={`relative flex items-center justify-center ${imageAreaClassName}`}>
        <img ref={imageRef} src={src} alt={alt} draggable={false} className={imgClassName} />
        <CropOverlay
          box={box}
          rect={rect}
          aspect={aspect}
          onChange={setRect}
          label={t('imageTools.selection')}
          selectionRef={selectionRef}
        />
      </div>
      <CropToolbar
        aspect={aspect}
        onAspectChange={setAspect}
        outputSize={natural ?? { width: 0, height: 0 }}
        busy={busy}
        failed={failed}
        onConfirm={confirm}
        onCancel={tools.cancelCrop}
      />
    </div>
  );
}
