import { useEffect, useState } from 'react';

import type { HtmlPreviewPage } from '../utils/htmlPreviewAssets';
import { PreviewTooLargeError } from '../utils/office/readBounded';
import type { PreparedPage } from '../utils/prepareHtmlPreview';

export type HtmlPreviewState =
  | { status: 'loading' | 'empty' | 'tooLarge' | 'failed' }
  | { status: 'ready'; page: PreparedPage };

/** Prepares `content` for the preview frame; a changed page replaces the shown one when ready. */
export function useHtmlPreview(content: string, page: HtmlPreviewPage): HtmlPreviewState {
  const [state, setState] = useState<HtmlPreviewState>({ status: 'loading' });

  useEffect(() => {
    if (!content.trim()) {
      setState({ status: 'empty' });
      return undefined;
    }
    const controller = new AbortController();
    const prepare = async () => {
      const { prepareHtmlPreview } = await import('../utils/prepareHtmlPreview');
      return prepareHtmlPreview(content, page, controller.signal);
    };
    const show = (next: HtmlPreviewState) => {
      if (!controller.signal.aborted) setState(next);
    };
    setState(previous => (previous.status === 'ready' ? previous : { status: 'loading' }));
    prepare().then(
      prepared => show({ status: 'ready', page: prepared }),
      error => show({ status: error instanceof PreviewTooLargeError ? 'tooLarge' : 'failed' }),
    );
    return () => controller.abort();
  }, [content, page]);

  return state;
}
