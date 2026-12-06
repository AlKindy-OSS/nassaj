import { useEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { Download, Paperclip, X } from 'lucide-react';

import { MAX_ATTACHED_IMAGES, MAX_IMAGE_BYTES, useComposerAttach } from '../../context/ComposerAttachContext';
import { prepareImageForAttach } from '../../utils/attachImageEncode';

import { EDIT_PRIMARY_CLASS, EDIT_SECONDARY_CLASS, EditorLayer } from './ImageEditLayer';
import type { EditableImage } from './useImageEditSession';

interface ImageEditResultProps {
  result: EditableImage;
  layerRef: RefObject<HTMLDivElement>;
  /** Called after the picture went into the composer; closes editor and lightbox. */
  onAttached: () => void;
  onCancel: () => void;
}

const BYTES_PER_MB = 1024 * 1024;

type AttachRefusal = 'too-large' | 'limit';

/** The attachable copy of `file`; a failed re-encode falls back to the original. */
async function attachableFile(file: File): Promise<File> {
  try {
    return await prepareImageForAttach(file);
  } catch (error) {
    console.error('[ImageEditResult] could not shrink the image for attaching:', error);
    return file;
  }
}

/**
 * Attach flow: shrink the edit under the composer limit, then hand it over.
 * A refusal stays visible; nothing happens once the screen has closed.
 */
function useAttach(file: File, onAttached: () => void) {
  const composer = useComposerAttach();
  const [refusal, setRefusal] = useState<AttachRefusal | null>(null);
  const [busy, setBusy] = useState(false);
  const mounted = useRef(true);
  useEffect(() => () => { mounted.current = false; }, []);

  const attach = async () => {
    if (!composer || busy) return;
    setBusy(true);
    const ready = await attachableFile(file);
    if (!mounted.current) return;
    setBusy(false);
    const outcome = composer.attachImage(ready);
    if (outcome === 'attached') onAttached();
    else setRefusal(outcome);
  };
  return { composer, refusal, busy, attach };
}

/**
 * The edited picture with its two outcomes: Attach (adds a new composer
 * attachment through the paste/drop path, shrunk to fit its size limit) and
 * Download as full-resolution PNG. Attach is hidden when no composer is
 * reachable from here.
 */
const ImageEditResult = ({ result, layerRef, onAttached, onCancel }: ImageEditResultProps) => {
  const { t } = useTranslation('chat');
  const { composer, refusal, busy, attach } = useAttach(result.file, onAttached);
  const refusalText = refusal === 'limit'
    ? t('imageEdit.attachLimit', { max: MAX_ATTACHED_IMAGES })
    : t('imageEdit.tooLarge', { maxMb: MAX_IMAGE_BYTES / BYTES_PER_MB });

  return (
    <EditorLayer label={t('imageEdit.resultTitle')} layerRef={layerRef}>
      <div className="relative min-h-0 flex-1">
        <img src={result.url} alt={t('imageEdit.resultTitle')} draggable={false}
          className="absolute inset-0 m-auto max-h-full max-w-full object-contain p-4" />
      </div>
      {refusal && (
        <p role="alert" className="px-4 pb-2 text-center text-sm text-red-300">{refusalText}</p>
      )}
      <div className="flex flex-wrap items-center justify-center gap-2 p-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
        <button type="button" className={EDIT_SECONDARY_CLASS} onClick={onCancel}>
          <X className="h-4 w-4" aria-hidden="true" />{t('imageEdit.cancel')}
        </button>
        <a href={result.url} download={result.file.name} className={EDIT_SECONDARY_CLASS}
          {...(composer ? {} : { 'data-autofocus': true })}>
          <Download className="h-4 w-4" aria-hidden="true" />{t('imageEdit.download')}
        </a>
        {composer && (
          <button type="button" data-autofocus className={`${EDIT_PRIMARY_CLASS} aria-disabled:opacity-60`}
            aria-busy={busy} aria-disabled={busy || undefined} onClick={attach}>
            <Paperclip className="h-4 w-4" aria-hidden="true" />{t('imageEdit.attach')}
          </button>
        )}
      </div>
    </EditorLayer>
  );
};

export default ImageEditResult;
