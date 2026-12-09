import { useEffect, useState, type ReactNode, type RefObject } from 'react';
import { ChevronRight, Folder, FolderOpen, KeyRound, Lock } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { cn } from '../../../lib/utils';
import { useOptionalAuth } from '../../auth';
import type { FileTreeNode as FileTreeNodeType, FileTreeViewMode } from '../types/types';
import { Input } from '../../../shared/view/ui';
import FileContextMenu from './FileContextMenu';

type FileTreeNodeProps = {
  item: FileTreeNodeType;
  level: number;
  viewMode: FileTreeViewMode;
  expandedDirs: Set<string>;
  onItemClick: (item: FileTreeNodeType) => void;
  renderFileIcon: (filename: string) => ReactNode;
  formatFileSize: (bytes?: number) => string;
  formatRelativeTime: (date?: string) => string;
  onRename?: (item: FileTreeNodeType) => void;
  onDelete?: (item: FileTreeNodeType) => void;
  onNewFile?: (path: string) => void;
  onNewFolder?: (path: string) => void;
  onCopyPath?: (item: FileTreeNodeType) => void;
  onDownload?: (item: FileTreeNodeType) => void;
  onRefresh?: () => void;
  // Rename state for inline editing
  renamingItem?: FileTreeNodeType | null;
  renameValue?: string;
  setRenameValue?: (value: string) => void;
  handleConfirmRename?: () => void;
  handleCancelRename?: () => void;
  renameInputRef?: RefObject<HTMLInputElement>;
  operationLoading?: boolean;
};

type TreeItemIconProps = {
  item: FileTreeNodeType;
  isOpen: boolean;
  renderFileIcon: (filename: string) => ReactNode;
};

/** ADR-244: a service-secret entry inside an unlocked root; listed, never opened. */
const isProtectedItem = (item: FileTreeNodeType) => item.protected === true;
const PROTECTED_HINT_MS = 3000;

function ProtectedItemIcon() {
  const { t } = useTranslation();
  const label = t('fileTree.protectedItemLabel');
  return (
    <span className="ms-[18px] flex flex-shrink-0 items-center" role="img" aria-label={label} title={label}>
      <Lock className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
    </span>
  );
}

function TreeItemIcon({ item, isOpen, renderFileIcon }: TreeItemIconProps) {
  if (isProtectedItem(item)) {
    return <ProtectedItemIcon />;
  }
  if (item.type === 'directory') {
    return (
      <span className="flex flex-shrink-0 items-center gap-0.5">
        <ChevronRight
          className={cn(
            'w-3.5 h-3.5 text-muted-foreground/70 transition-transform duration-150',
            isOpen && 'rotate-90',
          )}
        />
        {isOpen ? (
          <FolderOpen className="h-4 w-4 flex-shrink-0 text-blue-500" />
        ) : (
          <Folder className="h-4 w-4 flex-shrink-0 text-muted-foreground" />
        )}
      </span>
    );
  }

  return <span className="ms-[18px] flex flex-shrink-0 items-center">{renderFileIcon(item.name)}</span>;
}

/**
 * The item name, plus a key mark on secrets files (B-1593: the server flags
 * `.env*` and SQLite files; opening one asks for confirmation). B-1825: only an
 * owner/admin may open one, so a member's badge says it is reserved for them.
 */
function TreeItemName({ item, className }: { item: FileTreeNodeType; className: string }) {
  const { t } = useTranslation();
  const role = useOptionalAuth()?.user?.role;
  const badge = role === 'owner' || role === 'admin' ? t('secretFile.badge') : t('secretFile.badgeAdminOnly');
  return (
    <>
      <span className={className}>{item.name}</span>
      {item.secretFile === true && (
        <span className="flex flex-shrink-0 items-center" role="img" aria-label={badge} title={badge}>
          <KeyRound className="h-3 w-3 text-amber-500" aria-hidden="true" />
        </span>
      )}
    </>
  );
}

export default function FileTreeNode({
  item,
  level,
  viewMode,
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
}: FileTreeNodeProps) {
  const { t } = useTranslation();
  const isProtected = isProtectedItem(item);
  const isDirectory = item.type === 'directory' && !isProtected;
  const isOpen = isDirectory && expandedDirs.has(item.path);
  // A click on a protected entry explains itself briefly instead of opening it.
  const [protectedHint, setProtectedHint] = useState(false);
  useEffect(() => {
    if (!protectedHint) return undefined;
    const timer = setTimeout(() => setProtectedHint(false), PROTECTED_HINT_MS);
    return () => clearTimeout(timer);
  }, [protectedHint]);
  const hasChildren = Boolean(isDirectory && item.children && item.children.length > 0);
  const isRenaming = renamingItem?.path === item.path;

  const nameClassName = cn(
    'text-[13px] leading-tight truncate',
    isProtected ? 'text-muted-foreground' : isDirectory ? 'font-medium text-foreground' : 'text-foreground/90',
  );

  // View mode only changes the row layout; selection, expansion, and recursion stay shared.
  // Depth is expressed with logical properties throughout (`border-s`, and the
  // `paddingInlineStart` below) so the hierarchy indent grows away from the same
  // edge the text starts at — under RTL a physical `border-l`/`paddingLeft` would
  // drift left while the name and icons sit right.
  const rowClassName = cn(
    viewMode === 'detailed'
      ? 'group grid grid-cols-12 gap-2 py-[3px] pe-2 hover:bg-accent/60 cursor-pointer items-center rounded-sm transition-colors duration-100'
      : viewMode === 'compact'
      ? 'group flex items-center justify-between py-[3px] pe-2 hover:bg-accent/60 cursor-pointer rounded-sm transition-colors duration-100'
      : 'group flex items-center gap-1.5 py-[3px] pe-2 cursor-pointer rounded-sm hover:bg-accent/60 transition-colors duration-100',
    isDirectory && isOpen && 'border-s-2 border-primary/30',
    (isDirectory && !isOpen) || !isDirectory ? 'border-s-2 border-transparent' : '',
  );

  // Indent for this depth level, applied on the inline-start edge.
  const indentStyle = { paddingInlineStart: `${level * 16 + 4}px` };

  // Render rename input if this item is being renamed
  if (isRenaming && setRenameValue && handleConfirmRename && handleCancelRename) {
    return (
      <div
        className={cn(rowClassName, 'bg-accent/30')}
        style={indentStyle}
        onClick={(e) => e.stopPropagation()}
      >
        <TreeItemIcon item={item} isOpen={isOpen} renderFileIcon={renderFileIcon} />
        <Input
          ref={renameInputRef}
          type="text"
          value={renameValue || ''}
          onChange={(e) => setRenameValue(e.target.value)}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === 'Enter') handleConfirmRename();
            if (e.key === 'Escape') handleCancelRename();
          }}
          onBlur={() => {
            setTimeout(() => {
              handleConfirmRename();
            }, 100);
          }}
          className="h-6 flex-1 text-sm"
          disabled={operationLoading}
        />
      </div>
    );
  }

  const rowContent = (
    <div
      className={rowClassName}
      style={indentStyle}
      aria-disabled={isProtected || undefined}
      onClick={() => (isProtected ? setProtectedHint(true) : onItemClick(item))}
    >
      {viewMode === 'detailed' ? (
        <>
          <div className="col-span-5 flex min-w-0 items-center gap-1.5">
            <TreeItemIcon item={item} isOpen={isOpen} renderFileIcon={renderFileIcon} />
            <TreeItemName item={item} className={nameClassName} />
          </div>
          <div className="col-span-2 text-sm tabular-nums text-muted-foreground">
            {item.type === 'file' ? formatFileSize(item.size) : ''}
          </div>
          <div className="col-span-3 text-sm text-muted-foreground">{formatRelativeTime(item.modified)}</div>
          <div className="col-span-2 font-mono text-sm text-muted-foreground">{item.permissionsRwx || ''}</div>
        </>
      ) : viewMode === 'compact' ? (
        <>
          <div className="flex min-w-0 items-center gap-1.5">
            <TreeItemIcon item={item} isOpen={isOpen} renderFileIcon={renderFileIcon} />
            <TreeItemName item={item} className={nameClassName} />
          </div>
          <div className="ms-2 flex flex-shrink-0 items-center gap-3 text-sm text-muted-foreground">
            {item.type === 'file' && (
              <>
                <span className="tabular-nums">{formatFileSize(item.size)}</span>
                <span className="font-mono">{item.permissionsRwx}</span>
              </>
            )}
          </div>
        </>
      ) : (
        <>
          <TreeItemIcon item={item} isOpen={isOpen} renderFileIcon={renderFileIcon} />
          <TreeItemName item={item} className={nameClassName} />
        </>
      )}
    </div>
  );

  const hint = protectedHint && (
    <p role="status" className="py-0.5 text-[11px] text-muted-foreground" style={indentStyle}>
      {t('fileTree.protectedItemHint')}
    </p>
  );

  // Check if context menu callbacks are provided
  // A protected entry offers no actions: every one would be refused.
  const hasContextMenu = !isProtected
    && (onRename || onDelete || onNewFile || onNewFolder || onCopyPath || onDownload || onRefresh);

  return (
    <div className="select-none">
      {hasContextMenu ? (
        <FileContextMenu
          item={item}
          onRename={onRename}
          onDelete={onDelete}
          onNewFile={onNewFile}
          onNewFolder={onNewFolder}
          onCopyPath={onCopyPath}
          onDownload={onDownload}
          onRefresh={onRefresh}
        >
          {rowContent}
        </FileContextMenu>
      ) : (
        rowContent
      )}
      {hint}

      {isDirectory && isOpen && hasChildren && (
        <div className="relative">
          <span
            className="absolute bottom-0 top-0 border-s border-border/40"
            style={{ insetInlineStart: `${level * 16 + 14}px` }}
            aria-hidden="true"
          />
          {item.children?.map((child) => (
            <FileTreeNode
              key={child.path}
              item={child}
              level={level + 1}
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
          ))}
        </div>
      )}
    </div>
  );
}
