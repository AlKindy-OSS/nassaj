import { useState } from 'react';
import type { RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { Download, Paperclip, X } from 'lucide-react';

import { MAX_IMAGE_BYTES, useComposerAttach } from '../../context/ComposerAttachContext';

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

/**
 * The edited picture with its two outcomes: Attach (adds a new composer
 * attachment through the paste/drop path) and Download as PNG. Attach is
 * hidden when no composer is reachable from here.
 */
const ImageEditResult = ({ result, layerRef, onAttached, onCancel }: ImageEditResultProps) => {
  const { t } = useTranslation('chat');
  const composer = useComposerAttach();
  const [tooLarge, setTooLarge] = useState(false);

  const attach = () => {
    if (!composer) return;
    if (composer.attachImage(result.file) === 'too-large') {
      setTooLarge(true);
      return;
    }
    onAttached();
  };

  return (
    <EditorLayer label={t('imageEdit.resultTitle')} layerRef={layerRef}>
      <div className="relative min-h-0 flex-1">
        <img src={result.url} alt={t('imageEdit.resultTitle')} draggable={false}
          className="absolute inset-0 m-auto max-h-full max-w-full object-contain p-4" />
      </div>
      {tooLarge && (
        <p role="alert" className="px-4 pb-2 text-center text-sm text-red-300">
          {t('imageEdit.tooLarge', { maxMb: MAX_IMAGE_BYTES / BYTES_PER_MB })}
        </p>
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
          <button type="button" data-autofocus className={EDIT_PRIMARY_CLASS} onClick={attach}>
            <Paperclip className="h-4 w-4" aria-hidden="true" />{t('imageEdit.attach')}
          </button>
        )}
      </div>
    </EditorLayer>
  );
};

export default ImageEditResult;
