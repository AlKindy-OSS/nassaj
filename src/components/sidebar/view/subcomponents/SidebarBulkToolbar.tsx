import { useId } from 'react';
import { Archive, ListChecks, ListX, Lock, RotateCcw, Trash2, Unlock, X, type LucideIcon } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { Tooltip } from '../../../../shared/view/ui';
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

/*
 * Icon buttons fill the 36px bar height. Below the desktop breakpoint they are
 * 40px wide and a transparent ::before extends the hit area 2px sideways and
 * 4px above and below, so every touch target is 44×44 while the rail itself
 * stays 44px tall. Desktop uses 28px squares so the count label fits a w-72
 * sidebar.
 */
const ICON_BUTTON = cn(
  'relative flex h-9 w-10 flex-shrink-0 items-center justify-center rounded-md transition-colors',
  "before:absolute before:-inset-x-0.5 before:-inset-y-1 before:content-[''] md:h-7 md:w-7 md:before:hidden",
  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
  'disabled:cursor-not-allowed disabled:opacity-45',
);

/** The word beside the badge; a phone-width sidebar has room for the badge only. */
const WORD = 'max-md:sr-only md:truncate';

/** Splits the localized "{{count}} selected" so the number can sit in a badge. */
function CountLabel({ text, count }: { text: string; count: number }) {
  const [before, ...after] = text.split(String(count));
  if (after.length === 0) return <span className="truncate">{text}</span>;
  return (
    <>
      {before.trim() && <span className={WORD}>{before.trim()}</span>}
      <span className="inline-flex h-5 min-w-5 flex-shrink-0 items-center justify-center rounded-full bg-primary px-1.5 text-xs font-semibold tabular-nums text-primary-foreground">
        {count}
      </span>
      {after.join(String(count)).trim() && <span className={WORD}>{after.join(String(count)).trim()}</span>}
    </>
  );
}

/**
 * Option C selection bar: replaces the 44px search rail in place, so entering
 * or leaving selection never moves the list. Exit, count, select-all, then
 * icon-only actions with delete last behind a divider.
 */
export default function SidebarBulkToolbar({
  kind, selectedCount, visibleCount, allVisibleSelected, isArchived, isBusy, isAvailable,
  onSelectAll, onDeselectAll, onExit, onAction,
}: Props) {
  const { t } = useTranslation('sidebar');
  const reasonId = useId();
  const disabled = selectedCount === 0 || isBusy || !isAvailable;
  const unavailableReason = t('bulk.unavailable', 'Bulk changes are unavailable until the server update completes.');
  const selectAllLabel = allVisibleSelected ? t('bulk.deselectAll', 'Deselect all') : t('bulk.selectAll', 'Select all');
  const SelectAllIcon = allVisibleSelected ? ListX : ListChecks;

  const actionButton = ({ action, labelKey, fallback, Icon }: ActionSpec, destructive = false) => {
    const label = t(labelKey, fallback);
    return (
      <Tooltip key={action} content={label} position="bottom" wrapperClassName="flex flex-shrink-0">
        <button
          type="button"
          data-bulk-action={action}
          disabled={disabled}
          aria-label={label}
          aria-describedby={!isAvailable ? reasonId : undefined}
          title={!isAvailable ? unavailableReason : undefined}
          onClick={() => onAction(action)}
          className={cn(
            ICON_BUTTON,
            destructive ? 'text-destructive hover:bg-destructive/10' : 'text-foreground hover:bg-primary/15',
          )}
        >
          <Icon className="h-4 w-4" aria-hidden="true" />
        </button>
      </Tooltip>
    );
  };

  return (
    <div
      className="flex h-11 flex-shrink-0 items-center px-2"
      role="toolbar"
      aria-label={t('bulk.actions', 'Bulk actions')}
      data-sidebar-bulk-toolbar
    >
      <div className="flex h-9 min-w-0 flex-1 items-center rounded-lg bg-primary/10 px-0.5 ring-1 ring-inset ring-primary/25">
        <Tooltip content={t('bulk.exitSelection', 'Exit selection')} position="bottom" wrapperClassName="flex flex-shrink-0">
          <button
            type="button"
            onClick={onExit}
            className={cn(ICON_BUTTON, 'text-muted-foreground hover:bg-primary/15 hover:text-foreground')}
            aria-label={t('bulk.exitSelection', 'Exit selection')}
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </Tooltip>
        <span className="flex min-w-0 items-center gap-1 px-0.5 text-sm font-semibold text-foreground" aria-live="polite">
          <CountLabel text={t('bulk.selectedCount', '{{count}} selected', { count: selectedCount })} count={selectedCount} />
        </span>
        <Tooltip content={selectAllLabel} position="bottom" wrapperClassName="flex flex-shrink-0">
          <button
            type="button"
            onClick={allVisibleSelected ? onDeselectAll : onSelectAll}
            disabled={isBusy || visibleCount === 0}
            aria-label={selectAllLabel}
            className={cn(ICON_BUTTON, 'text-primary hover:bg-primary/15')}
          >
            <SelectAllIcon className="h-4 w-4" aria-hidden="true" />
          </button>
        </Tooltip>
        <span className="min-w-0 flex-1" aria-hidden="true" />
        {primaryActions(kind, isArchived).map((spec) => actionButton(spec))}
        <span className="mx-px h-5 w-px flex-shrink-0 bg-border" aria-hidden="true" />
        {actionButton(DELETE_ACTION, true)}
      </div>
      {!isAvailable && <span id={reasonId} className="sr-only">{unavailableReason}</span>}
    </div>
  );
}
