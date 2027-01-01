import { Code2, Download, ExternalLink, Eye, Maximize2, Minimize2, Save, Settings as SettingsIcon, X } from 'lucide-react';

import type { CodeEditorFile } from '../../types/types';
import DocumentShareButton from '../../../document-sharing/DocumentShareButton';

type CodeEditorHeaderProps = {
  file: CodeEditorFile;
  shareProjectId?: string;
  isSidebar: boolean;
  isFullscreen: boolean;
  hasPreview: boolean;
  previewActive: boolean;
  readOnly?: boolean;
  saving: boolean;
  saveSuccess: boolean;
  onTogglePreview: () => void;
  onOpenInNewTab?: () => void;
  onOpenSettings: () => void;
  onDownload: () => void;
  onSave: () => void;
  onToggleFullscreen: () => void;
  onClose: () => void;
  labels: {
    showingChanges: string;
    showSource: string;
    showPreview: string;
    openInNewTab: string;
    settings: string;
    download: string;
    save: string;
    saving: string;
    saved: string;
    fullscreen: string;
    exitFullscreen: string;
    close: string;
  };
};

export default function CodeEditorHeader({
  file,
  shareProjectId,
  isSidebar,
  isFullscreen,
  hasPreview,
  previewActive,
  readOnly,
  saving,
  saveSuccess,
  onTogglePreview,
  onOpenInNewTab,
  onOpenSettings,
  onDownload,
  onSave,
  onToggleFullscreen,
  onClose,
  labels,
}: CodeEditorHeaderProps) {
  const previewTitle = previewActive ? labels.showSource : labels.showPreview;
  const saveTitle = saveSuccess ? labels.saved : saving ? labels.saving : labels.save;

  return (
    <div className="app-top-rail flex min-w-0 flex-shrink-0 items-center justify-between gap-2 px-3">
      {/* File info - can shrink */}
      <div className="flex min-w-0 flex-1 shrink items-center gap-2">
        <div className="min-w-0 shrink">
          <div className="flex min-w-0 items-center gap-2">
            <h3 className="truncate text-sm font-medium text-foreground">{file.name}</h3>
            {file.diffInfo && (
              <span className="shrink-0 whitespace-nowrap rounded bg-blue-100 px-1.5 py-0.5 text-[10px] text-blue-600 dark:bg-blue-900 dark:text-blue-300">
                {labels.showingChanges}
              </span>
            )}
          </div>
          <p className="truncate text-xs text-muted-foreground">{file.path}</p>
        </div>
      </div>

      {/* Buttons - don't shrink, always visible */}
      <div className="flex shrink-0 items-center gap-0.5">
        <DocumentShareButton projectId={shareProjectId} filePath={file.path} />
        {hasPreview && (
          <button
            type="button"
            onClick={onTogglePreview}
            className={`flex items-center justify-center rounded-md p-1.5 transition-colors ${
              previewActive
                ? 'bg-blue-50 text-blue-600 dark:bg-blue-900/30 dark:text-blue-400'
                : 'text-muted-foreground hover:bg-accent hover:text-foreground'
            }`}
            aria-label={previewTitle}
            title={previewTitle}
          >
            {previewActive ? <Code2 className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
          </button>
        )}

        {onOpenInNewTab && (
          <button
            type="button"
            onClick={onOpenInNewTab}
            className="flex items-center justify-center rounded-md p-1.5 text-muted-foreground hover:bg-accent hover:text-foreground"
            aria-label={labels.openInNewTab}
            title={labels.openInNewTab}
          >
            <ExternalLink aria-hidden="true" className="h-4 w-4" />
          </button>
        )}

        <button
          type="button"
          onClick={onOpenSettings}
          className="flex items-center justify-center rounded-md p-1.5 text-muted-foreground hover:bg-accent hover:text-foreground"
          title={labels.settings}
        >
          <SettingsIcon className="h-4 w-4" />
        </button>

        <button
          type="button"
          onClick={onDownload}
          className="flex items-center justify-center rounded-md p-1.5 text-muted-foreground hover:bg-accent hover:text-foreground"
          title={labels.download}
        >
          <Download className="h-4 w-4" />
        </button>

        {!readOnly && (
          <>
            <button
              type="button"
              onClick={onSave}
              disabled={saving}
              className={`flex items-center justify-center rounded-md p-1.5 transition-colors disabled:opacity-50 ${
                saveSuccess
                  ? 'bg-green-50 text-green-600 dark:bg-green-900/30 dark:text-green-400'
                  : 'text-muted-foreground hover:bg-accent hover:text-foreground'
              }`}
              title={saveTitle}
            >
              {saveSuccess ? (
                <svg className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
                </svg>
              ) : (
                <Save className="h-4 w-4" />
              )}
            </button>
          </>
        )}

        {!isSidebar && (
          <button
            type="button"
            onClick={onToggleFullscreen}
            className="flex items-center justify-center rounded-md p-1.5 text-muted-foreground hover:bg-accent hover:text-foreground"
            title={isFullscreen ? labels.exitFullscreen : labels.fullscreen}
          >
            {isFullscreen ? <Minimize2 className="h-4 w-4" /> : <Maximize2 className="h-4 w-4" />}
          </button>
        )}

        <button
          type="button"
          onClick={onClose}
          className="flex items-center justify-center rounded-md p-1.5 text-muted-foreground hover:bg-accent hover:text-foreground"
          title={labels.close}
        >
          <X className="h-4 w-4" />
        </button>
      </div>
    </div>
  );
}
