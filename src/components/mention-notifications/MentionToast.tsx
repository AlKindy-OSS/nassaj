import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { Bell, X } from 'lucide-react';

import { cn } from '../../lib/utils';

import { notificationHref, type MentionNotification } from './notificationsApi';
import { toastNames, toastSingleKey, type MentionToastState } from './useMentionToasts';

const VISIBLE_MS = 5000;
const FOCUS_CLASS = 'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';
const OPEN_CLASS = cn('flex min-h-8 shrink-0 items-center rounded-md px-2 text-sm font-medium text-primary hover:bg-accent [@media(pointer:coarse)]:min-h-11', FOCUS_CLASS);

type Props = {
  toast: MentionToastState;
  onDismiss: () => void;
  onOpen: (item: MentionNotification) => void;
  /** Several new mentions: «open» shows the panel instead of one message. */
  onOpenPanel: () => void;
};

/**
 * «{name} أشار إليك في {session}» (ADR-243: «ترك لك ملاحظة في» for a chat_note),
 * name and title each isolated in its own <bdi>.
 */
function SingleText({ item }: { item: MentionNotification }) {
  const { t } = useTranslation('chat');
  const { name, title } = toastNames(item, t);
  const [before, middle = '', after = ''] = t(toastSingleKey(item), { name: '\u0000', title: '\u0001' })
    .split(/\u0000|\u0001/);
  return <>{before}<bdi>{name}</bdi>{middle}<bdi>{title}</bdi>{after}</>;
}

/** Visible for ~5 s; hover or focus inside holds it (WCAG 2.2.1). */
function useAutoDismiss(toast: MentionToastState, onDismiss: () => void) {
  const [held, setHeld] = useState(false);
  useEffect(() => {
    if (held) return undefined;
    const timer = setTimeout(onDismiss, VISIBLE_MS);
    return () => clearTimeout(timer);
  }, [held, onDismiss, toast]);
  return setHeld;
}

/**
 * T-2142 mention toast. Not a live region itself: the provider's single
 * `role="status"` speaks its text, so nothing is announced twice.
 */
export default function MentionToast({ toast, onDismiss, onOpen, onOpenPanel }: Props) {
  const { t } = useTranslation('chat');
  const setHeld = useAutoDismiss(toast, onDismiss);
  const [entered, setEntered] = useState(false);
  useEffect(() => { const frame = requestAnimationFrame(() => setEntered(true)); return () => cancelAnimationFrame(frame); }, []);
  return (
    <div
      data-mention-toast
      onMouseEnter={() => setHeld(true)}
      onMouseLeave={() => setHeld(false)}
      onFocus={() => setHeld(true)}
      onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setHeld(false); }}
      className={cn(
        // Top, under the 46px header (plus the safe area), end-aligned; full width
        // on narrow screens. Never at the bottom, where the composer lives.
        'fixed top-[calc(env(safe-area-inset-top)+3.25rem)] md:end-4 z-50 flex w-[min(22.5rem,calc(100vw-2rem))] max-md:inset-x-3 max-md:w-auto',
        'items-center gap-2.5 rounded-xl border border-border bg-popover p-3 text-popover-foreground shadow-xl',
        'transition-[opacity,transform] duration-200 motion-reduce:transition-none',
        entered ? 'translate-y-0 opacity-100' : '-translate-y-2 opacity-0 motion-reduce:translate-y-0 motion-reduce:opacity-100',
      )}
    >
      <Bell className="h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
      <p className="line-clamp-2 min-w-0 flex-1 text-sm leading-5">
        {toast.count > 1 ? t('mentionNotifications.toast.many', { count: toast.count }) : <SingleText item={toast.item} />}
      </p>
      {toast.count > 1 ? (
        <button type="button" onClick={onOpenPanel} className={OPEN_CLASS}>{t('mentionNotifications.toast.open')}</button>
      ) : (
        <Link to={notificationHref(toast.item)} onClick={() => onOpen(toast.item)} className={OPEN_CLASS}>
          {t('mentionNotifications.toast.open')}
        </Link>
      )}
      <button
        type="button"
        onClick={onDismiss}
        aria-label={t('mentionNotifications.toast.dismiss')}
        className={cn('flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground [@media(pointer:coarse)]:h-11 [@media(pointer:coarse)]:w-11', FOCUS_CLASS)}
      >
        <X className="h-3.5 w-3.5" aria-hidden="true" />
      </button>
    </div>
  );
}
