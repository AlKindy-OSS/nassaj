import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import {
  automaticReturnI18nArgs,
  isScheduledUpdate,
  isTerminalUpdateState,
  type UpdateJobSnapshot,
} from '../updateJobClient';
import { completedStepsDuration, failureStatusKey, stepLabelKey, type UpdateSteps } from '../updateSteps';
import { formatElapsed, stageDuration } from '../updateTimings';
import { useTickingNow } from '../useTickingNow';

import type { CompletedStep } from './CollapsedStepsRow';
import { JobCurrentStep } from './JobCurrentStep';
import { UpdateNotice } from './UpdateNotice';
import { UpdateProgressLine } from './UpdateProgressLine';
import { UpdateTerminalLog } from './UpdateTerminalLog';
import { UpdateTimeline } from './UpdateTimeline';

interface UpdateJobViewProps {
  job: UpdateJobSnapshot;
  steps: UpdateSteps;
  /** Extracted from job.statusUrl, for a wait's own actions. */
  jobId: string | null;
  /** Server-minus-browser clock offset (ms) for the live timers. */
  clockOffsetMs: number;
  /** The header already says the node is still on its version, so the failed step need not. */
  stillOn: boolean;
  /** ADR-253: the stale-target notice carries the owner's choice; hide the plain reconfirm prompt. */
  suppressOwnerPrompt: boolean;
  /** Called after the owner skips this job's scheduled-message hold (T-1912). */
  onScheduledOverridden: () => void;
}

/**
 * The body of the dialog while a job exists: the progress line, the timeline
 * and the terminal output. Stage timers tick only while the job runs; finished
 * ones come from server times alone.
 */
export function UpdateJobView({ job, steps, jobId, clockOffsetMs, stillOn, suppressOwnerPrompt, onScheduledOverridden }: UpdateJobViewProps) {
  const { t } = useTranslation('common');
  const [stepsOpen, setStepsOpen] = useState(false);
  const terminal = isTerminalUpdateState(job.state);
  const now = useTickingNow(!terminal, clockOffsetMs);
  // ADR-252 S6: a scheduled wait is not a slow update — no bar, no percentage.
  const scheduled = isScheduledUpdate(job);
  const running = !terminal && !steps.isFailed;

  const completed: CompletedStep[] = steps.completed.map(phase => {
    const duration = stageDuration(job, phase, now, true);
    return {
      key: phase,
      name: t(`${stepLabelKey(job, phase)}.name`),
      remark: phase === 'staging' && !job.prestaged && job.prestageRejectedReason ? t('versionUpdate.prestage.jobRebuilt') : null,
      time: duration ? formatElapsed(duration.ms) : null,
    };
  });
  const completedMs = completedStepsDuration(job, steps);
  const upcoming = running ? steps.upcoming.map(phase => ({ key: phase, name: t(`${stepLabelKey(job, phase)}.name`) })) : [];
  const statusKey = stillOn ? null : failureStatusKey(job.state);
  // A quiet frame (scheduled, done, cancelled) keeps the console behind the opened step list.
  const logVisible = Boolean(job.statusUrl) && !steps.isFailed && ((running && !scheduled) || stepsOpen);

  // A degraded return (ADR-283 §3.6) has no failed step yet, so the sentence stands on its own.
  const returned = job.automaticReturn && !steps.isFailed ? automaticReturnI18nArgs(job.automaticReturn) : null;

  return (
    <>
      {returned && (
        <div className="px-6 pb-3">
          <UpdateNotice tone="warning" role="status">{t(returned.key, returned.params)}</UpdateNotice>
        </div>
      )}
      {running && !scheduled && steps.percent !== null && steps.stepNumber !== null && (
        <UpdateProgressLine
          current={steps.stepNumber}
          total={steps.phases.length}
          percent={steps.percent}
          elapsed={job.createdAtMs == null ? null : formatElapsed(now - job.createdAtMs)}
        />
      )}
      <UpdateTimeline
        completed={completed}
        completedTime={completedMs === null ? null : formatElapsed(completedMs)}
        completedOpen={stepsOpen}
        onToggleCompleted={() => setStepsOpen(open => !open)}
        current={(running || steps.isFailed) && (
          <JobCurrentStep
            job={job}
            steps={steps}
            jobId={jobId}
            nowMs={now}
            failureStatusLine={statusKey ? t(statusKey, { version: job.targetVersion }) : null}
            suppressOwnerPrompt={suppressOwnerPrompt}
            onScheduledOverridden={onScheduledOverridden}
          />
        )}
        upcoming={upcoming}
      />
      {job.state === 'cancelled' && (
        <div className="px-6 pb-3">
          <UpdateNotice>{t('versionUpdate.deferral.cancelledMessage')}</UpdateNotice>
        </div>
      )}
      {logVisible && (
        <div className="px-6 pb-4">
          <UpdateTerminalLog statusUrl={job.statusUrl} live={!terminal} />
        </div>
      )}
    </>
  );
}
