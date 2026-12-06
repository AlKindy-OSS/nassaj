import type { PendingPermissionRequest } from '../types/types';

/** The fields of a `permission_cancelled` frame this reducer reads. */
export interface PermissionCancelledFrame {
  requestId?: unknown;
  reason?: unknown;
  /** Present with reason `steer_starter_only` (T-2126 / ADR-237 D7). */
  starterUserId?: unknown;
}

/**
 * Applies one `permission_cancelled` frame to the on-screen prompt list.
 * Any cancellation removes the prompt, except a starter-only retag
 * (reason `steer_starter_only`, sent when another member steered the turn):
 * the starter keeps it as allow-once (`steerTainted`), every other viewer —
 * or an unknown viewer or starter — drops it, since only the starter may
 * answer it now.
 */
export function applyPermissionCancelled(
  prev: PendingPermissionRequest[],
  frame: PermissionCancelledFrame,
  currentUserId: number | null | undefined,
): PendingPermissionRequest[] {
  if (typeof frame.requestId !== 'string' || !frame.requestId) return prev;
  const keepForStarter = frame.reason === 'steer_starter_only'
    && typeof frame.starterUserId === 'number'
    && typeof currentUserId === 'number'
    && frame.starterUserId === currentUserId;
  if (keepForStarter) {
    return prev.map((r) => (r.requestId === frame.requestId ? { ...r, steerTainted: true } : r));
  }
  return prev.filter((r) => r.requestId !== frame.requestId);
}
