import { EditorView } from '@codemirror/view';
import { unifiedMergeView } from '@codemirror/merge';
import type { Extension } from '@codemirror/state';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { usePaletteOps } from '../../../contexts/PaletteOpsContext';
import { shareableReference } from '../../document-sharing/share-contract';
import { PROTECTED_ROOT_SAVE_ERROR, useCodeEditorDocument } from '../hooks/useCodeEditorDocument';
import { useCodeEditorSettings } from '../hooks/useCodeEditorSettings';
import { useEditorKeyboardShortcuts } from '../hooks/useEditorKeyboardShortcuts';
import type { CodeEditorFile } from '../types/types';
import { createMinimapExtension, createScrollToFirstChunkExtension, getLanguageExtensions } from '../utils/editorExtensions';
import { getEditorStyles } from '../utils/editorStyles';
import { getOfficeFormat, isLegacyOfficeFile } from '../utils/officeDocument';
import { createEditorToolbarPanelExtension } from '../utils/editorToolbarPanel';
import { openHtmlPreviewTab } from '../utils/openHtmlPreviewTab';
import { isHtmlFile } from '../utils/previewableFile';
import { sameEditorFile } from '../utils/sameEditorFile';

import CodeEditorFooter from './subcomponents/CodeEditorFooter';
import CodeEditorHeader from './subcomponents/CodeEditorHeader';
import CodeEditorHtmlPreview from './subcomponents/CodeEditorHtmlPreview';
import CodeEditorLoadingState from './subcomponents/CodeEditorLoadingState';
import CodeEditorCloseConfirm from './subcomponents/CodeEditorCloseConfirm';
import CodeEditorSurface from './subcomponents/CodeEditorSurface';
import CodeEditorBinaryFile from './subcomponents/CodeEditorBinaryFile';
import CodeEditorMediaPreview from './subcomponents/CodeEditorMediaPreview';
import CodeEditorOfficePreview from './subcomponents/office/CodeEditorOfficePreview';

const BYTES_PER_MEGABYTE = 1024 * 1024;

type CodeEditorProps = {
  file: CodeEditorFile;
  /** Close request (X / Esc); the owner decides whether to prompt first. */
  onClose: () => void;
  /** Close unconditionally, discarding unsaved edits. Defaults to `onClose`. */
  onForceClose?: () => void;
  /** Reports whether the buffer holds unsaved edits. */
  onDirtyChange?: (dirty: boolean) => void;
  /** Show the unsaved-changes prompt (set by the owner of the close flow). */
  closePromptOpen?: boolean;
  /** Dismiss the prompt and keep the file open. */
  onCloseDismiss?: () => void;
  projectPath?: string;
  isSidebar?: boolean;
  isExpanded?: boolean;
  onToggleExpand?: (() => void) | null;
  onPopOut?: (() => void) | null;
};

export default function CodeEditor({
  file: requestedFile,
  onClose,
  onForceClose,
  onDirtyChange,
  closePromptOpen = false,
  onCloseDismiss,
  projectPath,
  isSidebar = false,
  isExpanded = false,
  onToggleExpand = null,
  onPopOut = null,
}: CodeEditorProps) {
  const { t, i18n } = useTranslation('codeEditor');
  const paletteOps = usePaletteOps();
  const [openedFull, setOpenedFull] = useState<CodeEditorFile | null>(null);
  const file = useMemo(() => openedFull && sameEditorFile(openedFull, requestedFile)
    ? { ...requestedFile, diffInfo: null } : requestedFile, [openedFull, requestedFile]);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [showDiff, setShowDiff] = useState(Boolean(file.diffInfo));
  const [previewActive, setPreviewActive] = useState(Boolean(file.openPreview));

  // The editor instance is reused across opened files, so each newly opened
  // file re-applies its requested initial view mode (preview vs. source).
  useEffect(() => {
    if (openedFull && !sameEditorFile(openedFull, requestedFile)) setOpenedFull(null);
    setPreviewActive(Boolean(file.openPreview));
    setShowDiff(Boolean(file.diffInfo));
  }, [file, openedFull, requestedFile]);

  const {
    isDarkMode,
    wordWrap,
    minimapEnabled,
    showLineNumbers,
    fontSize,
  } = useCodeEditorSettings();

  const {
    content,
    setContent,
    loading,
    saving,
    saveSuccess,
    saveError,
    isBinary,
    isSnapshot,
    isDirty,
    secretDeclined,
    secretAdminOnly,
    loadError,
    previewKind,
    fileProjectId,
    handleSave,
    handleDownload,
  } = useCodeEditorDocument({
    file,
    projectPath,
  });

  const isMarkdownFile = useMemo(() => {
    const extension = file.name.split('.').pop()?.toLowerCase();
    return extension === 'md' || extension === 'markdown';
  }, [file.name]);

  const isHtmlPreviewFile = isHtmlFile(file.name);

  // Relative to the project root, so the page's own files cannot resolve outside it.
  const htmlPage = useMemo(() => ({
    projectId: fileProjectId ?? '',
    filePath: projectPath && file.path.startsWith(`${projectPath}/`)
      ? file.path.slice(projectPath.length + 1) : file.path,
    sessionId: file.sessionId,
  }), [file.path, file.sessionId, fileProjectId, projectPath]);

  const openHtmlInNewTab = () => openHtmlPreviewTab(content, htmlPage, {
    title: file.name,
    loading: t('filePreview.loading'),
    tooLarge: t('htmlPreview.tooLarge'),
    failed: t('htmlPreview.failed'),
    incomplete: t('htmlPreview.incomplete'),
    linkPrompt: t('htmlPreview.linkPrompt'),
    unsupportedLink: t('htmlPreview.unsupportedLink'),
    openLink: t('htmlPreview.openLink'),
    dismiss: t('htmlPreview.dismiss'),
  });

  const minimapExtension = useMemo(
    () => (
      createMinimapExtension({
        file,
        showDiff,
        minimapEnabled,
        isDarkMode,
      })
    ),
    [file, isDarkMode, minimapEnabled, showDiff],
  );

  const scrollToFirstChunkExtension = useMemo(
    () => createScrollToFirstChunkExtension({ file, showDiff }),
    [file, showDiff],
  );

  const toolbarPanelExtension = useMemo(
    () => (
      createEditorToolbarPanelExtension({
        file,
        showDiff,
        isSidebar,
        isExpanded,
        onToggleDiff: () => setShowDiff((previous) => !previous),
        onPopOut,
        onToggleExpand,
        labels: {
          changes: t('toolbar.changes'),
          previousChange: t('toolbar.previousChange'),
          nextChange: t('toolbar.nextChange'),
          hideDiff: t('toolbar.hideDiff'),
          showDiff: t('toolbar.showDiff'),
          collapse: t('toolbar.collapse'),
          expand: t('toolbar.expand'),
        },
      })
    ),
    [file, isExpanded, isSidebar, onPopOut, onToggleExpand, showDiff, t],
  );

  const extensions = useMemo(() => {
    const allExtensions: Extension[] = [
      ...getLanguageExtensions(file.name),
      ...toolbarPanelExtension,
    ];

    if (file.diffInfo && showDiff && file.diffInfo.old_string !== undefined) {
      allExtensions.push(
        unifiedMergeView({
          original: file.diffInfo.old_string,
          mergeControls: false,
          highlightChanges: true,
          syntaxHighlightDeletions: false,
          gutter: true,
        }),
      );
      allExtensions.push(...minimapExtension);
      allExtensions.push(...scrollToFirstChunkExtension);
    }

    if (wordWrap) {
      allExtensions.push(EditorView.lineWrapping);
    }

    return allExtensions;
  }, [
    file.diffInfo,
    file.name,
    minimapExtension,
    scrollToFirstChunkExtension,
    showDiff,
    toolbarPanelExtension,
    wordWrap,
  ]);

  useEffect(() => {
    onDirtyChange?.(isDirty);
  }, [isDirty, onDirtyChange]);
  useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);

  const forceClose = onForceClose ?? onClose;
  const handleSaveAndClose = useCallback(async () => {
    if (await handleSave()) {
      forceClose();
    } else {
      // Save failed: keep the file open; the error banner explains why.
      onCloseDismiss?.();
    }
  }, [forceClose, handleSave, onCloseDismiss]);

  useEditorKeyboardShortcuts({
    onSave: handleSave,
    onClose,
    dependency: content,
  });

  if (loading) {
    return (
      <CodeEditorLoadingState
        isDarkMode={isDarkMode}
        isSidebar={isSidebar}
        loadingText={t('loading', { fileName: file.name })}
      />
    );
  }

  // Natively previewable media (image/pdf/audio/video) is rendered inline
  // instead of showing the generic "cannot be displayed" placeholder.
  // Chat links already carry a decoded relative path. Reuse those bounds
  // without normalizing arbitrary paths or changing the editor's target.
  const canPreviewProjectCopy = Boolean(file.projectId && file.sessionId && !file.diffInfo)
    && (isHtmlPreviewFile || previewKind === 'pdf')
    && file.path.split('/').pop() === file.name
    && shareableReference(file.path) === file.path;
  const htmlUnavailable = canPreviewProjectCopy && isHtmlPreviewFile && loadError?.kind === 'fileNotFound';
  if (previewKind || htmlUnavailable) {
    return (
      <CodeEditorMediaPreview
        key={JSON.stringify([fileProjectId, file.sessionId, file.path, canPreviewProjectCopy])}
        file={file}
        kind={previewKind ?? 'html'}
        canPreviewProjectCopy={canPreviewProjectCopy}
        projectId={fileProjectId}
        isSidebar={isSidebar}
        isFullscreen={isFullscreen}
        onClose={onClose}
        onToggleFullscreen={() => setIsFullscreen((previous) => !previous)}
        labels={{
          loading: t('filePreview.loading', 'Loading preview...'),
          error: t('filePreview.error', 'Unable to display this file.'),
          openInNewTab: t('filePreview.openInNewTab', 'Open in new tab'),
          fullscreen: t('actions.fullscreen', 'Fullscreen'),
          exitFullscreen: t('actions.exitFullscreen', 'Exit fullscreen'),
          close: t('actions.close', 'Close'),
        }}
      />
    );
  }

  // Office documents (Word, spreadsheets, presentations, OpenDocument) get a
  // read-only preview. Keyed by path so a file switch never shows the
  // previous file's content.
  const officeFormat = getOfficeFormat(file.name);
  if (officeFormat && !secretDeclined) {
    return (
      <CodeEditorOfficePreview
        key={`${fileProjectId ?? ''}:${file.path}`}
        file={file}
        format={officeFormat}
        projectId={fileProjectId}
        isSidebar={isSidebar}
        isFullscreen={isFullscreen}
        isDarkMode={isDarkMode}
        onClose={onClose}
        onToggleFullscreen={() => setIsFullscreen((previous) => !previous)}
      />
    );
  }

  // Binary file display; also used when the user declined to open a secrets
  // file (B-1593), or when the text could not be loaded (B-1644), so no empty
  // buffer can be typed into and saved over the real file.
  // Legacy Office files (doc/xls/ppt) explain that they are download-only.
  if (isBinary || secretDeclined || loadError) {
    const isLegacyOffice = !secretDeclined && !loadError && isLegacyOfficeFile(file.name);
    let binaryScreenTitle = t('binaryFile.title', 'Binary File');
    let binaryScreenMessage = t('binaryFile.message', 'The file "{{fileName}}" cannot be displayed in the text editor because it is a binary file.', { fileName: file.name });
    if (loadError?.kind === 'tooLarge') {
      binaryScreenTitle = t('loadError.tooLargeTitle');
      binaryScreenMessage = loadError.maxBytes
        ? t('loadError.tooLargeMessage', {
          fileName: file.name,
          maxSize: new Intl.NumberFormat(i18n.language).format(Math.round(loadError.maxBytes / BYTES_PER_MEGABYTE)),
        })
        : t('loadError.tooLargeMessageNoLimit', { fileName: file.name });
    } else if (loadError?.kind === 'protectedRoot') {
      binaryScreenTitle = t('common:fileTree.forbiddenRootTitle');
      binaryScreenMessage = t(loadError.reason === 'home' ? 'common:fileTree.forbiddenRootHome' : 'common:fileTree.forbiddenRootSecret');
    } else if (loadError) {
      binaryScreenTitle = t('loadError.failedTitle');
      binaryScreenMessage = t('loadError.failedMessage', { fileName: file.name });
    } else if (secretAdminOnly) {
      binaryScreenTitle = t('common:secretFile.title', 'Secrets file');
      binaryScreenMessage = t('common:secretFile.adminOnly', { fileName: file.name });
    } else if (secretDeclined) {
      binaryScreenTitle = t('common:secretFile.title', 'Secrets file');
      binaryScreenMessage = t('common:secretFile.declined', 'Not opened: this is a secrets file and opening it was not confirmed.');
    } else if (isLegacyOffice) {
      binaryScreenTitle = t('officePreview.legacyTitle');
      binaryScreenMessage = t('officePreview.legacyMessage', { fileName: file.name });
    }
    return (
      <CodeEditorBinaryFile
        file={file}
        projectId={fileProjectId}
        isSidebar={isSidebar}
        isFullscreen={isFullscreen}
        onClose={onClose}
        onToggleFullscreen={() => setIsFullscreen((previous) => !previous)}
        title={binaryScreenTitle}
        message={binaryScreenMessage}
      />
    );
  }

  const outerContainerClassName = isSidebar
    ? 'w-full h-full flex flex-col'
    : `fixed inset-0 z-[9999] md:bg-black/50 md:flex md:items-center md:justify-center md:p-4 ${isFullscreen ? 'md:p-0' : ''}`;

  const innerContainerClassName = isSidebar
    ? 'bg-background flex flex-col w-full h-full'
    : `bg-background shadow-2xl flex flex-col w-full h-full md:rounded-lg md:shadow-2xl${
      isFullscreen ? ' md:w-full md:h-full md:rounded-none' : ' md:w-full md:max-w-6xl md:h-[80vh] md:max-h-[80vh]'
    }`;

  return (
    <>
      <style>{getEditorStyles(isDarkMode)}</style>
      <div className={outerContainerClassName}>
        <div className={innerContainerClassName}>
          <CodeEditorHeader
            file={file}
            shareProjectId={fileProjectId}
            isSidebar={isSidebar}
            isFullscreen={isFullscreen}
            hasPreview={isMarkdownFile || isHtmlPreviewFile}
            previewActive={previewActive}
            saving={saving}
            saveSuccess={saveSuccess}
            onTogglePreview={() => setPreviewActive((previous) => !previous)}
            onOpenInNewTab={isHtmlPreviewFile && previewActive ? openHtmlInNewTab : undefined}
            onOpenSettings={() => paletteOps.openSettings('appearance')}
            readOnly={isSnapshot}
            onDownload={handleDownload}
            onSave={handleSave}
            onToggleFullscreen={() => setIsFullscreen((previous) => !previous)}
            onClose={onClose}
            labels={{
              showingChanges: t('header.showingChanges'),
              showSource: t(isHtmlPreviewFile ? 'actions.editHtml' : 'actions.editMarkdown'),
              showPreview: t(isHtmlPreviewFile ? 'actions.previewHtml' : 'actions.previewMarkdown'),
              openInNewTab: t('actions.openHtmlInNewTab'),
              settings: t('toolbar.settings'),
              download: t('actions.download'),
              save: t('actions.save'),
              saving: t('actions.saving'),
              saved: t('actions.saved'),
              fullscreen: t('actions.fullscreen'),
              exitFullscreen: t('actions.exitFullscreen'),
              close: t('actions.close'),
            }}
          />

          {saveError && (
            <div className="border-b border-red-200 bg-red-50 px-3 py-1.5 text-xs text-red-700 dark:border-red-900/40 dark:bg-red-900/20 dark:text-red-300">
              {saveError === PROTECTED_ROOT_SAVE_ERROR ? t('common:fileTree.forbiddenRootSave') : saveError}
            </div>
          )}

          {closePromptOpen && !isSnapshot && (
            <CodeEditorCloseConfirm
              fileName={file.name}
              saving={saving}
              onSave={handleSaveAndClose}
              onDiscard={forceClose}
              onCancel={onCloseDismiss ?? (() => undefined)}
            />
          )}

          <div className="flex-1 overflow-hidden">
            {isHtmlPreviewFile && previewActive ? (
              <CodeEditorHtmlPreview
                content={content}
                page={htmlPage}
                fileName={file.name}
                onShowSource={() => setPreviewActive(false)}
              />
            ) : (
              <CodeEditorSurface
                key={isSnapshot ? 'comparison' : 'document'}
                readOnly={isSnapshot}
                content={content}
                onChange={setContent}
                markdownPreview={previewActive}
                isMarkdownFile={isMarkdownFile}
                isDarkMode={isDarkMode}
                fontSize={fontSize}
                showLineNumbers={showLineNumbers}
                extensions={extensions}
              />
            )}
          </div>

          <CodeEditorFooter
            content={content}
            linesLabel={t('footer.lines')}
            charactersLabel={t('footer.characters')}
            shortcutsLabel={isSnapshot ? t('footer.readOnly') : t('footer.shortcuts')}
            openFullLabel={t('actions.openFullFile')}
            onOpenFull={isSnapshot ? () => setOpenedFull(requestedFile) : undefined}
          />
        </div>
      </div>
    </>
  );
}
