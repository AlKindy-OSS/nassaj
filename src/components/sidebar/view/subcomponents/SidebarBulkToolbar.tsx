import { Archive, Lock, RotateCcw, Trash2, Unlock, X, type LucideIcon } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { cn } from '../../../../lib/utils';
import type { BulkSelectionKind, BulkProjectAction, BulkSessionAction } from '../../hooks/useSidebarController';

type BulkAction = BulkProjectAction | BulkSessionAction;

type Props = {
  kind: BulkSelectionKind;
  selectedCount: number;
  visibleCount: number;
  allVisibleSelected: boolean;
  isArchived: boolean;
  isBusy: boolean;
  isAvailable: boolean;
  onSelectAll: () => void;
  onDeselectAll: () => void;
  onExit: () => void;
  onAction: (action: BulkAction) => void;
};

type ActionSpec = { action: BulkAction; labelKey: string; fallback: string; Icon: LucideIcon };

/** Non-destructive actions offered for the current selection kind and list mode. */
function primaryActions(kind: BulkSelectionKind, isArchived: boolean): ActionSpec[] {
  if (isArchived) return [{ action: 'restore', labelKey: 'bulk.restore', fallback: 'Restore', Icon: RotateCcw }];
  const archive: ActionSpec = { action: 'archive', labelKey: 'bulk.archive', fallback: 'Archive', Icon: Archive };
  if (kind === 'projects') return [archive];
  return [
    archive,
    { action: 'close', labelKey: 'bulk.close', fallback: 'Close', Icon: Lock },
    { action: 'reopen', labelKey: 'bulk.reopen', fallback: 'Reopen', Icon: Unlock },
  ];
}

const DELETE_ACTION: ActionSpec = { action: 'delete_permanently', labelKey: 'bulk.delete', fallback: 'Delete', Icon: Trash2 };

/**
 * Conventional multi-select bar: a header row (exit, count, select-all toggle)
 * over one row of always-visible, equal-width actions with delete last.
 */
export default function SidebarBulkToolbar({
  kind, selectedCount, visibleCount, allVisibleSelected, isArchived, isBusy, isAvailable,
  onSelectAll, onDeselectAll, onExit, onAction,
}: Props) {
  const { t } = useTranslation('sidebar');
  const disabled = selectedCount === 0 || isBusy || !isAvailable;
  const unavailableReason = t('bulk.unavailable', 'Bulk changes are unavailable until the server update completes.');

  const actionButton = ({ action, labelKey, fallback, Icon }: ActionSpec, destructive = false) => (
    <button
      key={action}
      type="button"
      data-bulk-action={action}
      disabled={disabled}
      title={!isAvailable ? unavailableReason : undefined}
      onClick={() => onAction(action)}
      className={cn(
        'flex min-h-11 min-w-0 flex-1 basis-0 flex-col items-center justify-center gap-0.5 rounded-md px-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-45',
        destructive ? 'text-destructive hover:bg-destructive/10' : 'text-foreground hover:bg-accent',
      )}
    >
      <Icon className="h-4 w-4 flex-shrink-0" aria-hidden="true" />
      <span className="max-w-full truncate">{t(labelKey, fallback)}</span>
    </button>
  );

  return (
    <div className="sticky top-0 z-20 bg-background px-2 pb-1 md:relative" role="toolbar" aria-label={t('bulk.actions', 'Bulk actions')}>
      <div className="flex min-h-11 min-w-0 items-center gap-1 md:min-h-9">
        <button
          type="button"
          onClick={onExit}
          className="flex min-h-11 min-w-11 flex-shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:size-8 md:min-h-8 md:min-w-8"
          aria-label={t('bulk.exitSelection', 'Exit selection')}
          title={t('bulk.exitSelection', 'Exit selection')}
        >
          <X className="h-4 w-4" aria-hidden="true" />
        </button>
        <span className="min-w-0 flex-1 truncate text-sm font-semibold text-foreground" aria-live="polite">
          {t('bulk.selectedCount', '{{count}} selected', { count: selectedCount })}
        </span>
        <button
          type="button"
          onClick={allVisibleSelected ? onDeselectAll : onSelectAll}
          disabled={isBusy || visibleCount === 0}
          className="min-h-11 flex-shrink-0 rounded-md px-2 text-xs font-medium text-primary transition-colors hover:bg-primary/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-45 md:min-h-8"
        >
          {allVisibleSelected ? t('bulk.deselectAll', 'Deselect all') : t('bulk.selectAll', 'Select all')}
        </button>
      </div>
      <div className="flex min-w-0 items-stretch gap-1">
        {primaryActions(kind, isArchived).map((spec) => actionButton(spec))}
        <span className="mx-0.5 my-2 w-px flex-shrink-0 bg-border" aria-hidden="true" />
        {actionButton(DELETE_ACTION, true)}
      </div>
      {!isAvailable && <p className="px-1 pt-1 text-xs text-muted-foreground">{unavailableReason}</p>}
    </div>
  );
}
