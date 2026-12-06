import { useRef } from 'react';
import { Bell } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { Tooltip } from '../../shared/view/ui';
import { cn } from '../../lib/utils';

import { useNotifications } from './NotificationsProvider';

type Props = {
  /**
   * `sidebar`: header row beside the wiki button. `rail`: collapsed sidebar.
   * `header`: main header on narrow screens (< md), 44px under coarse pointers.
   */
  variant: 'sidebar' | 'rail' | 'header';
};

const VARIANT_CLASS: Record<Props['variant'], string> = {
  sidebar: 'h-7 w-7 text-muted-foreground hover:bg-accent/80 hover:text-foreground',
  rail: 'h-8 w-8 text-muted-foreground hover:bg-accent/80 hover:text-foreground',
  header: 'h-7 w-7 text-muted-foreground hover:bg-accent/80 hover:text-foreground [@media(pointer:coarse)]:h-11 [@media(pointer:coarse)]:w-11',
};

/**
 * ADR-238 §7: a view of the NotificationsProvider. It neither fetches nor
 * subscribes; without the capability it renders nothing at all.
 */
export default function NotificationBell({ variant }: Props) {
  const { t } = useTranslation('chat');
  const notifications = useNotifications();
  const buttonRef = useRef<HTMLButtonElement>(null);
  if (!notifications?.available) return null;
  const { unreadCount, opener, panelId, toggle } = notifications;
  const expanded = opener !== null && opener === buttonRef.current;
  const label = unreadCount > 0
    ? t('mentionNotifications.bellLabel', { count: unreadCount })
    : t('mentionNotifications.bellLabelNone');

  const button = (
    <button
      ref={buttonRef}
      type="button"
      aria-label={label}
      aria-haspopup="dialog"
      aria-expanded={expanded}
      aria-controls={panelId}
      data-notification-bell={variant}
      onClick={(event) => toggle(event.currentTarget)}
      className={cn(
        'relative flex shrink-0 items-center justify-center rounded-lg p-0 transition-colors',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
        expanded && 'bg-accent text-foreground',
        VARIANT_CLASS[variant],
      )}
    >
      <Bell className={variant === 'rail' ? 'h-4 w-4' : 'h-3.5 w-3.5'} aria-hidden="true" />
      {unreadCount > 0 && (
        <span
          aria-hidden="true"
          className="absolute -end-0.5 -top-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-primary px-1 text-[9px] font-bold text-primary-foreground"
        >
          {unreadCount > 99 ? '99+' : unreadCount}
        </span>
      )}
    </button>
  );

  if (variant === 'sidebar') {
    return <Tooltip content={t('mentionNotifications.title')} position="bottom">{button}</Tooltip>;
  }
  return button;
}
