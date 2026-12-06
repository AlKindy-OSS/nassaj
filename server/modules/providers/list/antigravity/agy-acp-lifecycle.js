/**
 * Lifecycle hook of the pooled agy ACP processes (T-2094), wired once from
 * server/index.js: a member must not keep a live agy process in a project they
 * just lost. Grant revocation, decline and owner disable reach pooled
 * processes through warm-credential-processes.js (registered by the runner).
 *
 * ADR-233 (T-2123 ع1): subscribed to the unified project-access-lost event, so
 * both a member removal and the owner's switch to 'members' reach the pool.
 */

import { killPooledAgyForMember, killPooledAgyWhere } from './agy-acp-runner.js';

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
    if (event?.stillHasAccess || !Number.isInteger(event?.userId)) return undefined;
    killPooledAgyForMember(event.userId, { cwdPrefix: event.projectPath, reason: 'member_removed' });
    return undefined;
  });
}
