import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import {
  HTML_PREVIEW_SANDBOX, watchFrameLinks, type FrameLinkRequest, type FrameLinks,
} from '../../utils/htmlPreviewFrame';
import type { PreparedPage } from '../../utils/prepareHtmlPreview';

const ACTION_BUTTON = 'min-h-11 rounded-md border border-border px-4 py-2 text-sm font-medium text-foreground hover:bg-accent focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring';

type HtmlPreviewNoticeProps = { message: string; onReload?: () => void; onShowSource?: () => void };

/** Explains why no page is shown, with the ways back that apply. */
export function HtmlPreviewNotice({ message, onReload, onShowSource }: HtmlPreviewNoticeProps) {
  const { t } = useTranslation('codeEditor');
  return (
    <div className="flex h-full w-full flex-col items-center justify-center gap-4 overflow-auto p-4 text-center">
      <p role="alert" className="max-w-prose text-sm leading-relaxed text-foreground">{message}</p>
      <div className="flex flex-wrap justify-center gap-2">
        {onReload && (
          <button type="button" onClick={onReload} className={ACTION_BUTTON}>{t('htmlPreview.reload')}</button>
        )}
        {onShowSource && (
          <button type="button" onClick={onShowSource} className={ACTION_BUTTON}>{t('htmlPreview.showSource')}</button>
        )}
      </div>
    </div>
  );
}

type LinkBarProps = { request: FrameLinkRequest; links: FrameLinks };

/** Shows the whole address the page asks for; only the person's click on the link opens it. */
function LinkBar({ request: { href }, links }: LinkBarProps) {
  const { t } = useTranslation('codeEditor');
  return (
    <div className="flex flex-wrap items-center gap-2 border-t border-border bg-background px-3 py-2 text-sm text-foreground">
      <p className="min-w-0 flex-1 basis-48">
        {t(href ? 'htmlPreview.linkPrompt' : 'htmlPreview.unsupportedLink')}
        {href && (
          <span dir="ltr" className="block max-h-20 overflow-y-auto break-all font-mono text-xs"><bdi>{href}</bdi></span>
        )}
      </p>
      {href && (
        <a
          href={href}
          target="_blank"
          rel="noopener noreferrer"
          onClick={links.confirm}
          className={`${ACTION_BUTTON} inline-flex items-center`}
        >
          {t('htmlPreview.openLink')}
        </a>
      )}
      <button type="button" onClick={links.close} className={ACTION_BUTTON}>{t('htmlPreview.dismiss')}</button>
    </div>
  );
}

type SandboxedPageProps = { page: PreparedPage; title: string; onLeave: () => void };

function SandboxedPage({ page: { srcDoc, incomplete }, title, onLeave }: SandboxedPageProps) {
  const { t } = useTranslation('codeEditor');
  const frameRef = useRef<HTMLIFrameElement>(null);
  const loadedRef = useRef<string | null>(null);
  const linksRef = useRef<FrameLinks | null>(null);
  const [request, setRequest] = useState<FrameLinkRequest | null>(null);
  useEffect(() => {
    if (!frameRef.current) return undefined;
    const links = watchFrameLinks(window, frameRef.current, setRequest);
    linksRef.current = links;
    return links.stop;
  }, []);

  // A second load of the same document means the page moved away from it.
  const handleLoad = () => {
    if (loadedRef.current === srcDoc) onLeave();
    loadedRef.current = srcDoc;
  };

  return (
    <div className="flex h-full w-full flex-col">
      <iframe
        ref={frameRef}
        title={title}
        sandbox={HTML_PREVIEW_SANDBOX}
        referrerPolicy="no-referrer"
        srcDoc={srcDoc}
        onLoad={handleLoad}
        // Pages assume the browser's white canvas, whatever theme Nassaj uses.
        className="block min-h-0 w-full flex-1 border-0 bg-white"
      />
      {incomplete && (
        <p role="status" className="border-t border-border bg-background px-3 py-1.5 text-xs text-muted-foreground">
          {t('htmlPreview.incomplete')}
        </p>
      )}
      <div aria-live="polite">
        {request && linksRef.current && <LinkBar request={request} links={linksRef.current} />}
      </div>
    </div>
  );
}

type HtmlPreviewFrameProps = { page: PreparedPage; title: string; onShowSource?: () => void };

/** The one frame every rendered project page is shown in; `page` comes from prepareHtmlPreview. */
export default function HtmlPreviewFrame({ page, title, onShowSource }: HtmlPreviewFrameProps) {
  const { t } = useTranslation('codeEditor');
  const [leftPage, setLeftPage] = useState<PreparedPage | null>(null);
  if (leftPage === page) {
    return (
      <HtmlPreviewNotice
        message={t('htmlPreview.leftPage')}
        onReload={() => setLeftPage(null)}
        onShowSource={onShowSource}
      />
    );
  }
  return <SandboxedPage page={page} title={title} onLeave={() => setLeftPage(page)} />;
}
