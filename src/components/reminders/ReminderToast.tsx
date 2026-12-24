import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { Clock } from 'lucide-react';

import { resolveTextDirection } from '../../utils/textDirection';
import ToastFrame, { TOAST_ACTION_CLASS } from '../mention-notifications/ToastFrame';

import { reminderHref, type Reminder } from './remindersApi';

type Props = { reminder: Reminder; onDismiss: () => void };

/**
 * ADR-281 §6: a due reminder. It stays until opened or closed, because one that hides
 * itself fails its purpose. Closing leaves the bell row unread; opening is `/?reminder=`.
 */
export default function ReminderToast({ reminder, onDismiss }: Props) {
  const { t } = useTranslation('common');
  return (
    <ToastFrame icon={Clock} dismissLabel={t('reminders.dismiss')} onDismiss={onDismiss} data-reminder-toast={reminder.id}>
      <bdi
        dir={resolveTextDirection(reminder.text) ?? 'auto'}
        className="line-clamp-3 min-w-0 flex-1 break-words text-start text-sm leading-5"
      >
        {reminder.text}
      </bdi>
      <Link to={reminderHref(reminder.id)} onClick={onDismiss} className={TOAST_ACTION_CLASS}>{t('reminders.open')}</Link>
    </ToastFrame>
  );
}
