import { Ban, MessagesSquare, XIcon } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import type { ExcerptChipItem } from './useSessionExcerptPreview';

/** Reasons with their own short sentence under `sessionExcerpt.reason.*`. */
const KNOWN_REASONS: ReadonlySet<string> = new Set([
  'too_large', 'limit', 'excerpt_not_same_project', 'excerpt_masking_disabled',
  'excerpt_access_revoked', 'excerpt_too_large', 'excerpt_sender_not_allowed', 'excerpt_unavailable',
]);

const compactNumber = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });

type ExcerptChipsProps = {
  items: ExcerptChipItem[];
  onRemove: (sourceSessionId: string) => void;
};

/**
 * ADR-249: one chip per pasted session above the composer input — what will be
 * attached, its size, and × to leave it out. A source that cannot be attached
 * stays visible, muted, with a short reason. Same shape as FileAttachment.
 */
export default function ExcerptChips({ items, onRemove }: ExcerptChipsProps) {
  const { t } = useTranslation('chat');
  if (items.length === 0) return null;
  return (
    <ul className="flex flex-wrap gap-2" aria-label={t('sessionExcerpt.listLabel')} aria-live="polite">
      {items.map((item) => {
        const reason = item.reason && KNOWN_REASONS.has(item.reason) ? item.reason : 'refused';
        return (
          <li
            key={item.sourceSessionId}
            data-excerpt-chip={item.attachable ? 'attach' : 'blocked'}
            className={item.attachable
              ? 'group relative flex min-w-0 max-w-full items-center gap-2 rounded-lg border border-border/60 bg-muted/40 px-3 py-2 pe-7 text-start'
              : 'group relative flex min-w-0 max-w-full items-center gap-2 rounded-lg border border-dashed border-border/70 bg-transparent px-3 py-2 pe-7 text-start'}
          >
            <span className={item.attachable ? 'shrink-0 text-primary' : 'shrink-0 text-muted-foreground'} aria-hidden="true">
              {item.attachable ? <MessagesSquare className="h-4 w-4" /> : <Ban className="h-4 w-4" />}
            </span>
            <div className="min-w-0 flex-1">
              <p className="flex min-w-0 gap-1 text-xs font-medium leading-tight">
                <span className="shrink-0 text-muted-foreground">
                  {item.attachable ? t('sessionExcerpt.willAttach') : t('sessionExcerpt.notAttached')}
                </span>
                <bdi
                  className={item.attachable ? 'truncate text-foreground' : 'truncate text-muted-foreground'}
                  title={item.title}
                >
                  {item.title}
                </bdi>
              </p>
              <p className={item.attachable
                ? 'truncate text-xs leading-tight text-muted-foreground'
                : 'text-xs leading-tight text-muted-foreground [overflow-wrap:anywhere]'}
              >
                {item.attachable
                  ? t('sessionExcerpt.size', { count: item.turns, tokens: compactNumber.format(item.tokens) })
                  : t(`sessionExcerpt.reason.${reason}`)}
              </p>
            </div>
            <button
              type="button"
              onClick={() => onRemove(item.sourceSessionId)}
              className="absolute -end-2 -top-2 flex h-5 w-5 items-center justify-center rounded-full bg-destructive text-destructive-foreground opacity-100 transition-opacity focus:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:opacity-0 sm:group-hover:opacity-100"
              aria-label={t('sessionExcerpt.remove', { title: item.title })}
            >
              <XIcon className="h-3 w-3" aria-hidden="true" />
            </button>
          </li>
        );
      })}
    </ul>
  );
}
