import { useId } from 'react';
import { useTranslation } from 'react-i18next';

import { cn } from '../../lib/utils';
import { resolveTextDirection } from '../../utils/textDirection';
import NotificationLink from '../mention-notifications/NotificationLink';
import { formatLastSeen } from '../participants/utils';

import { reminderHref, type Reminder } from './remindersApi';

export const GROUP_HEADING_CLASS = 'px-3 pt-2 text-xs font-medium text-muted-foreground';

type Props = { items: Reminder[]; onActivate: () => void };

/** The reminders in the notifications panel, above the mentions. A row opens a new chat. */
export default function ReminderGroup({ items, onActivate }: Props) {
  const { t, i18n } = useTranslation('common');
  const headingId = useId();
  return (
    <section aria-labelledby={headingId}>
      <h3 id={headingId} className={GROUP_HEADING_CLASS}>{t('reminders.title')}</h3>
      <ul className="space-y-0.5 p-1">
        {items.map((item) => (
          <li key={item.id}>
            <NotificationLink to={reminderHref(item.id)} unread={!item.readAt} onClick={onActivate}>
              {!item.readAt && <span className="sr-only">{t('notificationCenter.unread')}</span>}
              <bdi
                dir={resolveTextDirection(item.text) ?? 'auto'}
                className={cn('line-clamp-3 break-words text-start text-sm leading-5 text-foreground', item.readAt ? 'font-normal' : 'font-semibold')}
              >
                {item.text}
              </bdi>
              <time dateTime={item.dueAt} className="mt-0.5 block text-[11px] text-muted-foreground">
                {formatLastSeen(item.dueAt, i18n.language)}
              </time>
            </NotificationLink>
          </li>
        ))}
      </ul>
    </section>
  );
}
