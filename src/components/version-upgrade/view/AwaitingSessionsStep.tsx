import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import type { DeferralStatus } from '../updateJobClient';
import { formatDeadline } from '../updateTimings';

import { CurrentStepRow } from './CurrentStepRow';
import { sessionsWaitTitle } from './sessionsWaitTitle';
import { DETAIL_TEXT } from './updateStyles';

interface AwaitingSessionsStepProps {
  /** The server's deferral reading; null before the first one arrives. */
  deferral: DeferralStatus | null | undefined;
  /** The wait's elapsed time. */
  aside: ReactNode;
  /** No step follows this row. */
  isLast: boolean;
}

/**
 * The current row while a deferred update is parked in `awaiting_sessions`
 * (T-1730 §3.3): how many sessions it waits for, that none is stopped, the
 * deadline, and — when the server reports them — the gate's reason and how
 * often the worker was rearmed.
 */
export function AwaitingSessionsStep({ deferral, aside, isLast }: AwaitingSessionsStepProps) {
  const { t, i18n } = useTranslation('common');
  const deadline = formatDeadline(deferral?.deadlineAt, i18n.language);
  return (
    <CurrentStepRow
      tone="wait"
      title={sessionsWaitTitle(deferral?.sessionCount, t)}
      aside={aside}
      description={t('versionUpdate.wait.sessionsBodyPrepare')}
      isLast={isLast}
    >
      {deferral?.gateReason && (
        <p className={DETAIL_TEXT}>
          {t('versionUpdate.deferral.gateReason', {
            reason: t(
              `versionUpdate.deferral.gateReasonLabels.${deferral.gateReason}`,
              t('versionUpdate.deferral.gateReasonLabels.unknown'),
            ),
          })}
        </p>
      )}
      {deadline && <p className={DETAIL_TEXT}>{t('versionUpdate.deferral.deadline', { time: deadline })}</p>}
      {deferral && deferral.rearmCount > 0 && (
        <p className={DETAIL_TEXT}>{t('versionUpdate.deferral.rearmCount', { count: deferral.rearmCount })}</p>
      )}
    </CurrentStepRow>
  );
}
