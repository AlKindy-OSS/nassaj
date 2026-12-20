/**
 * T-2216: the dialog's step model — what is done, current, failed and still to
 * run — and the plain-words deadline.
 */
import { describe, expect, it } from 'vitest';

import { normalizeUpdateJob, type UpdateJobSnapshot } from './updateJobClient';
import {
  completedStepsDuration,
  failedBeforeActivation,
  failureStatusKey,
  resolveUpdateSteps,
  stepLabelKey,
  updateHeadingKey,
} from './updateSteps';
import { formatDeadline } from './updateTimings';

const job = (body: Record<string, unknown>): UpdateJobSnapshot =>
  normalizeUpdateJob({ strategy: 'git-checkout-v2', ...body });
const at = (state: string, seconds: number) => ({ state, enteredAtMs: seconds * 1000 });

describe('resolveUpdateSteps', () => {
  it('splits a running job into done, current and upcoming, with the same basis as the percentage', () => {
    const steps = resolveUpdateSteps(job({ state: 'activating' }));
    expect(steps.completed).toHaveLength(6);
    expect(steps.current).toBe('activating');
    expect(steps.upcoming).toEqual(['runtime_verifying', 'activated']);
    expect(steps.stepNumber).toBe(7);
    expect(steps.percent).toBe(67);
  });

  it('counts every step as done on success', () => {
    const steps = resolveUpdateSteps(job({ state: 'activated' }));
    expect(steps.isSuccess).toBe(true);
    expect(steps.completed).toHaveLength(9);
    expect(steps.current).toBeNull();
    expect(steps.upcoming).toEqual([]);
  });

  it('marks the failing step the server named, and never guesses one (B-1381)', () => {
    const named = resolveUpdateSteps(job({ state: 'failed', failedPhase: 'staging' }));
    expect(named.failed).toBe('staging');
    expect(named.completed).toHaveLength(3);
    expect(named.upcoming).toHaveLength(5);
    const unnamed = resolveUpdateSteps(job({ state: 'failed' }));
    expect(unnamed.failed).toBeNull();
    expect(unnamed.completed).toEqual([]);
    expect(unnamed.upcoming).toEqual([]);
    expect(unnamed.percent).toBeNull();
  });

  it('reads the finished steps of a parked job from the server timeline', () => {
    const parked = resolveUpdateSteps(job({
      state: 'awaiting_sessions', stageTimeline: [at('accepted', 0), at('awaiting_sessions', 2)],
    }));
    expect(parked.current).toBeNull();
    expect(parked.completed).toEqual(['accepted']);
    expect(parked.upcoming).toHaveLength(8);
    expect(resolveUpdateSteps(job({ state: 'awaiting_sessions' })).completed).toEqual([]);
  });

  it('uses the release-layout list for that strategy', () => {
    const steps = resolveUpdateSteps(job({ state: 'downloading', strategy: 'release-layout-v2' }));
    expect(steps.phases).toHaveLength(11);
    expect(steps.current).toBe('downloading');
  });
});

describe('completedStepsDuration', () => {
  it('sums the finished steps from server times, and is null when none was timed', () => {
    const timed = job({
      state: 'staging', stageTimeline: [at('accepted', 0), at('resolving', 10), at('resolved', 15), at('staging', 30)],
    });
    expect(completedStepsDuration(timed, resolveUpdateSteps(timed))).toBe(30_000);
    const untimed = job({ state: 'staging' });
    expect(completedStepsDuration(untimed, resolveUpdateSteps(untimed))).toBeNull();
  });
});

describe('failedBeforeActivation', () => {
  const verdict = (body: Record<string, unknown>) => {
    const snapshot = job(body);
    return failedBeforeActivation(snapshot, resolveUpdateSteps(snapshot));
  };

  it('is true only for a failure the server places before activation', () => {
    expect(verdict({ state: 'failed', failedPhase: 'staging' })).toBe(true);
    expect(verdict({ state: 'failed', failedPhase: 'restart_queued' })).toBe(true);
    expect(verdict({ state: 'failed', failedPhase: 'activating' })).toBe(false);
    expect(verdict({ state: 'failed', failedPhase: 'runtime_verifying' })).toBe(false);
  });

  it('falls back to the timeline when no step is named, and claims nothing without one', () => {
    expect(verdict({ state: 'failed', stageTimeline: [at('accepted', 0), at('failed', 3)] })).toBe(true);
    expect(verdict({ state: 'failed', stageTimeline: [at('accepted', 0), at('activating', 3), at('failed', 5)] })).toBe(false);
    expect(verdict({ state: 'failed' })).toBe(false);
  });

  it('never claims it for a rollback, a manual recovery or a running job', () => {
    expect(verdict({ state: 'rolled_back', failedPhase: 'staging' })).toBe(false);
    expect(verdict({ state: 'manual_recovery_required' })).toBe(false);
    expect(verdict({ state: 'staging' })).toBe(false);
  });
});

describe('labels and headings', () => {
  const queued = (autoActivation: Record<string, unknown> | null, autoActivate = true) =>
    job({ state: 'restart_queued', autoActivate, autoActivation });

  it('names the queued restart "automatic" only while it still runs by itself', () => {
    expect(stepLabelKey(queued(null), 'restart_queued')).toBe('versionUpdate.phases.restart_queued_auto');
    expect(stepLabelKey(queued({ state: 'expired' }), 'restart_queued')).toBe('versionUpdate.phases.restart_queued');
    expect(stepLabelKey(queued({ state: 'refused', terminal: true }), 'restart_queued')).toBe('versionUpdate.phases.restart_queued');
    expect(stepLabelKey(queued(null, false), 'restart_queued')).toBe('versionUpdate.phases.restart_queued');
    expect(stepLabelKey(queued(null), 'staging')).toBe('versionUpdate.phases.staging');
  });

  it('picks the heading for what is happening to the update', () => {
    expect(updateHeadingKey(job({ state: 'staging' }), false, false)).toBe('versionUpdate.heading.running');
    expect(updateHeadingKey(job({ state: 'restart_queued' }), true, false)).toBe('versionUpdate.heading.scheduled');
    expect(updateHeadingKey(job({ state: 'restart_queued' }), false, true)).toBe('versionUpdate.heading.ready');
    expect(updateHeadingKey(job({ state: 'activated' }), false, false)).toBe('versionUpdate.heading.done');
    expect(updateHeadingKey(job({ state: 'cancelled' }), false, false)).toBe('versionUpdate.heading.cancelled');
    expect(updateHeadingKey(job({ state: 'superseded' }), false, false)).toBe('versionUpdate.heading.superseded');
    expect(updateHeadingKey(job({ state: 'rolled_back' }), false, false)).toBe('versionUpdate.heading.failed');
  });

  it('keeps each failure state on its existing wording', () => {
    expect(failureStatusKey('failed')).toBe('versionUpdate.jobStatus.failed');
    expect(failureStatusKey('rolled_back')).toBe('versionUpdate.jobStatus.rollback');
    expect(failureStatusKey('rollback_pending')).toBe('versionUpdate.jobStatus.rollback');
    expect(failureStatusKey('manual_recovery_required')).toBe('versionUpdate.jobStatus.manual');
    expect(failureStatusKey('superseded')).toBe('versionUpdate.jobStatus.superseded');
    expect(failureStatusKey('activated')).toBeNull();
  });
});

describe('formatDeadline', () => {
  const now = new Date(2026, 11, 15, 14, 0, 0).getTime();

  it('says today or tomorrow in plain words, with Western digits', () => {
    expect(formatDeadline(new Date(2026, 11, 15, 21, 30).getTime(), 'en', now)).toMatch(/^today 09:30/);
    expect(formatDeadline(new Date(2026, 11, 16, 0, 20).getTime(), 'en', now)).toMatch(/^tomorrow 12:20/);
    const arabic = formatDeadline(new Date(2026, 11, 16, 0, 20).getTime(), 'ar', now);
    expect(arabic).toMatch(/^غدًا /);
    expect(arabic).toMatch(/12:20/);
    expect(arabic).not.toMatch(/[٠-٩]/);
  });

  it('names the date further out, and is empty without a deadline', () => {
    expect(formatDeadline(new Date(2026, 11, 20, 8, 0).getTime(), 'en', now)).toMatch(/12\/20\/26/);
    expect(formatDeadline(null, 'en', now)).toBe('');
    expect(formatDeadline(undefined, 'ar', now)).toBe('');
  });
});
