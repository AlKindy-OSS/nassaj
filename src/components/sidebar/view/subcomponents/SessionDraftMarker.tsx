import { PencilLine } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { cn } from '../../../../lib/utils';
import { useHasDraft } from '../../../chat/drafts/useHasDraft';

type SessionDraftMarkerProps = { sessionId: string; muted?: boolean };

/** T-2206: a small pencil beside a session title whose composer holds an unsent draft. */
export default function SessionDraftMarker({ sessionId, muted = false }: SessionDraftMarkerProps) {
  const { t } = useTranslation('sidebar');
  if (!useHasDraft(sessionId)) return null;
  const label = t('sessions.draftMarker');
  return (
    <span
      role="img"
      aria-label={label}
      title={label}
      data-session-draft
      className={cn(
        'inline-flex flex-shrink-0',
        muted ? 'text-muted-foreground/70' : 'text-[color:var(--project-muted-foreground,hsl(var(--muted-foreground)))]',
      )}
    >
      <PencilLine className="h-3 w-3" aria-hidden="true" />
    </span>
  );
}
