import { lazy, Suspense, useEffect, useRef } from 'react';
import type { CSSProperties, MouseEvent, RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { createPortal } from 'react-dom';
import { Crop, Download, ExternalLink, Maximize2, Pencil, X, ZoomIn, ZoomOut } from 'lucide-react';

import { isSameWidth } from './lightboxZoomMath';
import { originalLinkFor } from './lightboxOriginalLink';
import { ZOOM_STEP, useLightboxZoom } from './useLightboxZoom';
import type { ZoomView } from './useLightboxZoom';
import ImageDrawEditor from './ImageDrawEditor';
import ImageEditResult from './ImageEditResult';
import { useImageEditSession } from './useImageEditSession';
import type { EditMode, EditPhase } from './useImageEditSession';

/** react-easy-crop stays out of the main bundle until Crop is pressed. */
const ImageCropModal = lazy(() => import('./ImageCropModal'));

interface ImageLightboxProps {
  /** Anything an <img> accepts: a blob:, data: or already-resolved http URL. */
  src: string;
  alt?: string;
  onClose: () => void;
  /**
   * Given when the picture is a pending composer attachment: an edit's Attach
   * replaces that attachment instead of adding a new one.
   */
  onReplace?: (file: File) => void;
}

/**
 * Pan in both axes stays native (scroll + inertia); pinch never reaches the
 * browser, so page zoom cannot trigger anywhere on the overlay (B-1805).
 */
const OVERLAY_TOUCH: CSSProperties = { touchAction: 'pan-x pan-y' };
const FOCUSABLE = 'button:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])';
const CONTROL_CLASS = 'rounded-full p-2 text-white transition-colors hover:bg-white/15 '
  + 'focus:outline-none focus-visible:ring-2 focus-visible:ring-white disabled:cursor-not-allowed disabled:opacity-40 '
  + 'aria-disabled:cursor-not-allowed aria-disabled:opacity-40';

/** Move focus to the next / previous enabled control inside `container`, wrapping. */
function cycleFocus(container: HTMLElement, backwards: boolean) {
  const items = Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE));
  if (items.length === 0) return;
  const index = items.indexOf(document.activeElement as HTMLElement);
  const last = items.length - 1;
  const next = backwards
    ? (index <= 0 ? last : index - 1)
    : (index === -1 || index === last ? 0 : index + 1);
  items[next].focus();
}

interface KeyboardActions {
  close: () => void;
  zoomBy: (factor: number) => void;
  reset: () => void;
  editKind: () => EditPhase['kind'];
  closeEditor: () => void;
  editorRoot: () => HTMLElement | null;
}

/**
 * While an editing step is open it owns the keys: Escape leaves the editor
 * (not the lightbox) and Tab cycles inside it. The crop dialog traps its own
 * keys, so they are left alone. Returns true when the key was taken.
 */
function handleEditorKey(event: KeyboardEvent, actions: KeyboardActions): boolean {
  const kind = actions.editKind();
  if (kind === 'idle' || kind === 'error') return false;
  if (kind === 'loading') {
    // The lightbox stays usable while the picture loads; Escape abandons the load.
    if (event.key !== 'Escape') return false;
    event.preventDefault();
    actions.closeEditor();
    return true;
  }
  if (kind === 'crop') return true;
  if (event.key === 'Escape') {
    event.preventDefault();
    actions.closeEditor();
  } else if (event.key === 'Tab') {
    event.preventDefault();
    const root = actions.editorRoot();
    if (root) cycleFocus(root, event.shiftKey);
  }
  return true;
}

/** Escape, Tab cycle and the +/-/0 shortcuts. ctrl/meta/alt combos stay the browser's. */
function handleLightboxKey(event: KeyboardEvent, dialog: HTMLElement | null, actions: KeyboardActions) {
  if (handleEditorKey(event, actions)) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    actions.close();
    return;
  }
  if (event.key === 'Tab') {
    event.preventDefault();
    if (dialog) cycleFocus(dialog, event.shiftKey);
    return;
  }
  if (event.ctrlKey || event.metaKey || event.altKey) return;
  const shortcuts: Record<string, () => void> = {
    '+': () => actions.zoomBy(ZOOM_STEP),
    '=': () => actions.zoomBy(ZOOM_STEP),
    '-': () => actions.zoomBy(1 / ZOOM_STEP),
    '0': actions.reset,
  };
  const action = shortcuts[event.key];
  if (!action) return;
  event.preventDefault();
  action();
}

function zoomPercent(view: ZoomView): string {
  return view.ready ? `${Math.round((view.width / view.natural.width) * 100)}%` : '—';
}

interface ToolbarProps {
  src: string;
  view: ZoomView;
  zoomBy: (factor: number) => void;
  reset: () => void;
  /** Starts an editing step; the pressed button gets focus back when it ends. */
  onEdit: (mode: EditMode, trigger: HTMLElement) => void;
  editBusy: boolean;
}

/**
 * Busy buttons use aria-disabled, not disabled: the pressed button keeps focus
 * while the picture loads instead of dropping it to <body>.
 */
const EditButtons = ({ onEdit, editBusy }: Pick<ToolbarProps, 'onEdit' | 'editBusy'>) => {
  const { t } = useTranslation('chat');
  const press = (mode: EditMode) => (event: MouseEvent<HTMLButtonElement>) => {
    if (!editBusy) onEdit(mode, event.currentTarget);
  };
  return (
    <>
      <span aria-hidden="true" className="mx-0.5 h-6 w-px bg-white/25" />
      <button type="button" className={CONTROL_CLASS} aria-label={t('imageEdit.crop')}
        aria-disabled={editBusy || undefined} onClick={press('crop')}>
        <Crop className="h-5 w-5" aria-hidden="true" />
      </button>
      <button type="button" className={CONTROL_CLASS} aria-label={t('imageEdit.draw')}
        aria-disabled={editBusy || undefined} onClick={press('draw')}>
        <Pencil className="h-5 w-5" aria-hidden="true" />
      </button>
    </>
  );
};

const LightboxToolbar = ({ src, view, zoomBy, reset, onEdit, editBusy }: ToolbarProps) => {
  const { t } = useTranslation('chat');
  const original = originalLinkFor(src, window.location.href);
  return (
    <div
      role="toolbar"
      aria-label={t('images.toolbar')}
      style={OVERLAY_TOUCH}
      className="absolute inset-x-4 bottom-4 z-10 mx-auto flex w-fit items-center gap-1 rounded-full bg-black/70 p-1 text-white shadow-lg"
    >
      <button type="button" className={CONTROL_CLASS} aria-label={t('images.zoomOut')}
        disabled={!view.ready || view.width <= view.min + 0.5} onClick={() => zoomBy(1 / ZOOM_STEP)}>
        <ZoomOut className="h-5 w-5" aria-hidden="true" />
      </button>
      <span aria-live="polite" className="min-w-14 text-center text-sm tabular-nums">
        <bdi>{zoomPercent(view)}</bdi>
      </span>
      <button type="button" className={CONTROL_CLASS} aria-label={t('images.zoomIn')}
        disabled={!view.ready || view.width >= view.max - 0.5} onClick={() => zoomBy(ZOOM_STEP)}>
        <ZoomIn className="h-5 w-5" aria-hidden="true" />
      </button>
      <button type="button" className={CONTROL_CLASS} aria-label={t('images.resetZoom')}
        disabled={!view.ready || isSameWidth(view.width, view.fit)} onClick={reset}>
        <Maximize2 className="h-5 w-5" aria-hidden="true" />
      </button>
      {original?.kind === 'open' && (
        <a href={original.href} target="_blank" rel="noopener noreferrer"
          className={CONTROL_CLASS} aria-label={t('images.openOriginal')}>
          <ExternalLink className="h-5 w-5" aria-hidden="true" />
        </a>
      )}
      {original?.kind === 'download' && (
        <a href={original.href} download="" className={CONTROL_CLASS} aria-label={t('images.download')}>
          <Download className="h-5 w-5" aria-hidden="true" />
        </a>
      )}
      <EditButtons onEdit={onEdit} editBusy={editBusy} />
    </div>
  );
};

/** Loading line or visible load failure for an editing step, above the toolbar. */
const EditStatus = ({ phase }: { phase: EditPhase }) => {
  const { t } = useTranslation('chat');
  if (phase.kind === 'loading') {
    return (
      <p role="status" className="absolute inset-x-4 bottom-20 z-10 mx-auto w-fit rounded-full bg-black/70 px-4 py-2 text-sm text-white">
        {t('imageEdit.loading')}
      </p>
    );
  }
  if (phase.kind !== 'error') return null;
  return (
    <p role="alert" className="absolute inset-x-4 bottom-20 z-10 mx-auto w-fit rounded-lg bg-red-700 px-4 py-2 text-sm text-white">
      {t('imageEdit.loadError')}
    </p>
  );
};

interface EditLayersProps {
  edit: ReturnType<typeof useImageEditSession>;
  layerRef: RefObject<HTMLDivElement>;
  onAttached: () => void;
  onReplace?: (file: File) => void;
}

/** The current editing step, layered above the lightbox (outside its gesture overlay). */
const EditLayers = ({ edit, layerRef, onAttached, onReplace }: EditLayersProps) => {
  const { phase, finish, cancel } = edit;
  if (phase.kind === 'draw') {
    return <ImageDrawEditor source={phase.source} layerRef={layerRef} onDone={finish} onCancel={cancel} />;
  }
  if (phase.kind === 'crop') {
    return (
      <Suspense fallback={null}>
        <ImageCropModal file={phase.source.file} objectUrl={phase.source.url} onConfirm={finish}
          onClose={cancel} layerClassName="z-[110]" outputType="image/png" />
      </Suspense>
    );
  }
  if (phase.kind === 'result') {
    return (
      <ImageEditResult result={phase.result} layerRef={layerRef} onAttached={onAttached}
        onCancel={cancel} onReplace={onReplace} />
    );
  }
  return null;
};

/** Give focus back to the Crop / Draw button once an editing step closes. */
function useEditFocusReturn(kind: EditPhase['kind']) {
  const triggerRef = useRef<HTMLElement | null>(null);
  const previousKind = useRef(kind);
  useEffect(() => {
    if (kind === 'idle' && previousKind.current !== 'idle' && triggerRef.current?.isConnected) {
      triggerRef.current.focus();
    }
    previousKind.current = kind;
  }, [kind]);
  return triggerRef;
}

/**
 * T-1235 — full-screen preview for a chat image (composer attachment or a
 * picture already sent). B-1805 — zoomable and pannable: a very tall
 * screenshot opens at viewport width and scrolls; pinch, ctrl+wheel, double-tap
 * and the toolbar zoom the image, never the page.
 *
 * Rendered through a portal on <body>: the composer thumbnails live inside a
 * `overflow-hidden rounded-2xl` prompt box, so an in-place overlay would be
 * clipped to a 80×80 square instead of covering the viewport.
 */
const ImageLightbox = ({ src, alt, onClose, onReplace }: ImageLightboxProps) => {
  const { t } = useTranslation('chat');
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);
  const zoom = useLightboxZoom();
  const { overlayRef, scrollerRef, imgRef, didDragRef, view, zoomBy, resetZoom } = zoom;
  const edit = useImageEditSession(src, alt);
  const editorRef = useRef<HTMLDivElement>(null);
  const editKindRef = useRef(edit.phase.kind);
  const cancelEditRef = useRef(edit.cancel);
  useEffect(() => {
    editKindRef.current = edit.phase.kind;
    cancelEditRef.current = edit.cancel;
  }, [edit.phase.kind, edit.cancel]);
  const editTriggerRef = useEditFocusReturn(edit.phase.kind);
  // Loading is not editing yet: the lightbox (and its status line) stays exposed.
  const editing = edit.phase.kind !== 'idle' && edit.phase.kind !== 'error' && edit.phase.kind !== 'loading';

  useEffect(() => {
    const previouslyFocused = document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null;
    const actions: KeyboardActions = {
      close: () => onCloseRef.current(),
      zoomBy,
      reset: resetZoom,
      editKind: () => editKindRef.current,
      closeEditor: () => cancelEditRef.current(),
      editorRoot: () => editorRef.current,
    };
    const onKeyDown = (event: KeyboardEvent) => handleLightboxKey(event, overlayRef.current, actions);
    document.addEventListener('keydown', onKeyDown);
    closeButtonRef.current?.focus();
    // The page behind must not scroll while the overlay is up (touch devices
    // otherwise pan the chat under the picture).
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.body.style.overflow = previousOverflow;
      previouslyFocused?.focus();
    };
  }, [overlayRef, zoomBy, resetZoom]);

  return createPortal(
    <>
    <div
      ref={overlayRef}
      aria-hidden={editing || undefined}
      style={OVERLAY_TOUCH}
      className="fixed inset-0 z-[100] select-none bg-black/80 backdrop-blur-sm"
      // Only a click on the backdrop itself closes, and never the click that
      // ends a drag or pinch. This also avoids the close button's bubbling
      // click calling onClose twice.
      onClick={(event) => {
        if (didDragRef.current) return;
        if (event.target === event.currentTarget || event.target === scrollerRef.current) onClose();
      }}
      role="dialog"
      aria-modal="true"
      aria-label={alt || t('images.previewFallback')}
    >
      <button
        ref={closeButtonRef}
        type="button"
        onClick={onClose}
        aria-label={t('images.closePreview')}
        className="absolute end-4 top-4 z-10 rounded-full bg-black/50 p-2 text-white transition-colors hover:bg-black/70 focus:outline-none focus:ring-2 focus:ring-white focus:ring-offset-2 focus:ring-offset-black/80"
      >
        <X className="h-5 w-5" />
      </button>
      {/* Physical (LTR) scroll axes keep the focal-point math direction-free. */}
      <div
        ref={scrollerRef}
        dir="ltr"
        tabIndex={0}
        style={OVERLAY_TOUCH}
        className="absolute inset-0 flex overflow-auto overscroll-contain [scrollbar-gutter:stable] focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-white/70"
      >
        <img
          ref={imgRef}
          src={src}
          alt={alt || ''}
          draggable={false}
          onLoad={zoom.handleImageLoad}
          onDoubleClick={zoom.handleDoubleClick}
          style={view.ready ? { width: view.width } : undefined}
          className={view.ready
            ? 'm-auto block h-auto max-w-none flex-none shadow-2xl'
            : 'm-auto block max-h-[90vh] max-w-[95vw] flex-none object-contain shadow-2xl'}
        />
      </div>
      <EditStatus phase={edit.phase} />
      <LightboxToolbar src={src} view={view} zoomBy={zoomBy} reset={resetZoom}
        editBusy={edit.phase.kind === 'loading'}
        onEdit={(mode, trigger) => {
          editTriggerRef.current = trigger;
          edit.start(mode);
        }} />
    </div>
    <EditLayers edit={edit} layerRef={editorRef} onAttached={onClose} onReplace={onReplace} />
    </>,
    document.body,
  );
};

export default ImageLightbox;
