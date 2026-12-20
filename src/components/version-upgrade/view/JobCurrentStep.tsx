import { useTranslation } from 'react-i18next';

import { isTerminalUpdateState, type UpdateJobSnapshot } from '../updateJobClient';
import type { UpdateSteps } from '../updateSteps';
import { formatElapsed, stageDuration } from '../updateTimings';

import { AwaitingSessionsStep } from './AwaitingSessionsStep';
import { CurrentStepRow } from './CurrentStepRow';
import { FailedStep } from './FailedStep';
import { RestartQueuedStep } from './RestartQueuedStep';
import { StepTime } from './StepRail';

interface JobCurrentStepProps {
  job: UpdateJobSnapshot;
  steps: UpdateSteps;
  /** Extracted from job.statusUrl, for a wait's own actions. */
  jobId: string | null;
  /** The server clock's "now" (epoch ms), ticking while the job runs. */
  nowMs: number;
  /** What a failure means for the installed version; null when the header says it. */
  failureStatusLine: string | null;
  /** ADR-253: the stale-target notice carries the owner's choice; hide the plain reconfirm prompt. */
  suppressOwnerPrompt: boolean;
  /** Called after the owner skips this job's scheduled-message hold (T-1912). */
  onScheduledOverridden: () => void;
}

/**
 * The timeline's highlighted row for the job's state: the running step, the
 * wait it sits in, or the step that failed. Null once the job ended cleanly.
 */
export function JobCurrentStep({ job, steps, jobId, nowMs, failureStatusLine, suppressOwnerPrompt, onScheduledOverridden }: JobCurrentStepProps) {
  const { t } = useTranslation('common');
  const terminal = isTerminalUpdateState(job.state);
  if (steps.isFailed) {
    return <FailedStep job={job} failedPhase={steps.failed} statusLine={failureStatusLine} live={!terminal} />;
  }
  if (terminal) return null;

  const duration = stageDuration(job, job.state, nowMs, false);
  const aside = duration && <StepTime time={formatElapsed(duration.ms)} live={duration.live} strong />;
  const isLast = steps.upcoming.length === 0;
  if (job.state === 'awaiting_sessions') {
    return <AwaitingSessionsStep deferral={job.deferral} aside={aside} isLast={isLast} />;
  }
  if (job.state === 'restart_queued') {
    return (
      <RestartQueuedStep
        job={job}
        jobId={jobId}
        aside={aside}
        isLast={isLast}
        suppressOwnerPrompt={suppressOwnerPrompt}
        onScheduledOverridden={onScheduledOverridden}
      />
    );
  }
  // ADR-207: a prepared build existed but was not adopted, so this step built afresh.
  const rebuilt = job.state === 'staging' && !job.prestaged && job.prestageRejectedReason;
  return (
    <CurrentStepRow
      tone="active"
      title={t(`versionUpdate.phases.${job.state}.name`)}
      aside={aside}
      description={t(`versionUpdate.phases.${job.state}.description`)}
      isLast={isLast}
    >
      {rebuilt && <p className="text-[13px] leading-6 text-muted-foreground">{t('versionUpdate.prestage.jobRebuilt')}</p>}
    </CurrentStepRow>
  );
}
