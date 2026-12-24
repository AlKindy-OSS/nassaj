/**
 * Lifecycle hook of the pooled agy ACP processes (T-2094), wired once from
 * server/index.js: a member must not keep a live agy process in a project they
 * just lost. Grant revocation, decline and owner disable reach pooled
 * processes through warm-credential-processes.js (registered by the runner).
 *
 * ADR-233 (T-2123 ع1): subscribed to the unified project-access-lost event, so
 * both a member removal and the owner's switch to 'members' reach the pool.
 */

import fs from 'node:fs';

import { logicalProjectPathForWorkspace } from '../../../session-workspaces/index.js';

import { killPooledAgyForMember, killPooledAgyWhere } from './agy-acp-runner.js';

/** Every session overlay lies under this folder of its repository's common git directory. */
const OVERLAY_INSTANCES = '/nassaj-session-overlays/instances/';

function realPathOr(target, fallback) {
  try {
    return fs.realpathSync(target);
  } catch {
    return fallback;
  }
}

/** Whether `folder` is `root` or lies inside it. */
function isWithin(folder, root) {
  const base = root.replace(/\/+$/, '');
  return folder === base || folder.startsWith(`${base}/`);
}

/**
 * Whether a process working in `cwd` runs for the project at `projectPath` (B-2185). An overlay is
 * judged by the project it was made for, not by where it lies: the overlay of a linked worktree is
 * inside the main repository. An overlay that names no project any more answers true: ending a
 * process that may belong to another project is preferred to leaving one the member lost. Any other
 * folder counts by the path it was started in as well as by its real one: it may have been deleted
 * since, or be a link that leads out of the project.
 */
function runsInProject(cwd, projectPath) {
  const started = String(cwd);
  const workspace = realPathOr(started, started);
  const logical = logicalProjectPathForWorkspace(workspace);
  if (logical === workspace && (started.includes(OVERLAY_INSTANCES) || workspace.includes(OVERLAY_INSTANCES)
    || isWithin(started, projectPath))) return true;
  return isWithin(logical, realPathOr(projectPath, projectPath));
}

/**
 * Subscribes the pool to project-access loss.
 * @param {{
 *   onProjectAccessLost: (l: (e: any) => void) => () => void,
 *   canUseWorkspacePath?: (userId: number, cwd: string) => boolean,
 *   killPooledWhere?: (shouldKill: (entry: { userId: number, cwd: string }) => boolean) => number,
 * }} hooks `canUseWorkspacePath` is the spawn launch gate (owner/admin
 *   included), required for the visibility switch.
 * @returns {() => void} unsubscribe
 */
export function wireAgyAcpLifecycle({
  onProjectAccessLost,
  canUseWorkspacePath,
  killPooledWhere = (shouldKill) => killPooledAgyWhere(shouldKill, { reason: 'project_visibility_changed' }),
}) {
  return onProjectAccessLost((event) => {
    if (event?.cause === 'visibility_mode') {
      if (event.to !== 'members') return { agyKilled: 0 };
      // Fail closed: without the launch gate every pooled process is unverifiable.
      const allowed = typeof canUseWorkspacePath === 'function' ? canUseWorkspacePath : () => false;
      return { agyKilled: killPooledWhere((entry) => {
        try {
          return !allowed(entry.userId, entry.cwd);
        } catch {
          return true;
        }
      }) };
    }
    if (event?.stillHasWrite || !Number.isInteger(event?.userId)) return undefined;
    killPooledAgyForMember(event.userId, {
      inScope: (cwd) => runsInProject(cwd, event.projectPath), reason: 'member_removed',
    });
    return undefined;
  });
}
