import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { Bell } from 'lucide-react';

import { notificationHref, type MentionNotification } from './notificationsApi';
import ToastFrame, { TOAST_ACTION_CLASS } from './ToastFrame';
import { toastNames, toastSingleKey, type MentionToastState } from './useMentionToasts';

const VISIBLE_MS = 5000;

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
  return (
    <ToastFrame
      icon={Bell}
      dismissLabel={t('mentionNotifications.toast.dismiss')}
      onDismiss={onDismiss}
      data-mention-toast
      onMouseEnter={() => setHeld(true)}
      onMouseLeave={() => setHeld(false)}
      onFocus={() => setHeld(true)}
      onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setHeld(false); }}
    >
      <p className="line-clamp-2 min-w-0 flex-1 text-sm leading-5">
        {toast.count > 1 ? t('mentionNotifications.toast.many', { count: toast.count }) : <SingleText item={toast.item} />}
      </p>
      {toast.count > 1 ? (
        <button type="button" onClick={onOpenPanel} className={TOAST_ACTION_CLASS}>{t('mentionNotifications.toast.open')}</button>
      ) : (
        <Link to={notificationHref(toast.item)} onClick={() => onOpen(toast.item)} className={TOAST_ACTION_CLASS}>
          {t('mentionNotifications.toast.open')}
        </Link>
      )}
    </ToastFrame>
  );
}
