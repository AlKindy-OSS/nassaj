import { Lock } from 'lucide-react';
import { useTranslation } from 'react-i18next';

/** ADR-282: stands in for the message box when the viewer was not added to the project. */
export default function ProjectReadOnlyNotice() {
  const { t } = useTranslation('chat');
  return (
    <div
      role="status"
      data-project-read-only
      className="mx-auto flex max-w-4xl items-start gap-2 rounded-lg border border-border bg-muted px-3 py-2 text-sm text-foreground"
    >
      <Lock className="mt-0.5 h-4 w-4 flex-shrink-0 text-muted-foreground" aria-hidden="true" />
      <div className="min-w-0 flex-1 space-y-1 leading-relaxed">
        <p>{t('projectReadOnly.notice')}</p>
        <p className="text-muted-foreground">{t('projectReadOnly.next')}</p>
      </div>
    </div>
  );
}
