import { useTranslation } from 'react-i18next';

import { useHtmlPreview } from '../../hooks/useHtmlPreview';
import type { HtmlPreviewPage } from '../../utils/htmlPreviewAssets';

import HtmlPreviewFrame, { HtmlPreviewNotice } from './HtmlPreviewFrame';

type CodeEditorHtmlPreviewProps = {
  content: string;
  page: HtmlPreviewPage;
  fileName: string;
  onShowSource: () => void;
};

/** The rendered page shown in the editor pane in place of its source. */
export default function CodeEditorHtmlPreview({ content, page, fileName, onShowSource }: CodeEditorHtmlPreviewProps) {
  const { t } = useTranslation('codeEditor');
  const state = useHtmlPreview(content, page);

  if (state.status === 'ready') {
    return (
      <HtmlPreviewFrame
        page={state.page}
        title={t('htmlPreview.frameTitle', { fileName })}
        onShowSource={onShowSource}
      />
    );
  }
  if (state.status === 'loading') {
    return (
      <div role="status" className="flex h-full items-center justify-center p-4 text-sm text-muted-foreground">
        {t('filePreview.loading')}
      </div>
    );
  }
  return <HtmlPreviewNotice message={t(`htmlPreview.${state.status}`)} onShowSource={onShowSource} />;
}
