import { useTranslation } from 'react-i18next';
import { ArrowRight, X } from 'lucide-react';

interface UpdateHeaderProps {
  /** The dialog's `aria-labelledby` target. */
  titleId: string;
  title: string;
  /** The version the node runs (or ran when the update began). */
  fromVersion: string;
  /** The version the update moves to; null when none is known. */
  toVersion: string | null;
  /** A failure before activation: say the node is still on `fromVersion`. */
  stillOn?: boolean;
  onClose: () => void;
}

const VERSION = 'tabular-nums';

/** The dialog header: the frame's title and the one line that names the versions. */
export function UpdateHeader({ titleId, title, fromVersion, toVersion, stillOn = false, onClose }: UpdateHeaderProps) {
  const { t } = useTranslation('common');
  const moves = !stillOn && toVersion !== null && toVersion !== fromVersion;
  return (
    <header className="flex items-start gap-3 px-6 pb-4 pt-5">
      <div className="min-w-0 flex-1">
        <h2 id={titleId} className="text-lg font-semibold leading-snug text-foreground">{title}</h2>
        <p data-version-line className="mt-1 flex flex-wrap items-center gap-2 text-sm leading-6 text-muted-foreground">
          {stillOn && <span>{t('versionUpdate.versionLine.stillOn')}</span>}
          <bdi dir="ltr" className={`${VERSION} ${moves ? '' : 'font-semibold text-foreground'}`}>{fromVersion}</bdi>
          {moves && (
            <>
              <ArrowRight aria-hidden="true" className="h-4 w-4 shrink-0 rtl:rotate-180" />
              <span className="sr-only">{t('versionUpdate.versionLine.to')}</span>
              <bdi dir="ltr" className={`${VERSION} font-semibold text-foreground`}>{toVersion}</bdi>
            </>
          )}
        </p>
      </div>
      <button
        type="button"
        onClick={onClose}
        aria-label={t('versionUpdate.ariaLabels.closeModal')}
        className="-me-1.5 inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <X aria-hidden="true" className="h-5 w-5" />
      </button>
    </header>
  );
}
