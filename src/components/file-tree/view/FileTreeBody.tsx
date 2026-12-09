import type { ReactNode, RefObject } from 'react';
import { AlertTriangle, Folder, Search, ShieldAlert } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { FileTreeDataError } from '../hooks/useFileTreeData';
import type { FileTreeNode, FileTreeViewMode } from '../types/types';
import FileTreeEmptyState from './FileTreeEmptyState';
import FileTreeList from './FileTreeList';
import {
  ProtectedRootUnlockAction,
  ProtectedRootUnlockedBanner,
  type ProtectedRootUnlockView,
} from './ProtectedRootControls';

type FileTreeBodyProps = {
  files: FileTreeNode[];
  filteredFiles: FileTreeNode[];
  searchQuery: string;
  viewMode: FileTreeViewMode;
  /** Set when the file list failed to load; takes priority over the empty state. */
  error?: FileTreeDataError;
  /** Only meaningful when `error === 'tooLarge'`: the server's max entry count. */
  limit?: number | null;
  /** ADR-244: unlock action and read-only banner for a protected root. */
  protectedRoot?: ProtectedRootUnlockView;
  expandedDirs: Set<string>;
  onItemClick: (item: FileTreeNode) => void;
  renderFileIcon: (filename: string) => ReactNode;
  formatFileSize: (bytes?: number) => string;
  formatRelativeTime: (date?: string) => string;
  onRename?: (item: FileTreeNode) => void;
  onDelete?: (item: FileTreeNode) => void;
  onNewFile?: (path: string) => void;
  onNewFolder?: (path: string) => void;
  onCopyPath?: (item: FileTreeNode) => void;
  onDownload?: (item: FileTreeNode) => void;
  onRefresh?: () => void;
  // Rename state for inline editing
  renamingItem?: FileTreeNode | null;
  renameValue?: string;
  setRenameValue?: (value: string) => void;
  handleConfirmRename?: () => void;
  handleCancelRename?: () => void;
  renameInputRef?: RefObject<HTMLInputElement>;
  operationLoading?: boolean;
};

export default function FileTreeBody({
  files,
  filteredFiles,
  searchQuery,
  viewMode,
  error = null,
  limit = null,
  protectedRoot,
  expandedDirs,
  onItemClick,
  renderFileIcon,
  formatFileSize,
  formatRelativeTime,
  onRename,
  onDelete,
  onNewFile,
  onNewFolder,
  onCopyPath,
  onDownload,
  onRefresh,
  renamingItem,
  renameValue,
  setRenameValue,
  handleConfirmRename,
  handleCancelRename,
  renameInputRef,
  operationLoading,
}: FileTreeBodyProps) {
  const { t } = useTranslation();

  return (
    <>
      {!error && protectedRoot && <ProtectedRootUnlockedBanner view={protectedRoot} />}
      {error === 'tooLarge' ? (
        <FileTreeEmptyState
          icon={AlertTriangle}
          title={
            limit == null
              ? t('fileTree.tooLargeNoLimit')
              : t('fileTree.tooLarge', { limit })
          }
          description={t('fileTree.checkProjectPath')}
        />
      ) : error === 'forbiddenSecret' || error === 'forbiddenHome' ? (
        <FileTreeEmptyState
          icon={ShieldAlert}
          title={t('fileTree.forbiddenRootTitle')}
          description={t(
            error === 'forbiddenHome' ? 'fileTree.forbiddenRootHome' : 'fileTree.forbiddenRootSecret',
          )}
        >
          {protectedRoot && <ProtectedRootUnlockAction view={protectedRoot} />}
        </FileTreeEmptyState>
      ) : error === 'loadFailed' ? (
        <FileTreeEmptyState
          icon={AlertTriangle}
          title={t('fileTree.loadFailed')}
          description={t('fileTree.checkProjectPath')}
        />
      ) : files.length === 0 ? (
        <FileTreeEmptyState
          icon={Folder}
          title={t('fileTree.noFilesFound')}
          description={t('fileTree.checkProjectPath')}
        />
      ) : filteredFiles.length === 0 && searchQuery ? (
        <FileTreeEmptyState
          icon={Search}
          title={t('fileTree.noMatchesFound')}
          description={t('fileTree.tryDifferentSearch')}
        />
      ) : (
        <FileTreeList
          items={filteredFiles}
          viewMode={viewMode}
          expandedDirs={expandedDirs}
          onItemClick={onItemClick}
          renderFileIcon={renderFileIcon}
          formatFileSize={formatFileSize}
          formatRelativeTime={formatRelativeTime}
          onRename={onRename}
          onDelete={onDelete}
          onNewFile={onNewFile}
          onNewFolder={onNewFolder}
          onCopyPath={onCopyPath}
          onDownload={onDownload}
          onRefresh={onRefresh}
          renamingItem={renamingItem}
          renameValue={renameValue}
          setRenameValue={setRenameValue}
          handleConfirmRename={handleConfirmRename}
          handleCancelRename={handleCancelRename}
          renameInputRef={renameInputRef}
          operationLoading={operationLoading}
        />
      )}
    </>
  );
}
