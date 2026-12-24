import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';

import { cn } from '../../lib/utils';

type Props = { to: string; unread: boolean; onClick: () => void; children: ReactNode };

/** The frame of a panel row: a link with the unread dot at its start. */
export default function NotificationLink({ to, unread, onClick, children }: Props) {
  return (
    <Link
      to={to}
      onClick={onClick}
      className="flex min-h-[var(--control-height-touch)] w-full items-start gap-2.5 rounded-lg px-2 py-2 text-start hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1"
    >
      <span
        aria-hidden="true"
        className={cn('mt-1.5 h-2 w-2 shrink-0 rounded-full', unread ? 'bg-primary' : 'bg-transparent')}
      />
      <span className="min-w-0 flex-1">{children}</span>
    </Link>
  );
}
