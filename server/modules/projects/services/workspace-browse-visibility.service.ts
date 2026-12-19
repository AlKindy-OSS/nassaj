/**
 * Workspace folder-picker visibility (ADR-233) for GET /api/browse-filesystem.
 *
 * Rule: in 'members' mode an ordinary member sees a directory only when it is
 * NOT inside a registered project they cannot access — i.e. the same admission
 * as spawns and terminals (canAccessProjectPath): an unregistered folder (the
 * "add project" flow) or one of their own projects passes; a hidden project's
 * folder, or anything inside it, is dropped from listings and refused when
 * browsed directly. Archived projects count as registered, so their names stay
 * hidden too. Unregistered ancestors of projects stay listable (they name no
 * project). Mode 'all', owner and admin: unchanged. The mode is read per call.
 */

import {
  canAccessProjectPath,
  isProjectMembershipEnforced,
  userCanSeeAllProjects,
} from '@/modules/database/index.js';

/** True when the caller's listing is unrestricted (mode 'all', owner or admin). */
function seesWholeWorkspace(userId: number | null): boolean {
  return !isProjectMembershipEnforced() || userCanSeeAllProjects(userId);
}

/** Whether `userId` may list the children of `dirPath`. */
export function isWorkspaceDirBrowsable(dirPath: string, userId: number | null): boolean {
  return seesWholeWorkspace(userId) || canAccessProjectPath(dirPath, userId);
}

/** Drops listing entries that are, or are inside, a project hidden from `userId`. */
export function filterBrowsableWorkspaceDirs<T extends { path: string }>(entries: T[], userId: number | null): T[] {
  if (seesWholeWorkspace(userId)) return entries;
  return entries.filter((entry) => canAccessProjectPath(entry.path, userId));
}
