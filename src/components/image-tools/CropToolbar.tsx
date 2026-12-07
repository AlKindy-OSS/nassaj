import { Download, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import type { CropAspect, CropSize } from './cropMath';

const PRESETS: Array<{ key: string; value: CropAspect }> = [
  { key: 'free', value: null },
  { key: 'square', value: 1 },
  { key: 'fourThree', value: 4 / 3 },
  { key: 'sixteenNine', value: 16 / 9 },
];

type CropToolbarProps = {
  aspect: CropAspect;
  onAspectChange: (aspect: CropAspect) => void;
  /** Output size in natural pixels. */
  outputSize: CropSize;
  busy: boolean;
  failed: boolean;
  onConfirm: () => void;
  onCancel: () => void;
};

/** Crop-mode controls: aspect presets, the output size, Download cropped and Cancel. */
export default function CropToolbar({
  aspect, onAspectChange, outputSize, busy, failed, onConfirm, onCancel,
}: CropToolbarProps) {
  const { t } = useTranslation('codeEditor');

  return (
    <div className="flex w-full flex-wrap items-center justify-center gap-x-3 gap-y-2 border-t border-border bg-card px-3 py-2 text-sm">
      <div role="radiogroup" aria-label={t('imageTools.aspectLabel')} className="flex items-center rounded-md border border-border p-0.5">
        {PRESETS.map((preset) => {
          const checked = aspect === preset.value;
          return (
            <button
              key={preset.key}
              type="button"
              role="radio"
              aria-checked={checked}
              onClick={() => onAspectChange(preset.value)}
              className={`min-h-8 rounded px-2.5 text-xs focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring ${checked ? 'bg-accent font-medium text-foreground' : 'text-muted-foreground hover:text-foreground'}`}
            >
              {t(`imageTools.aspect.${preset.key}`)}
            </button>
          );
        })}
      </div>
      <span dir="ltr" className="text-xs tabular-nums text-muted-foreground" aria-live="polite">
        {outputSize.width} × {outputSize.height}
      </span>
      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={onCancel}
          className="inline-flex min-h-9 items-center gap-1.5 rounded-md border border-input bg-background px-3 text-foreground hover:bg-accent focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring"
        >
          <X className="h-4 w-4" aria-hidden="true" />
          {t('imageTools.cancel')}
        </button>
        <button
          type="button"
          onClick={onConfirm}
          disabled={busy}
          aria-busy={busy}
          className="inline-flex min-h-9 items-center gap-1.5 rounded-md bg-primary px-3 text-primary-foreground hover:bg-primary/90 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:opacity-50"
        >
          <Download className="h-4 w-4" aria-hidden="true" />
          {t('imageTools.downloadCropped')}
        </button>
      </div>
      {failed && <p role="alert" className="w-full text-center text-xs text-destructive">{t('imageTools.cropError')}</p>}
    </div>
  );
}
