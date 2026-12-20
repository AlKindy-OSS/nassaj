import { useTranslation } from 'react-i18next';

import type { UpdateJobSnapshot } from '../updateJobClient';
import type { UpdateSteps } from '../updateSteps';

import { AbandonUpdateAction } from './AbandonUpdateAction';
import { DeferralCancelAction } from './DeferralCancelAction';
import { UpdateFooter } from './UpdateFooter';
import { DETAIL_TEXT, PRIMARY_BUTTON, QUIET_BUTTON, SECONDARY_BUTTON } from './updateStyles';

interface UpdateJobFooterProps {
  job: UpdateJobSnapshot;
  steps: UpdateSteps;
  /** Extracted from job.statusUrl, for the cancel endpoints. */
  jobId: string | null;
  /** The job has not reached a terminal state. */
  active: boolean;
  /** The prepared update needs the owner's confirmation, and this footer offers it. */
  offerActivation: boolean;
  onClose: () => void;
  /** Renew consent for the prepared release (POST `/confirm`). */
  onActivate: () => void;
  /** Leave the failed attempt and return to the start frame. */
  onRetry: () => void;
  /** The deferred job was cancelled (T-1730). */
  onCancelled: () => void;
  /** The server settled an abandon request; carries its job payload. */
  onAbandoned: (payload: unknown) => void;
}

/**
 * The footer while a job exists: at the start, the frame's note and the cancel
 * action (or why a cancel is refused); at the end, Close and the one action the
 * state calls for — activate, reload, or start again.
 */
export function UpdateJobFooter({
  job, steps, jobId, active, offerActivation, onClose, onActivate, onRetry, onCancelled, onAbandoned,
}: UpdateJobFooterProps) {
  const { t } = useTranslation('common');
  const done = job.state === 'activated';
  // Not after a cancel (start fresh from a new dialog) nor a manual recovery (operator first).
  const canRetry = !active && !done && job.state !== 'manual_recovery_required' && job.state !== 'cancelled';
  const notRun = steps.isFailed ? steps.upcoming.length : 0;
  const deferred = job.state === 'awaiting_sessions' && Boolean(job.deferral);
  return (
    <UpdateFooter
      start={(
        <>
          {done && <p className={DETAIL_TEXT}>{t('versionUpdate.reloadHint')}</p>}
          {notRun > 0 && <p className={DETAIL_TEXT}>{t('versionUpdate.stepsNotRun', { count: notRun })}</p>}
          {deferred
            ? <DeferralCancelAction jobId={jobId} onCancelled={onCancelled} />
            : job.statusUrl && <AbandonUpdateAction job={job} jobId={jobId} onAbandoned={onAbandoned} />}
        </>
      )}
    >
      <button type="button" onClick={onClose} className={done || canRetry || offerActivation ? QUIET_BUTTON : SECONDARY_BUTTON}>
        {t('versionUpdate.buttons.close')}
      </button>
      {offerActivation && (
        <button data-keep-fill type="button" onClick={onActivate} className={PRIMARY_BUTTON}>
          {t('versionUpdate.local.activate')}
        </button>
      )}
      {done && (
        <button data-keep-fill type="button" onClick={() => window.location.reload()} className={PRIMARY_BUTTON}>
          {t('versionUpdate.buttons.reload')}
        </button>
      )}
      {canRetry && (
        <button data-keep-fill type="button" onClick={onRetry} className={PRIMARY_BUTTON}>
          {t('versionUpdate.buttons.retry')}
        </button>
      )}
    </UpdateFooter>
  );
}
