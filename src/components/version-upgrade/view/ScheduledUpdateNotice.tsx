/**
 * ScheduledUpdateNotice — ADR-252 S6 «مُجدوَل».
 *
 * Shown instead of the progress bar and percentage while a consented update
 * only waits for open sessions, terminals or scheduled messages to finish:
 * the update is ready and applies by itself. Follows DeferralWaitingPanel's
 * amber "waiting" treatment so the dialog keeps one visual language.
 */

import { useTranslation } from "react-i18next";
import { Clock, Users } from "lucide-react";

export type ScheduledHolder = 'sessions' | 'terminals' | 'scheduledMessages';

interface ScheduledUpdateNoticeProps {
  /** What holds the activation; picks the plain-language sentence. */
  holder: ScheduledHolder;
  /** Live sessions as reported by the server; the line is omitted when unknown or zero. */
  sessionCount: number | null;
}

export function ScheduledUpdateNotice({ holder, sessionCount }: ScheduledUpdateNoticeProps) {
  const { t } = useTranslation('common');
  return (
    <div
      role="status"
      className="space-y-2 rounded-lg border border-amber-300 bg-amber-50 p-4 dark:border-amber-700/60 dark:bg-amber-950/25"
    >
      <div className="flex items-center gap-2">
        <Clock aria-hidden="true" className="h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
        <p className="text-sm font-semibold text-amber-900 dark:text-amber-200">
          {t('versionUpdate.scheduled.title')}
        </p>
      </div>
      <p className="text-xs leading-relaxed text-amber-900 dark:text-amber-200">
        {t(`versionUpdate.scheduled.body.${holder}`)}
      </p>
      {sessionCount !== null && sessionCount > 0 && (
        <div className="flex items-center gap-2 text-xs text-amber-800 dark:text-amber-300">
          <Users aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
          <span>{t('versionUpdate.deferral.sessionCount', { count: sessionCount })}</span>
        </div>
      )}
    </div>
  );
}
