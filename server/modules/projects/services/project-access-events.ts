/**
 * The one "project access lost" event (ADR-233, T-2123 condition ع1).
 *
 * Two causes end a member's live access to project content:
 *   - `member_removed`: one user leaves one project (ADR-172 removeMember);
 *   - `visibility_mode`: the platform owner switches visibility between 'all'
 *     and 'members' (ADR-233), which can end many users' access at once.
 *
 * Both are published HERE so every registered listener (live-subscription
 * teardown, the pooled agy processes, ...) runs for both causes; nothing
 * revokes live access by calling a teardown directly. Listeners are wired once
 * in server/index.js and may return a counts object, which the publisher of a
 * `visibility_mode` change aggregates into its sweep audit.
 */

import type { ProjectVisibilityMode } from '@/modules/database/index.js';

/** One member removed from one project (ADR-172). */
export type MemberRemovedAccessLost = {
  cause: 'member_removed';
  projectId: string;
  projectPath: string;
  userId: number;
  removedBy: number | null;
  /** Whether the removed user can still READ the project (admin, mode 'all'). */
  stillHasAccess: boolean;
  /** Whether they may still write in it, or start anything there (ADR-282: owner, admin). */
  stillHasWrite: boolean;
};

/** The owner switched project visibility (ADR-233). In-memory mode already updated. */
export type VisibilityModeAccessLost = {
  cause: 'visibility_mode';
  from: ProjectVisibilityMode;
  to: ProjectVisibilityMode;
  changedBy: number;
};

export type ProjectAccessLostEvent = MemberRemovedAccessLost | VisibilityModeAccessLost;

/** Counts a listener reports (e.g. shells ended); summed by the publisher. */
export type ProjectAccessLostCounts = Record<string, number>;

type Listener = (event: ProjectAccessLostEvent) => ProjectAccessLostCounts | void;

const listeners = new Set<Listener>();

/** Registers a listener for both causes. Returns an unsubscribe. */
export function onProjectAccessLost(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/**
 * Runs every listener once, in registration order. A failing listener is logged
 * and skipped: the change it reacts to is already committed and must not be
 * undone. Returns the numeric counts summed across listeners.
 */
export function emitProjectAccessLost(event: ProjectAccessLostEvent): ProjectAccessLostCounts {
  const totals: ProjectAccessLostCounts = {};
  for (const listener of [...listeners]) {
    try {
      const counts = listener(event);
      if (!counts || typeof counts !== 'object') continue;
      for (const [key, value] of Object.entries(counts)) {
        if (typeof value === 'number' && Number.isFinite(value)) totals[key] = (totals[key] ?? 0) + value;
      }
    } catch (error) {
      console.error('[ADR-233] project-access-lost listener failed', {
        cause: event.cause,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return totals;
}
