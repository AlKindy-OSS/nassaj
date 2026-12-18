import { useEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { Download, Paperclip, X } from 'lucide-react';

import {
  attachOutcomeFor, useComposerAttach,
} from '../../context/ComposerAttachContext';
import { getImageLimits } from '../../../../utils/storagePolicy';
import { prepareImageForAttach } from '../../utils/attachImageEncode';

import { EDIT_PRIMARY_CLASS, EDIT_SECONDARY_CLASS, EditorLayer } from './ImageEditLayer';
import type { EditableImage } from './useImageEditSession';

interface ImageEditResultProps {
  result: EditableImage;
  layerRef: RefObject<HTMLDivElement>;
  /** Called after the picture went into the composer; closes editor and lightbox. */
  onAttached: () => void;
  onCancel: () => void;
  /**
   * Set when the picture is a pending composer attachment: Attach then swaps
   * that attachment for the edit in place instead of adding a new one.
   */
  onReplace?: (file: File) => void;
}

const BYTES_PER_MB = 1024 * 1024;

type AttachRefusal = 'too-large' | 'limit';

/** The attachable copy of `file`; a failed re-encode falls back to the original. */
async function attachableFile(file: File): Promise<File> {
  try {
    return await prepareImageForAttach(file, { maxBytes: getImageLimits().maxMb * BYTES_PER_MB });
  } catch (error) {
    console.error('[ImageEditResult] could not shrink the image for attaching:', error);
    return file;
  }
}

/**
 * Attach flow: shrink the edit under the composer limit, then hand it over.
 * A refusal stays visible; nothing happens once the screen has closed.
 */
function useAttach(file: File, onAttached: () => void, onReplace?: (file: File) => void) {
  const composer = useComposerAttach();
  const canAttach = Boolean(composer || onReplace);
  const [refusal, setRefusal] = useState<AttachRefusal | null>(null);
  const [busy, setBusy] = useState(false);
  const mounted = useRef(true);
  useEffect(() => () => { mounted.current = false; }, []);

  const attach = async () => {
    if (!canAttach || busy) return;
    setBusy(true);
    const ready = await attachableFile(file);
    if (!mounted.current) return;
    setBusy(false);
    // A replacement keeps the image count, so only the size limit applies.
    const outcome = onReplace || !composer ? attachOutcomeFor(ready, 0) : composer.attachImage(ready);
    if (outcome !== 'attached') {
      setRefusal(outcome);
      return;
    }
    onReplace?.(ready);
    onAttached();
  };
  return { canAttach, refusal, busy, attach };
}

/**
 * The edited picture with its two outcomes: Attach (replaces the pending
 * attachment it was opened from, otherwise adds a new composer attachment
 * through the paste/drop path; shrunk to fit the size limit either way) and
 * Download as full-resolution PNG. Attach is hidden when neither is reachable.
 */
const ImageEditResult = ({ result, layerRef, onAttached, onCancel, onReplace }: ImageEditResultProps) => {
  const { t } = useTranslation('chat');
  const { canAttach, refusal, busy, attach } = useAttach(result.file, onAttached, onReplace);
  const refusalText = refusal === 'limit'
    ? t('imageEdit.attachLimit', { max: getImageLimits().maxCount })
    : t('imageEdit.tooLarge', { maxMb: getImageLimits().maxMb });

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
          {...(canAttach ? {} : { 'data-autofocus': true })}>
          <Download className="h-4 w-4" aria-hidden="true" />{t('imageEdit.download')}
        </a>
        {canAttach && (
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
