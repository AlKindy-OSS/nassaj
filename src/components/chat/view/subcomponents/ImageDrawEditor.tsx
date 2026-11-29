import { useCallback, useRef, useState } from 'react';
import type { CSSProperties, RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, Trash2, Undo2, X } from 'lucide-react';

import { canvasSizeFor, editedFileName, exportAnnotatedPng } from '../../utils/imageStrokes';
import type { Stroke } from '../../utils/imageStrokes';

import { EDIT_CONTROL_CLASS, EDIT_PRIMARY_CLASS, EDIT_SECONDARY_CLASS, EditorLayer } from './ImageEditLayer';
import type { EditableImage } from './useImageEditSession';
import { useStrokes } from './useStrokes';
import type { PenSettings } from './useStrokes';

/** Pen colours are the user's ink, not UI chrome, so they are fixed values. */
const PEN_COLORS = [
  { id: 'red', value: '#ef4444' },
  { id: 'yellow', value: '#facc15' },
  { id: 'blue', value: '#3b82f6' },
  { id: 'white', value: '#ffffff' },
  { id: 'black', value: '#000000' },
] as const;

/** On-screen pen widths (CSS px); the dot preview uses the same value. */
const PEN_WIDTHS = [
  { id: 'thin', value: 3 },
  { id: 'medium', value: 6 },
  { id: 'thick', value: 12 },
] as const;

/** The pen owns every touch on the canvas; the rest of the page keeps native gestures. */
const CANVAS_STYLE: CSSProperties = { touchAction: 'none' };
const STAGE_ITEM = 'col-start-1 row-start-1 max-h-full max-w-full';

interface PaletteProps {
  pen: PenSettings;
  onChange: (pen: PenSettings) => void;
}

const PenPalette = ({ pen, onChange }: PaletteProps) => {
  const { t } = useTranslation('chat');
  return (
    <div className="flex flex-wrap items-center justify-center gap-1 p-2">
      <div role="group" aria-label={t('imageEdit.penColor')} className="flex items-center gap-1">
        {PEN_COLORS.map((color) => (
          <button key={color.id} type="button" className={EDIT_CONTROL_CLASS}
            aria-label={t(`imageEdit.color.${color.id}`)} aria-pressed={pen.color === color.value}
            onClick={() => onChange({ ...pen, color: color.value })}>
            <span aria-hidden="true" style={{ backgroundColor: color.value }}
              className={`block h-5 w-5 rounded-full border border-white/50 ${pen.color === color.value ? 'ring-2 ring-white ring-offset-2 ring-offset-black' : ''}`} />
          </button>
        ))}
      </div>
      <span aria-hidden="true" className="mx-1 h-6 w-px bg-white/25" />
      <div role="group" aria-label={t('imageEdit.penWidth')} className="flex items-center gap-1">
        {PEN_WIDTHS.map((width) => (
          <button key={width.id} type="button" aria-label={t(`imageEdit.width.${width.id}`)}
            aria-pressed={pen.width === width.value} onClick={() => onChange({ ...pen, width: width.value })}
            className={`${EDIT_CONTROL_CLASS} ${pen.width === width.value ? 'bg-white/20' : ''}`}>
            <span aria-hidden="true" className="block rounded-full bg-white"
              style={{ width: width.value + 2, height: width.value + 2 }} />
          </button>
        ))}
      </div>
    </div>
  );
};

interface StageProps {
  source: EditableImage;
  imageRef: RefObject<HTMLImageElement>;
  canvasRef: RefObject<HTMLCanvasElement>;
  size: { width: number; height: number } | null;
  strokes: readonly Stroke[];
  handlers: ReturnType<typeof useStrokes>['handlers'];
  onImageLoad: () => void;
}

/** Picture and pen canvas share one grid cell and one aspect ratio, so they line up exactly. */
const DrawStage = ({ source, imageRef, canvasRef, size, strokes, handlers, onImageLoad }: StageProps) => {
  const last = strokes.at(-1)?.points.at(-1);
  return (
    <div className="relative min-h-0 flex-1">
      <div className="absolute inset-0 grid grid-cols-1 grid-rows-1 place-items-center p-4">
        <img ref={imageRef} src={source.url} alt="" draggable={false} data-testid="draw-image"
          onLoad={onImageLoad} className={`${STAGE_ITEM} block object-contain`} />
        {size && (
          <canvas ref={canvasRef} width={size.width} height={size.height} data-testid="draw-canvas"
            data-stroke-count={strokes.length}
            data-last-point={last ? `${Math.round(last.x)},${Math.round(last.y)}` : undefined}
            style={CANVAS_STYLE} className={`${STAGE_ITEM} block cursor-crosshair`} {...handlers} />
        )}
      </div>
    </div>
  );
};

interface ImageDrawEditorProps {
  source: EditableImage;
  layerRef: RefObject<HTMLDivElement>;
  onDone: (file: File) => void;
  onCancel: () => void;
}

/** Export the drawing as a new PNG, reporting a visible error on failure. */
function useExport(imageRef: RefObject<HTMLImageElement>, onDone: (file: File) => void) {
  const [state, setState] = useState<'idle' | 'busy' | 'error'>('idle');
  const run = useCallback(async (size: { width: number; height: number }, strokes: readonly Stroke[], name: string) => {
    if (!imageRef.current) return;
    setState('busy');
    try {
      onDone(await exportAnnotatedPng(imageRef.current, size, strokes, editedFileName(name, 'annotated')));
    } catch (error) {
      console.error('[ImageDrawEditor] export failed:', error);
      setState('error');
    }
  }, [imageRef, onDone]);
  return { state, run };
}

/** Freehand pen over the picture: colours, widths, undo, clear, then Done. */
const ImageDrawEditor = ({ source, layerRef, onDone, onCancel }: ImageDrawEditorProps) => {
  const { t } = useTranslation('chat');
  const imageRef = useRef<HTMLImageElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [size, setSize] = useState<{ width: number; height: number } | null>(null);
  const [pen, setPen] = useState<PenSettings>({ color: PEN_COLORS[0].value, width: PEN_WIDTHS[1].value });
  const { strokes, handlers, undo, clear } = useStrokes(canvasRef, pen);
  const exporter = useExport(imageRef, onDone);
  const onImageLoad = () => {
    const image = imageRef.current;
    if (image) setSize(canvasSizeFor(image.naturalWidth, image.naturalHeight));
  };
  const busy = exporter.state === 'busy';

  return (
    <EditorLayer label={t('imageEdit.drawTitle')} layerRef={layerRef}>
      <PenPalette pen={pen} onChange={setPen} />
      <DrawStage source={source} imageRef={imageRef} canvasRef={canvasRef} size={size}
        strokes={strokes} handlers={handlers} onImageLoad={onImageLoad} />
      {exporter.state === 'error' && (
        <p role="alert" className="px-4 pb-2 text-center text-sm text-red-300">{t('imageEdit.exportError')}</p>
      )}
      <div className="flex flex-wrap items-center justify-center gap-2 p-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
        <button type="button" className={EDIT_CONTROL_CLASS} aria-label={t('imageEdit.undo')}
          disabled={strokes.length === 0 || busy} onClick={undo}>
          <Undo2 className="h-5 w-5 rtl:-scale-x-100" aria-hidden="true" />
        </button>
        <button type="button" className={EDIT_CONTROL_CLASS} aria-label={t('imageEdit.clear')}
          disabled={strokes.length === 0 || busy} onClick={clear}>
          <Trash2 className="h-5 w-5" aria-hidden="true" />
        </button>
        <button type="button" data-autofocus className={EDIT_SECONDARY_CLASS} onClick={onCancel} disabled={busy}>
          <X className="h-4 w-4" aria-hidden="true" />{t('imageEdit.cancel')}
        </button>
        <button type="button" className={EDIT_PRIMARY_CLASS} aria-busy={busy}
          disabled={!size || strokes.length === 0 || busy}
          onClick={() => size && exporter.run(size, strokes, source.file.name)}>
          <Check className="h-4 w-4" aria-hidden="true" />{t('imageEdit.done')}
        </button>
      </div>
    </EditorLayer>
  );
};

export default ImageDrawEditor;
