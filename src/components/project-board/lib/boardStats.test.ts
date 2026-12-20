/**
 * B-1256 — the overall project percentage, in the owner's terms:
 *
 *   1. A phase with no tasks must not move the overall figure. It used to weigh
 *      exactly 1, the same as ONE task: invisible next to a 500-task phase, yet
 *      next to a 7-task phase six of them dragged 43% down to 23%. One number
 *      cannot mean both "one task" and "one whole phase".
 *   2. The overall figure is weighted by task count: it is the share of the
 *      project's countable tasks that are done.
 *   3. Blocked and waiting tasks are not done. They count in the denominator as
 *      unfinished work (0%), and they stay visible in the phase's done/total.
 *
 * RUNNER: NODE_ENV=test npx vitest run src/components/project-board/lib/boardStats.test.ts
 */
import { describe, expect, it } from 'vitest';

import type { ProjectBoardState } from '../types';

import { overallProgress, phaseTaskStats } from './boardStats';

type TaskSpec = { phase: string; status: string; count: number };

/** Builds a board from phases and task counts per (phase, status). */
function board(
  phases: Array<{ id: string; status: string }>,
  taskSpecs: TaskSpec[],
): ProjectBoardState {
  const tasks = taskSpecs.flatMap((spec, specIndex) =>
    Array.from({ length: spec.count }, (_, i) => ({
      id: `T-${specIndex}-${i}`,
      title: 't',
      phase: spec.phase,
      status: spec.status,
    })),
  );
  return {
    $version: 1,
    project: 'B-1256',
    phases: phases.map((phase) => ({ ...phase, title: phase.id, progress: 0 })),
    tasks,
    issues: [],
    decisions: [],
  } as unknown as ProjectBoardState;
}

describe('B-1256: overall progress is weighted by task count', () => {
  it('an empty phase next to a 500-task phase does not change the overall figure', () => {
    const tasks = [
      { phase: 'P1', status: 'done', count: 250 },
      { phase: 'P1', status: 'open', count: 250 },
    ];
    const alone = board([{ id: 'P1', status: 'current' }], tasks);
    const withEmpty = board(
      [
        { id: 'P1', status: 'current' },
        { id: 'P2', status: 'pending' },
      ],
      tasks,
    );

    expect(overallProgress(alone)).toBe(50);
    expect(overallProgress(withEmpty)).toBe(50);
  });

  it('empty phases do not drag a small project down (the nassaj-app shape: 3/7 done)', () => {
    const nassajApp = board(
      [
        { id: 'P0', status: 'current' },
        ...Array.from({ length: 6 }, (_, i) => ({ id: `P${i + 1}`, status: 'pending' })),
      ],
      [
        { phase: 'P0', status: 'done', count: 3 },
        { phase: 'P0', status: 'open', count: 4 },
      ],
    );

    // 3 of 7 tasks done → 43%, whatever the number of empty phases beside it.
    expect(overallProgress(nassajApp)).toBe(43);
  });

  it('an empty phase marked done does not inflate the overall figure either', () => {
    const state = board(
      [
        { id: 'P1', status: 'current' },
        { id: 'P2', status: 'done' },
      ],
      [
        { phase: 'P1', status: 'done', count: 1 },
        { phase: 'P1', status: 'open', count: 3 },
      ],
    );

    expect(overallProgress(state)).toBe(25);
  });

  it('is done tasks ÷ countable tasks across phases, not a mean of rounded phase figures', () => {
    // nassaj-dev's own nine phases as read on 2026-12-19 (done/countable).
    // Rounding each phase first and then averaging printed 78; the share of
    // the project's tasks that are done is 917 / 1184 = 77.45 → 77.
    const measured: Array<[string, number, number]> = [
      ['P0', 542, 732], ['P1', 9, 9], ['P2', 18, 19], ['P3', 10, 10], ['P4', 161, 174],
      ['P5', 5, 5], ['P6', 42, 43], ['P7', 117, 160], ['P8', 13, 32],
    ];
    const state = board(
      measured.map(([id]) => ({ id, status: 'current' })),
      measured.flatMap(([id, done, total]) => [
        { phase: id, status: 'done', count: done },
        { phase: id, status: 'open', count: total - done },
      ]),
    );

    expect(overallProgress(state)).toBe(77);
  });

  it('a board with no tasks anywhere falls back to the plain mean of phase statuses', () => {
    const state = board(
      [
        { id: 'P1', status: 'done' },
        { id: 'P2', status: 'pending' },
      ],
      [],
    );

    expect(overallProgress(state)).toBe(50);
  });

  it('tasks of a cancelled phase and cancelled tasks stay out of both sides', () => {
    const state = board(
      [
        { id: 'P1', status: 'current' },
        { id: 'P2', status: 'cancelled' },
      ],
      [
        { phase: 'P1', status: 'done', count: 1 },
        { phase: 'P1', status: 'open', count: 1 },
        { phase: 'P1', status: 'wontfix', count: 10 },
        { phase: 'P2', status: 'open', count: 100 },
      ],
    );

    expect(overallProgress(state)).toBe(50);
  });
});

describe('B-1256: blocked and waiting tasks are unfinished work, counted and shown', () => {
  const state = board(
    [{ id: 'P1', status: 'current' }],
    [
      { phase: 'P1', status: 'done', count: 2 },
      { phase: 'P1', status: 'blocked', count: 1 },
      { phase: 'P1', status: 'waiting', count: 1 },
    ],
  );

  it('they stay in the denominator: 2 done of 4 is 50%, not 100%', () => {
    expect(overallProgress(state)).toBe(50);
  });

  it('they are visible in the phase counts the bar label prints', () => {
    const stats = phaseTaskStats(state, state.phases![0]);

    expect(stats.done).toBe(2);
    expect(stats.total).toBe(4);
    expect(stats.progress).toBe(50);
  });
});
