/**
 * ADR-172 (P1-2): live-subscription teardown when a member is removed.
 *
 * Registries touched and why:
 *  - chat session mirrors (websocket-writer.service): long-lived per-socket
 *    subscriptions — removed here for every session of the project.
 *  - presence (presence.service): filtered per recipient at broadcast time via
 *    getVisibleProjectPaths — a refresh is scheduled so the filter re-runs now.
 *  - live session titles (services/live-session-titles.js): computed per request
 *    from getVisibleProjectPaths — nothing persistent to close.
 *  - in-flight chat runs: NOT here (T-1854). Each run carries its own fence
 *    (fenced-run registry in project-access), revoked and aborted by the
 *    post-commit sweep inside retireProjectSubjectAccess BEFORE this listener
 *    runs. The socket is no longer closed (no 4404): it carries other projects.
 *  - runs launched outside a chat socket (POST /api/agent SSE, qa H2): still
 *    stopped by stopLaunchedTurns below, as secondary coverage.
 *  - /shell PTYs (shell-websocket.service) inside the project: socket closed,
 *    PTY killed, lease released.
 *  - internal team-chat rooms (ADR-187): their own registry — the user's room
 *    subscriptions in the project's sessions are dropped with a personal
 *    `internal-chat.membership_revoked` frame; delivery also re-checks access.
 *  - standalone terminals: an owner/admin-only surface (ADR-063 amend), and those
 *    roles keep access under canSeeAllProjects — nothing can be revoked there.
 *
 * The removed user always receives a `project_membership_revoked` event (the
 * member-removal notice; there is no generic in-app notification store).
 */

import {
  isProjectMembershipEnforced,
  projectsDb,
  sessionsDb,
  userCanSeeAllProjects,
} from '@/modules/database/index.js';
import type { ProjectVisibilityMode } from '@/modules/database/index.js';
import { canUseSession, internalChatRealtime } from '@/modules/internal-session-chat/index.js';
import type { ProjectAccessLostEvent } from '@/modules/projects/index.js';
import {
  isProjectPathWritableByUser,
  isSessionVisibleToUser,
} from '@/modules/websocket/services/chat-websocket.service.js';
import { pendingTurnStarts, type PendingTurnStarts } from '@/modules/websocket/services/pending-turn-starts.js';
import {
  listAllRunningSessions,
  listRunningSessionIdsForUser,
  presenceRefresh,
} from '@/modules/websocket/services/presence.service.js';
import { connectedClients, WS_OPEN_STATE } from '@/modules/websocket/services/websocket-state.service.js';
import {
  terminateShellSessionsForUserInProject,
  terminateShellSessionsWhere,
} from '@/modules/websocket/services/shell-websocket.service.js';
import {
  listSessionMirrorSubscriptions,
  removeSessionMirrorsForUser,
} from '@/modules/websocket/services/websocket-writer.service.js';
// eslint-disable-next-line boundaries/no-unknown -- the standalone terminal registry is a server service.
import { terminateStandaloneTerminalsWhere } from '@/services/standalone-terminals/standalone-terminal-registry.js';
import type { RealtimeClientConnection } from '@/shared/types.js';

export const PROJECT_MEMBERSHIP_REVOKED_MESSAGE_TYPE = 'project_membership_revoked';
/** ADR-233: the single frame a visibility switch sends to each socket. */
export const PROJECT_VISIBILITY_CHANGED_MESSAGE_TYPE = 'project_visibility_changed';

export type ProjectMembershipRevocation = {
  projectId: string;
  projectPath: string;
  userId: number;
  stillHasAccess: boolean;
};

type RevocationDependencies = {
  listSessionIds?: (projectPath: string) => string[];
  clients?: Iterable<RealtimeClientConnection>;
  refreshPresence?: () => void;
  terminateShells?: (userId: number, projectPath: string, projectId: string) => number;
  /** Sessions with an in-flight turn launched by the user (default: presence). */
  listRunningSessionIds?: (userId: number) => string[];
  /** Stops one in-flight turn; wired in server/index.js to abortSessionTurn. */
  abortTurn?: (sessionId: string, userId: number) => Promise<unknown> | unknown;
  /** Drops the user's internal team-chat subscriptions (default: ADR-187 registry). */
  revokeInternalChat?: (userId: number, sessionIds: string[]) => number;
  /** Ends standalone terminals the predicate refuses (default: the terminal registry). */
  terminateStandaloneTerminals?: typeof terminateStandaloneTerminalsWhere;
};

function defaultListSessionIds(projectPath: string): string[] {
  return sessionsDb.getSessionsByProjectPathIncludingArchived(projectPath).map((row) => row.session_id);
}

/**
 * Tears down the removed user's live subscriptions on the project (unless they
 * still have access, e.g. admin or enforcement off) and notifies their sockets.
 * Returns counts of mirrors removed, shells ended, turns stopped and sockets notified.
 */
export function revokeProjectLiveAccess(
  revocation: ProjectMembershipRevocation,
  dependencies: RevocationDependencies = {},
): {
  mirrorsRemoved: number;
  shellsEnded: number;
  turnsStopped: number;
  terminalsEnded: number;
  socketsNotified: number;
} {
  const listSessionIds = dependencies.listSessionIds ?? defaultListSessionIds;
  const clients = [...(dependencies.clients ?? connectedClients)];
  const refreshPresence = dependencies.refreshPresence ?? presenceRefresh;
  const terminateShells = dependencies.terminateShells ?? terminateShellSessionsForUserInProject;

  let mirrorsRemoved = 0;
  let shellsEnded = 0;
  let turnsStopped = 0;
  let terminalsEnded = 0;
  if (!revocation.stillHasAccess) {
    const projectSessionIds = listSessionIds(revocation.projectPath);
    mirrorsRemoved = removeSessionMirrorsForUser(revocation.userId, projectSessionIds);
    shellsEnded = terminateShells(revocation.userId, revocation.projectPath, revocation.projectId);
    turnsStopped = stopLaunchedTurns(revocation.userId, projectSessionIds, dependencies);
    (dependencies.revokeInternalChat ?? internalChatRealtime.revokeUserSessions)(revocation.userId, projectSessionIds);
    // ADR-233 (T-2123): the removed user's standalone terminals that the launch
    // gate now refuses end too (owner/admin always pass it).
    terminalsEnded = (dependencies.terminateStandaloneTerminals ?? terminateStandaloneTerminalsWhere)(
      (terminal) => terminal.userId === revocation.userId
        && !isWorkspacePathStillAllowed(terminal.userId, terminal.cwd),
    ).length;
    refreshPresence();
  }

  const payload = JSON.stringify({
    type: PROJECT_MEMBERSHIP_REVOKED_MESSAGE_TYPE,
    projectId: revocation.projectId,
    accessRevoked: !revocation.stillHasAccess,
  });
  let socketsNotified = 0;
  for (const client of clients) {
    if (client.readyState !== WS_OPEN_STATE || String(client.userId ?? '') !== String(revocation.userId)) {
      continue;
    }
    try {
      client.send(payload);
      socketsNotified += 1;
    } catch {
      /* a dead socket is cleaned up by its own close handler */
    }
  }
  return { mirrorsRemoved, shellsEnded, turnsStopped, terminalsEnded, socketsNotified };
}

/**
 * Owner decision 2026-09-23 (م1): stop the in-flight turns the removed user
 * LAUNCHED in this project's sessions. Kept after T-1854 (qa H2) as secondary
 * coverage for runs that never crossed a chat socket's run fence (POST
 * /api/agent SSE); for chat runs the fence has already aborted them. Other
 * members' turns are untouched — presence records each run under its launcher. Abort failures are logged and
 * never undo the removal. Returns the number of abort requests issued.
 */
function stopLaunchedTurns(userId: number, projectSessionIds: string[], dependencies: RevocationDependencies): number {
  if (!dependencies.abortTurn) {
    return 0;
  }
  const inProject = new Set(projectSessionIds);
  const running = (dependencies.listRunningSessionIds ?? listRunningSessionIdsForUser)(userId)
    .filter((sessionId) => inProject.has(sessionId));
  for (const sessionId of running) {
    Promise.resolve()
      .then(() => dependencies.abortTurn?.(sessionId, userId))
      .catch((error: unknown) => console.error('[ADR-172] stopping removed member turn failed', {
        sessionId, error: error instanceof Error ? error.message : String(error),
      }));
  }
  return running.length;
}

/** Boundaries of the ADR-233 sweep; defaults are the live registries. */
export type VisibilitySweepDependencies = RevocationDependencies & {
  /** Stops one in-flight turn (abortSessionTurn in server/index.js). */
  abortTurn?: (sessionId: string, userId: number) => Promise<unknown> | unknown;
  /** Live mirror subscriptions (default: the websocket writer registry). */
  listMirrorSubscriptions?: () => Array<{ sessionId: string; userId: number }>;
  /** Turns admitted but not yet started (default: the chat dispatch registry). */
  pendingStarts?: PendingTurnStarts;
};

/** Counts of one ADR-233 sweep, recorded on `project_visibility_sweep_completed`. */
export type VisibilitySweepCounts = {
  mirrorsRemoved: number;
  shellsEnded: number;
  /** Abort REQUESTS issued for running turns; confirmation is asynchronous. */
  turnStopRequests: number;
  standaloneTerminalsEnded: number;
  internalChatDropped: number;
  socketsNotified: number;
  usersAffected: number;
  pendingStartsStopped: number;
  /** Stages that threw; the remaining stages still ran (qa MEDIUM-3). */
  stageFailures: number;
};

/**
 * Single entry point for the unified project-access-lost event (ADR-233 ع1):
 * a member removal keeps the ADR-172 per-project teardown and notice; a
 * visibility switch runs the live-object sweep and the one-frame notice.
 */
export function handleProjectAccessLost(
  event: ProjectAccessLostEvent,
  dependencies: VisibilitySweepDependencies = {},
): Record<string, number> {
  if (event.cause === 'member_removed') {
    return revokeProjectLiveAccess(event, dependencies);
  }
  return sweepLiveAccessForVisibilityMode(event.to, dependencies);
}

/** Platform owner/admin keep every project in both modes (canSeeAllProjects). */
const seesAll = (userId: number): boolean => {
  try {
    return userCanSeeAllProjects(userId);
  } catch {
    return false;
  }
};

/**
 * The spawn launch gate as the visibility sweep applies it to a live process
 * bound to `cwd` (shells, pooled agy): owner/admin always pass.
 */
export function isWorkspacePathStillAllowed(userId: number, cwd: string): boolean {
  return seesAll(userId) || isProjectPathWritableByUser(cwd, userId);
}

/**
 * The project path a run is JUDGED by (B-861): its session's row when one
 * exists (an overlay cwd is not a project), else the working directory it
 * registered with. Null when neither is known; a DB fault also answers null.
 */
function judgedRunPath(sessionId: string, cwd: string | null | undefined): string | null {
  let sessionPath: string | null = null;
  try {
    sessionPath = sessionId ? sessionsDb.getSessionById(sessionId)?.project_path ?? null : null;
  } catch {
    sessionPath = null;
  }
  const judged = sessionPath || cwd || null;
  return typeof judged === 'string' && judged.trim() !== '' ? judged : null;
}

/** Launch gate of a live run; an unknown path is refused (sweep: fail closed). */
function runStillAllowed(run: { userId: number; sessionId: string; projectPath: string | null }): boolean {
  const judged = judgedRunPath(run.sessionId, run.projectPath);
  return judged !== null && isWorkspacePathStillAllowed(run.userId, judged);
}

/**
 * ADR-233 (qa HIGH-2): the late-registration check bound in the websocket
 * server. True when membership is enforced and a run that registers now (it
 * may have been admitted under 'all') fails its launcher's launch gate. The
 * run is judged by its session row, then its registered cwd, then the logical
 * project path recorded at admission (B-1826b). A run with no user or none of
 * those paths is left to its admission (false).
 */
export function isLateRunProjectAccessLost(run: {
  userId: unknown;
  sessionId: string;
  projectPath: string | null;
  admittedProjectPath?: string | null;
}): boolean {
  if (!isProjectMembershipEnforced()) return false;
  const userId = Number(run.userId);
  if (run.userId === null || run.userId === undefined || run.userId === '' || !Number.isInteger(userId)) return false;
  const admitted = typeof run.admittedProjectPath === 'string' && run.admittedProjectPath.trim() !== ''
    ? run.admittedProjectPath
    : null;
  const judged = judgedRunPath(run.sessionId, run.projectPath) ?? admitted;
  return judged !== null && !isWorkspacePathStillAllowed(userId, judged);
}

/**
 * ADR-233 ع2: after a switch to 'members' (in-memory mode already updated),
 * walks the LIVE objects — session mirrors, /shell PTYs, launched turns
 * (websocket and POST /api/agent runs both register in presence), internal
 * team-chat rooms — and re-checks each with the predicate that admitted it,
 * closing what now fails. Sessions outside any registered project and shells
 * outside registered projects or WORKSPACES_ROOT are covered by the same
 * predicates. Owner/admin objects are never touched. A switch to 'all' revokes
 * nothing. Either way every open socket gets exactly one
 * `project_visibility_changed` frame (ع3).
 */
export function sweepLiveAccessForVisibilityMode(
  mode: ProjectVisibilityMode,
  dependencies: VisibilitySweepDependencies = {},
): VisibilitySweepCounts {
  const counts: VisibilitySweepCounts = {
    mirrorsRemoved: 0, shellsEnded: 0, turnStopRequests: 0, standaloneTerminalsEnded: 0, internalChatDropped: 0,
    socketsNotified: 0, usersAffected: 0, pendingStartsStopped: 0, stageFailures: 0,
  };
  const stages: Array<[string, () => void]> = mode === 'members' ? [
    ['mirrors', () => { counts.mirrorsRemoved = removeMirrorsFailingAdmission(dependencies); }],
    ['shells', () => {
      counts.shellsEnded = terminateShellSessionsWhere(
        (shell) => !isWorkspacePathStillAllowed(shell.userId, shell.projectPath),
      ).length;
    }],
    ['pendingStarts', () => { counts.pendingStartsStopped = stopPendingStartsFailingAdmission(dependencies); }],
    ['turns', () => { counts.turnStopRequests = stopRunsFailingAdmission(dependencies); }],
    ['standaloneTerminals', () => {
      counts.standaloneTerminalsEnded = (dependencies.terminateStandaloneTerminals ?? terminateStandaloneTerminalsWhere)(
        (terminal) => !isWorkspacePathStillAllowed(terminal.userId, terminal.cwd),
      ).length;
    }],
    ['internalChat', () => {
      counts.internalChatDropped = internalChatRealtime.revokeWhere((userId, sessionId) => !seesAll(userId)
        && !canUseSession(sessionId, userId, 'read')).length;
    }],
    ['presence', () => { (dependencies.refreshPresence ?? presenceRefresh)(); }],
  ] : [];
  stages.push(['notify', () => {
    const notified = notifyVisibilityChanged(mode, [...(dependencies.clients ?? connectedClients)]);
    counts.socketsNotified = notified.sockets;
    counts.usersAffected = notified.usersWithRevocations;
  }]);
  // qa MEDIUM-3: one failing stage must not leave the later stages undone.
  for (const [stage, run] of stages) {
    try {
      run();
    } catch (error) {
      counts.stageFailures += 1;
      console.error('[ADR-233] visibility sweep stage failed', {
        stage, error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return counts;
}

/** Removes every mirror whose viewer the session read predicate now refuses. */
function removeMirrorsFailingAdmission(dependencies: VisibilitySweepDependencies): number {
  let removed = 0;
  for (const { sessionId, userId } of (dependencies.listMirrorSubscriptions ?? listSessionMirrorSubscriptions)()) {
    if (seesAll(userId) || isSessionVisibleToUser(sessionId, userId)) continue;
    removed += removeSessionMirrorsForUser(userId, [sessionId]);
  }
  return removed;
}

/** Marks admitted-but-unstarted turns whose starter lost the project (qa HIGH-2). */
function stopPendingStartsFailingAdmission(dependencies: VisibilitySweepDependencies): number {
  return (dependencies.pendingStarts ?? pendingTurnStarts).stopWhere((entry) => {
    const userId = entry.starterUserId;
    if (userId === null || !Number.isInteger(userId) || seesAll(userId)) return false;
    return !runStillAllowed({ userId, sessionId: entry.sessionId ?? '', projectPath: entry.projectPath ?? null });
  }).length;
}

/** Aborts every presence-tracked run whose launch gate now refuses its launcher. */
function stopRunsFailingAdmission(dependencies: VisibilitySweepDependencies): number {
  if (!dependencies.abortTurn) return 0;
  let stopped = 0;
  for (const run of listAllRunningSessions()) {
    const userId = Number(run.userId);
    if (!Number.isInteger(userId) || seesAll(userId)) continue;
    if (runStillAllowed({ userId, sessionId: run.sessionId, projectPath: run.projectPath })) continue;
    stopped += 1;
    Promise.resolve()
      .then(() => dependencies.abortTurn?.(run.sessionId, userId))
      .catch((error: unknown) => console.error('[ADR-233] stopping a run after the visibility switch failed', {
        sessionId: run.sessionId, error: error instanceof Error ? error.message : String(error),
      }));
  }
  return stopped;
}

/** Active project ids the user can no longer see (always empty for owner/admin or mode 'all'). */
function revokedProjectIdsFor(userId: number, mode: ProjectVisibilityMode, projectIds: string[]): string[] {
  if (mode !== 'members' || !Number.isInteger(userId) || seesAll(userId)) return [];
  return projectIds.filter((projectId) => !projectsDb.isProjectVisibleToUser(projectId, userId));
}

/** One `project_visibility_changed` frame per open socket; the user's list is computed once. */
function notifyVisibilityChanged(
  mode: ProjectVisibilityMode,
  clients: RealtimeClientConnection[],
): { sockets: number; usersWithRevocations: number } {
  const projectIds = mode === 'members' ? projectsDb.getProjectPaths().map((row) => row.project_id) : [];
  const payloadByUser = new Map<string, { payload: string; revoked: number }>();
  let sockets = 0;
  for (const client of clients) {
    if (client.readyState !== WS_OPEN_STATE) continue;
    // A socket with no authenticated user has no projects to lose or regain.
    if (client.userId === null || client.userId === undefined || client.userId === '') continue;
    const key = String(client.userId);
    let entry = payloadByUser.get(key);
    if (!entry) {
      const revokedProjectIds = revokedProjectIdsFor(Number(client.userId), mode, projectIds);
      entry = {
        payload: JSON.stringify({ type: PROJECT_VISIBILITY_CHANGED_MESSAGE_TYPE, mode, revokedProjectIds }),
        revoked: revokedProjectIds.length,
      };
      payloadByUser.set(key, entry);
    }
    try {
      client.send(entry.payload);
      sockets += 1;
    } catch {
      /* a dead socket is cleaned up by its own close handler */
    }
  }
  const usersWithRevocations = [...payloadByUser.values()].filter((entry) => entry.revoked > 0).length;
  return { sockets, usersWithRevocations };
}
