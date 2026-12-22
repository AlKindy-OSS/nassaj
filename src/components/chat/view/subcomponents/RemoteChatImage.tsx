import { useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { useRemoteImages } from '../../../../hooks/useRemoteImages';

import { ImageNotice } from './ChatMessageImage';

const MAX_BYTES = 10 * 1024 * 1024;
const RASTER = /^image\/(png|jpeg|webp|gif|avif)$/i;

async function loadRaster(href: string, signal: AbortSignal): Promise<Blob> {
  const response = await fetch(href, {
    signal, mode: 'cors', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer',
  });
  const type = response.headers.get('Content-Type')?.split(';')[0].trim();
  if (!response.ok || !response.body || !type || !RASTER.test(type)) {
    await response.body?.cancel();
    throw new Error('Invalid image');
  }
  const reader = response.body.getReader();
  const chunks: BlobPart[] = [];
  let size = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) return new Blob(chunks, { type });
    size += value.byteLength;
    if (size > MAX_BYTES) {
      await reader.cancel();
      throw new Error('Image too large');
    }
    chunks.push(value);
  }
}

type DisplayImage = (blobUrl: string) => ReactNode;

function PermittedImage({ href, display }: { href: string; display: DisplayImage }) {
  const { t } = useTranslation('chat');
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    let objectUrl: string | undefined;
    loadRaster(href, controller.signal).then(blob => {
      if (controller.signal.aborted) return;
      objectUrl = URL.createObjectURL(blob);
      setSrc(objectUrl);
    }).catch(() => {
      if (!controller.signal.aborted) setSrc('');
    });
    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [href]);
  if (src === null) return <span role="status">{t('remoteImage.loading')}</span>;
  if (!src) return <ImageNotice message={t('remoteImage.failed', { defaultValue: 'تعذّر تحميل الصورة الخارجية' })} />;
  return display(src);
}

/** The only path from an eligible external URL to a displayable, revocable local blob. */
export function RemoteChatImage({ url, display }: { url: URL; display: DisplayImage }) {
  const { t } = useTranslation('chat');
  const { mode, origins, allow, accountKey } = useRemoteImages();
  if (!accountKey || mode === 'off') {
    return <ImageNotice message={t('remoteImage.disabled', { defaultValue: 'الروابط البعيدة معطّلة' })} />;
  }
  if (mode === 'ask' && !origins.includes(url.origin)) {
    return (
      <span className="inline-flex max-w-full flex-wrap items-center gap-2 text-sm">
        <bdi dir="ltr" className="min-w-0 text-muted-foreground [overflow-wrap:anywhere]">{url.hostname}</bdi>
        <button
          type="button"
          className="min-h-11 rounded-md border border-border px-3 text-start text-foreground hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
          onClick={event => {
            event.preventDefault();
            event.stopPropagation();
            allow(url.origin);
          }}
        >
          {t('remoteImage.allow', { defaultValue: 'السماح دائمًا لهذا الموقع' })}
          <bdi className="sr-only" dir="ltr">{url.hostname}</bdi>
        </button>
      </span>
    );
  }
  return <PermittedImage key={accountKey + ':' + url.href} href={url.href} display={display} />;
}
