import { useEffect, useRef, useState } from 'react';
import { ImageOff } from 'lucide-react';

import { authenticatedFetch } from '../../../../utils/api';

import ImageLightbox from './ImageLightbox';

interface ChatMessageImageProps {
  /**
   * Either a `data:` URL (the freshly-sent message, which still holds the bytes
   * in memory) or a `/api/chat-images/...` path (the same message once it comes
   * back from the transcript), or a pre-built `/api/assistant-images?...` URL.
   */
  src: string;
  alt?: string;
  /**
   * T-1737 — عند true تُعرَض رسالة خطأ مرئية عند فشل تحميل الصورة بدلاً من
   * الإخفاء الصامت (return null). مفعَّل لمسار المساعد فقط؛ مسار مرفقات
   * المستخدم يبقى على سلوكه الصامت (تعليق «stays silent … older than the
   * durable store» — لا انحدار).
   */
  showLoadError?: boolean;
  /**
   * T-1737 — مُحلِّل نصّ الخطأ من رمز HTTP أو 'network'.
   * يُستدعى فقط عند showLoadError=true وفشل التحميل. يُتيح ربط كل رمز
   * بالنصّ العربي المناسب (جدول العقد: 400/403/404/413/415/500/network).
   * الافتراضي: دالّة تُعيد 'تعذّر تحميل الصورة' لكل الرموز.
   */
  loadErrorMessageFor?: (status: number | 'network') => string;
  /**
   * T-1737 — `object-contain` لصور المساعد (لقطات شاشة / مخطّطات لا تُقصّ).
   * `object-cover` (الافتراضي) يبقى لمرفقات المستخدم المربّعة.
   */
  objectFit?: 'cover' | 'contain';
  /** T-2170 — a square gallery tile (with `contain`) instead of the single 4:3 frame. */
  tile?: boolean;
  /**
   * T-2170 — given inside a gallery: the click opens the gallery's shared
   * lightbox instead of this picture's own.
   */
  onOpen?: () => void;
  /** T-2170 — reports the displayable URL once known, or null on failure / unmount. */
  onResolved?: (src: string | null) => void;
}

const _defaultLoadErrorMessageFor = () => 'تعذّر تحميل الصورة';

/**
 * B-1665: the loading placeholder and the loaded image occupy exactly the same
 * box, so no row jumps after paint. `cover` keeps the square user thumbnails.
 * T-2170: `contain` (assistant images) sits in a fixed 4:3 frame with a hairline
 * border; the picture is scaled down inside it, never cropped or blown up.
 */
const CONTAIN_FRAME = 'aspect-[4/3] w-full rounded-lg border border-border/60 bg-muted/30';
const TILE_FRAME = 'aspect-square w-full rounded-lg border border-border/60 bg-muted/30';
const BOX_CLASS = {
  cover: { placeholder: 'h-56 w-full rounded-md bg-muted/40', image: 'h-56 w-full object-cover', trigger: '' },
  contain: {
    placeholder: `${CONTAIN_FRAME} max-w-md`,
    image: 'aspect-[4/3] w-full object-scale-down',
    trigger: `${CONTAIN_FRAME} max-w-md overflow-hidden transition-colors hover:border-border`,
  },
  tile: {
    placeholder: TILE_FRAME,
    image: 'aspect-square w-full object-scale-down',
    trigger: `${TILE_FRAME} overflow-hidden transition-colors hover:border-border`,
  },
} as const;

/**
 * T-2170 — a calm, compact notice for an image that cannot be shown: a muted
 * icon and one short line, not a red bar. `role="img"` keeps it announced as
 * the picture it stands in for.
 */
export const ImageNotice = ({ message }: { message: string }) => (
  <div
    role="img"
    aria-label={message}
    className="my-1 inline-flex max-w-full items-center gap-2 rounded-md border border-dashed border-border bg-muted/30 px-2.5 py-1.5 text-xs text-muted-foreground"
  >
    <ImageOff aria-hidden="true" className="h-3.5 w-3.5 flex-shrink-0 opacity-70" />
    <span>{message}</span>
  </div>
);

/** Calls `report` with the displayable URL as it changes, and with null on unmount. */
function useResolvedReport(report: ((src: string | null) => void) | undefined, src: string | null) {
  const reportRef = useRef(report);
  useEffect(() => {
    reportRef.current = report;
  }, [report]);
  useEffect(() => {
    reportRef.current?.(src);
    return () => reportRef.current?.(null);
  }, [src]);
}

/**
 * B-430 / T-1235 — one picture inside a sent user message.
 * T-1737 — extended for assistant inline images.
 *
 * The API route is authenticated and <img src> cannot carry an Authorization
 * header, so a stored image is fetched as a blob first (the pattern ImageViewer
 * already uses for project files) rather than weakening the route to accept a
 * `?token=` — query tokens leak into history and logs (B-160).
 *
 * `showLoadError` / `loadErrorMessageFor`: when true, a load failure shows a
 * small visible error notice instead of returning null. The resolver receives
 * the actual HTTP status code (e.g. 403, 415) or 'network', enabling per-code
 * Arabic messages from the contract table. The user-attachment path keeps its
 * silent behaviour (older messages without a durable store). م-1.
 *
 * `objectFit`: `contain` for assistant images (screenshots / diagrams must not
 * be cropped), `cover` (default) for the square user-attachment thumbnails. م-2.
 */
const ChatMessageImage = ({
  src,
  alt,
  showLoadError = false,
  loadErrorMessageFor = _defaultLoadErrorMessageFor,
  objectFit = 'cover',
  tile = false,
  onOpen,
  onResolved,
}: ChatMessageImageProps) => {
  const box = BOX_CLASS[tile && objectFit === 'contain' ? 'tile' : objectFit];
  const needsAuth = src.startsWith('/api/');
  const [resolvedSrc, setResolvedSrc] = useState<string | null>(needsAuth ? null : src);
  // null = loading/success; number = HTTP error status; 'network' = fetch threw
  const [failureStatus, setFailureStatus] = useState<number | 'network' | null>(null);
  const [isZoomed, setIsZoomed] = useState(false);

  useEffect(() => {
    if (!needsAuth) {
      setResolvedSrc(src);
      setFailureStatus(null);
      return;
    }

    let objectUrl: string | null = null;
    const controller = new AbortController();

    (async () => {
      try {
        setFailureStatus(null);
        const response = await authenticatedFetch(src, { signal: controller.signal });
        if (!response.ok) {
          // Capture the exact HTTP status for per-code error messages.
          setFailureStatus(response.status);
          return;
        }
        objectUrl = URL.createObjectURL(await response.blob());
        setResolvedSrc(objectUrl);
      } catch (error) {
        if (error instanceof Error && error.name === 'AbortError') return;
        // A missing file is expected for messages older than the durable store,
        // so this stays silent in the UI: the path note in the text already says
        // what was attached.
        setFailureStatus('network');
      }
    })();

    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [src, needsAuth]);

  const hasFailed = failureStatus !== null;
  useResolvedReport(onResolved, hasFailed ? null : resolvedSrc);

  // حالة الفشل — سلوك مختلف بحسب showLoadError
  if (hasFailed || !resolvedSrc) {
    if (showLoadError && hasFailed) {
      return <ImageNotice message={loadErrorMessageFor(failureStatus!)} />;
    }
    if (hasFailed) return null;
    return (
      <div
        data-testid="chat-image-placeholder"
        aria-hidden="true"
        className={`animate-pulse motion-reduce:animate-none ${box.placeholder}`}
      />
    );
  }

  return (
    <>
      <button
        type="button"
        onClick={() => (onOpen ? onOpen() : setIsZoomed(true))}
        aria-label={alt ? `Preview ${alt}` : 'Preview image'}
        className={`block max-w-full cursor-zoom-in p-0 shadow-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background ${box.trigger || 'rounded-none border-0 bg-transparent'}`}
      >
        <img
          src={resolvedSrc}
          alt={alt || ''}
          decoding="async"
          className={`max-w-full transition-opacity hover:opacity-90 ${box.image}`}
        />
      </button>
      {isZoomed && (
        <ImageLightbox src={resolvedSrc} alt={alt} onClose={() => setIsZoomed(false)} />
      )}
    </>
  );
};

export default ChatMessageImage;
