import { EyeOff } from 'lucide-react';
import { useTranslation } from 'react-i18next';

type HiddenErrorsChipProps = {
  count: number;
  onReveal: () => void;
};

/**
 * B-1969: one quiet line saying how many errors "Hide errors" is hiding in this
 * chat, with a reveal action. Revealing is local to the chat; the preference
 * itself stays as the user set it.
 */
export default function HiddenErrorsChip({ count, onReveal }: HiddenErrorsChipProps) {
  const { t } = useTranslation('chat');
  return (
    <div className="flex justify-center px-3 sm:px-0" data-hidden-errors-chip>
      <button
        type="button"
        onClick={onReveal}
        className="inline-flex min-h-8 items-center gap-1.5 rounded-full border border-border/60 bg-muted/40 px-3 py-1 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <EyeOff className="h-3.5 w-3.5 flex-shrink-0" aria-hidden="true" />
        <span>{t('hiddenErrors.count', { count })}</span>
        <span aria-hidden="true">·</span>
        <span className="font-medium text-foreground">{t('hiddenErrors.reveal')}</span>
      </button>
    </div>
  );
}
