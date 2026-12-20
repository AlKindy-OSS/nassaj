/**
 * The `restart_queued` step as the dialog's current row (T-2216): what the
 * prepared update waits for, in plain words, with the action that wait offers.
 */

import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import type { UpdateJobSnapshot } from '../updateJobClient';
import { formatDeadline } from '../updateTimings';

import { CurrentStepRow, type StepTone } from './CurrentStepRow';
import { ScheduledWaitPanel } from './ScheduledWaitPanel';
import { sessionsWaitTitle } from './sessionsWaitTitle';
import { TerminalsWaitStep } from './TerminalsWaitStep';
import { DETAIL_TEXT } from './updateStyles';

type Translate = ReturnType<typeof useTranslation>['t'];

interface QueuedCopy {
  tone: StepTone;
  title: string;
  lines: string[];
  /** When the automatic activation gives up (epoch ms); null when none applies. */
  deadlineAt: number | null;
}

/** The owner must act again: no consent, an expired one, or a refusal. */
function ownerActionCopy(job: UpdateJobSnapshot, t: Translate): QueuedCopy | null {
  const status = job.autoActivation;
  const manual = { tone: 'attention' as const, title: t('versionUpdate.phases.restart_queued.name'), deadlineAt: null };
  if (!job.autoActivate) return { ...manual, lines: [t('versionUpdate.ownerActionRequired')] };
  if (status?.state === 'expired') return { ...manual, lines: [t('versionUpdate.autoActivate.expired')] };
  if (status?.state !== 'refused') return null;
  if (status.terminal) {
    const cause = status.reason ? `${status.code ?? 'unknown'}: ${status.reason}` : (status.code ?? 'unknown');
    return { ...manual, lines: [t('versionUpdate.autoActivate.refusedTerminal', { code: cause })] };
  }
  return {
    tone: 'attention', deadlineAt: null, title: t('versionUpdate.phases.restart_queued_auto.name'),
    lines: [t('versionUpdate.autoActivate.refused', { code: status.code ?? 'unknown' })],
  };
}

/** The activation runs by itself: what it waits for, or that it is restarting. */
function automaticCopy(job: UpdateJobSnapshot, t: Translate): QueuedCopy {
  const status = job.autoActivation;
  const stepName = t('versionUpdate.phases.restart_queued_auto.name');
  const deadlineAt = status?.deadlineAt ?? null;
  if (status?.state === 'restarting') {
    return { tone: 'active', title: stepName, lines: [t('versionUpdate.autoActivate.restarting')], deadlineAt: null };
  }
  if (status?.state === 'waiting_sessions' && status.code === 'update_lock_contended') {
    return { tone: 'wait', title: t('versionUpdate.wait.lockTitle'), lines: [t('versionUpdate.autoActivate.waitingLock')], deadlineAt };
  }
  if (status?.state === 'waiting_sessions') {
    return { tone: 'wait', title: sessionsWaitTitle(status.liveSessions, t), lines: [t('versionUpdate.wait.sessionsBody')], deadlineAt };
  }
  if (status?.state === 'waiting_scheduled') {
    return { tone: 'wait', title: t('versionUpdate.wait.scheduledTitle'), lines: [t('versionUpdate.wait.scheduledBody')], deadlineAt };
  }
  return { tone: 'wait', title: stepName, lines: [t('versionUpdate.phases.restart_queued_auto.description')], deadlineAt };
}

interface RestartQueuedStepProps {
  job: UpdateJobSnapshot;
  /** Extracted from job.statusUrl, for the wait's own actions. */
  jobId: string | null;
  /** The step's elapsed time. */
  aside: ReactNode;
  /** No step follows this row. */
  isLast: boolean;
  /** ADR-253: the stale-target notice carries the owner's choice; hide the plain reconfirm prompt. */
  suppressOwnerPrompt: boolean;
  /** Called after the owner skips this job's scheduled-message hold (T-1912). */
  onScheduledOverridden: () => void;
}

/** The current row while the prepared update waits to be activated. */
export function RestartQueuedStep({ job, jobId, aside, isLast, suppressOwnerPrompt, onScheduledOverridden }: RestartQueuedStepProps) {
  const { t, i18n } = useTranslation('common');
  const status = job.autoActivation;
  const ownerAction = ownerActionCopy(job, t);
  if (!ownerAction && status?.state === 'waiting_terminals') {
    return (
      <TerminalsWaitStep
        jobId={jobId}
        openTerminals={status.openTerminals}
        stepName={t('versionUpdate.phases.restart_queued_auto.name')}
        aside={aside}
        isLast={isLast}
      />
    );
  }
  if (!ownerAction && status?.state === 'waiting_scheduled' && status.scheduledDueSoon) {
    return (
      <CurrentStepRow tone="wait" title={t('versionUpdate.scheduledWait.title')} aside={aside} isLast={isLast}>
        <ScheduledWaitPanel
          dueSoon={status.scheduledDueSoon}
          jobId={jobId}
          overridden={status.scheduledOverride}
          onOverridden={onScheduledOverridden}
        />
      </CurrentStepRow>
    );
  }
  const copy = ownerAction ?? automaticCopy(job, t);
  const lines = ownerAction && suppressOwnerPrompt ? [] : copy.lines;
  const deadline = formatDeadline(copy.deadlineAt, i18n.language);
  return (
    <CurrentStepRow tone={copy.tone} title={copy.title} aside={aside} isLast={isLast}>
      {lines.length > 0 && (
        <div role={ownerAction ? 'status' : undefined}>
          {lines.map(line => <p key={line} className={DETAIL_TEXT}>{line}</p>)}
        </div>
      )}
      {deadline && <p className={DETAIL_TEXT}>{t('versionUpdate.deferral.deadline', { time: deadline })}</p>}
    </CurrentStepRow>
  );
}
