import { ChevronRight, MessagesSquare } from 'lucide-react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useInRouterContext } from 'react-router-dom';

import type { SessionExcerptCardRef } from '../../../shared/session-excerpt.contract';

const CARD_CLASS = 'flex min-w-0 items-center gap-1.5 rounded-lg border '
  + 'border-[hsl(var(--user-bubble-foreground,var(--primary-foreground))/0.25)] '
  + 'bg-[hsl(var(--user-bubble-foreground,var(--primary-foreground))/0.1)] px-2.5 py-2 text-start text-xs '
  + 'text-[hsl(var(--user-bubble-foreground,var(--primary-foreground)))] transition-colors '
  + 'hover:bg-[hsl(var(--user-bubble-foreground,var(--primary-foreground))/0.2)] focus-visible:outline-none '
  + 'focus-visible:ring-2 focus-visible:ring-[hsl(var(--user-bubble-foreground,var(--primary-foreground))/0.6)]';

const sessionPath = (id: string): string => `/session/${encodeURIComponent(id)}`;

function CardLink({ id, label, children }: { id: string; label: string; children: ReactNode }) {
  const inRouter = useInRouterContext();
  if (inRouter) {
    return <Link to={sessionPath(id)} className={CARD_CLASS} aria-label={label} data-excerpt-card>{children}</Link>;
  }
  const basename = (window.__ROUTER_BASENAME__ ?? '').replace(/\/+$/, '');
  return <a href={`${basename}${sessionPath(id)}`} className={CARD_CLASS} aria-label={label} data-excerpt-card>{children}</a>;
}

/**
 * ADR-249 §11: under a sent message, one collapsed card per attached session
 * (title and size, never the excerpt text). Opening a card goes to that session.
 */
export default function ExcerptCards({ refs }: { refs: SessionExcerptCardRef[] }) {
  const { t } = useTranslation('chat');
  return (
    <div className="mt-2 flex flex-col gap-1.5">
      {refs.map((ref) => {
        const turns = t('sessionExcerpt.card.turns', { count: ref.turns });
        return (
          <CardLink
            key={ref.sourceSessionId}
            id={ref.sourceSessionId}
            label={t('sessionExcerpt.card.open', { title: ref.title })}
          >
            <MessagesSquare className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
              <span className="opacity-80">{t('sessionExcerpt.card.label')} </span>
              <bdi className="font-medium">{ref.title}</bdi>
              <span className="opacity-80"> · {turns}</span>
              {ref.omitted > 0 && (
                <span className="opacity-80"> · {t('sessionExcerpt.card.omitted', { count: ref.omitted })}</span>
              )}
            </span>
            <ChevronRight className="h-3.5 w-3.5 shrink-0 opacity-70 rtl:rotate-180" aria-hidden="true" />
          </CardLink>
        );
      })}
    </div>
  );
}
