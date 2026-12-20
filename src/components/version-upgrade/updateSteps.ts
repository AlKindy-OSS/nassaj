/**
 * The update dialog's step model (T-2216): which steps are done, which one is
 * current or failed, and which have not run yet. Derived only from the server's
 * job snapshot, so every frame of the dialog reads the same split.
 */

import {
  inferStrategy,
  phaseListForStrategy,
  updateJobPercent,
  type UpdateJobSnapshot,
  type UpdateJobState,
} from './updateJobClient';
import { stageDuration } from './updateTimings';

/** Terminal states that read as a failure. `cancelled` is terminal but not one. */
export const FAILURE_STATES: ReadonlySet<UpdateJobState> = new Set<UpdateJobState>([
  'failed', 'rolled_back', 'rollback_pending', 'manual_recovery_required', 'superseded',
]);

export interface UpdateSteps {
  /** Every step of the job's strategy, in order. */
  phases: ReadonlyArray<UpdateJobState>;
  completed: UpdateJobState[];
  /** The running step; null when the job waits outside the list, ended, or failed. */
  current: UpdateJobState | null;
  /** The step the server named as failing; null when it named none. */
  failed: UpdateJobState | null;
  /** Steps after the current or failed one. */
  upcoming: UpdateJobState[];
  isFailed: boolean;
  isSuccess: boolean;
  /** 1-based number of the current step; null without one. */
  stepNumber: number | null;
  /** Completed steps over all steps (0–100); null outside the success path. */
  percent: number | null;
}

/**
 * The failing step: the server's `failedPhase`, else the job state when it is
 * itself a listed step; -1 when unknown. B-1381: an unknown failing step marks
 * none. Guessing one mislabels staging failures.
 */
function failedPhaseIndex(job: UpdateJobSnapshot, phases: ReadonlyArray<UpdateJobState>): number {
  const named = job.failedPhase ? phases.indexOf(job.failedPhase as UpdateJobState) : -1;
  return named !== -1 ? named : phases.indexOf(job.state);
}

/** How many leading steps the server's timeline shows the job has been through. */
function visitedStepCount(job: UpdateJobSnapshot, phases: ReadonlyArray<UpdateJobState>): number {
  const seen = new Set(job.stageTimeline?.map(entry => entry.state));
  return phases.reduce((count, phase, index) => (seen.has(phase) ? index + 1 : count), 0);
}

/** Split the job's steps into completed, current or failed, and upcoming. */
export function resolveUpdateSteps(job: UpdateJobSnapshot): UpdateSteps {
  const strategy = inferStrategy(job.state, job.strategy);
  const phases = phaseListForStrategy(strategy);
  const isFailed = FAILURE_STATES.has(job.state);
  const isSuccess = job.state === 'activated';
  const base = { phases, isFailed, isSuccess, percent: updateJobPercent(job.state, strategy) };
  if (isSuccess) {
    return { ...base, completed: [...phases], current: null, failed: null, upcoming: [], stepNumber: null };
  }
  if (isFailed) {
    const index = failedPhaseIndex(job, phases);
    const known = index !== -1;
    return {
      ...base,
      completed: known ? phases.slice(0, index) : [],
      current: null,
      failed: known ? phases[index] : null,
      upcoming: known ? phases.slice(index + 1) : [],
      stepNumber: null,
    };
  }
  const index = phases.indexOf(job.state);
  if (index === -1) {
    const visited = visitedStepCount(job, phases);
    return {
      ...base, completed: phases.slice(0, visited), current: null, failed: null,
      upcoming: phases.slice(visited), stepNumber: null,
    };
  }
  return {
    ...base, completed: phases.slice(0, index), current: phases[index], failed: null,
    upcoming: phases.slice(index + 1), stepNumber: index + 1,
  };
}

/**
 * Time spent in the completed steps, summed from the server's timeline. Null
 * when the server timed none of them.
 */
export function completedStepsDuration(job: UpdateJobSnapshot, steps: UpdateSteps): number | null {
  let total = 0;
  let known = false;
  for (const phase of steps.completed) {
    const span = stageDuration(job, phase, 0, true);
    if (span) { total += span.ms; known = true; }
  }
  return known ? total : null;
}

const ACTIVATION_STATES: ReadonlyArray<UpdateJobState> = ['activating', 'runtime_verifying'];

/**
 * True when the update failed before activation began, so the node provably
 * still runs the version it started on. A rollback, a manual recovery or an
 * unknown failing step never claims that.
 */
export function failedBeforeActivation(job: UpdateJobSnapshot, steps: UpdateSteps): boolean {
  if (job.state !== 'failed') return false;
  if (steps.failed) return steps.phases.indexOf(steps.failed) < steps.phases.indexOf('activating');
  const timeline = job.stageTimeline;
  return Boolean(timeline) && !timeline!.some(entry => ACTIVATION_STATES.includes(entry.state));
}

/**
 * The i18n key of a step's name and description. A queued restart that still
 * runs by itself reads as "activates when the node is idle"; an expired consent
 * or a terminal refusal needs the owner again, so it must not say "automatic".
 */
export function stepLabelKey(job: UpdateJobSnapshot, phase: UpdateJobState): string {
  const status = job.autoActivation;
  const automatic = Boolean(job.autoActivate) && status?.state !== 'expired'
    && !(status?.state === 'refused' && status.terminal);
  return `versionUpdate.phases.${phase === 'restart_queued' && automatic ? 'restart_queued_auto' : phase}`;
}

/** The dialog title for a job: what is happening to the update right now. */
export function updateHeadingKey(job: UpdateJobSnapshot, scheduled: boolean, awaitingConfirmation: boolean): string {
  if (job.state === 'activated') return 'versionUpdate.heading.done';
  if (job.state === 'cancelled') return 'versionUpdate.heading.cancelled';
  if (job.state === 'superseded') return 'versionUpdate.heading.superseded';
  if (FAILURE_STATES.has(job.state)) return 'versionUpdate.heading.failed';
  if (scheduled) return 'versionUpdate.heading.scheduled';
  return awaitingConfirmation ? 'versionUpdate.heading.ready' : 'versionUpdate.heading.running';
}

/**
 * What a failure means for the installed version, in the wording each state
 * already had. Null for a state that is not a failure.
 */
export function failureStatusKey(state: UpdateJobState): string | null {
  if (state === 'rollback_pending' || state === 'rolled_back') return 'versionUpdate.jobStatus.rollback';
  if (state === 'manual_recovery_required') return 'versionUpdate.jobStatus.manual';
  if (state === 'failed') return 'versionUpdate.jobStatus.failed';
  if (state === 'superseded') return 'versionUpdate.jobStatus.superseded';
  return null;
}
