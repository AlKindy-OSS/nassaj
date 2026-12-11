import type { PendingPermissionRequest } from '../types/types';

/** The fields of a `permission_cancelled` frame this reducer reads. */
export interface PermissionCancelledFrame {
  requestId?: unknown;
}

/** Applies one `permission_cancelled` frame to the on-screen prompt list: the prompt is removed. */
export function applyPermissionCancelled(
  prev: PendingPermissionRequest[],
  frame: PermissionCancelledFrame,
): PendingPermissionRequest[] {
  if (typeof frame.requestId !== 'string' || !frame.requestId) return prev;
  return prev.filter((r) => r.requestId !== frame.requestId);
}
