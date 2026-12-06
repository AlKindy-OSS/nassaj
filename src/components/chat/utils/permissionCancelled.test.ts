/**
 * T-2126 stage 2 (ADR-237 D7) — a pending prompt retagged starter-only at a
 * steer arrives as `permission_cancelled` with reason `steer_starter_only`:
 * every other viewer drops it (they can no longer answer it); the starter
 * keeps it, now allow-once (steerTainted hides "allow and remember").
 */
import { describe, expect, it } from 'vitest';

import type { PendingPermissionRequest } from '../types/types';

import { applyPermissionCancelled } from './permissionCancelled';

const list: PendingPermissionRequest[] = [
  { requestId: 'r1', toolName: 'Write' },
  { requestId: 'r2', toolName: 'Bash' },
];

describe('applyPermissionCancelled', () => {
  it('an ordinary cancellation drops the prompt for everyone', () => {
    expect(applyPermissionCancelled(list, { requestId: 'r1', reason: 'timeout' }, 1).map((r) => r.requestId)).toEqual(['r2']);
  });

  it('a starter-only retag drops the prompt for a mirror', () => {
    const next = applyPermissionCancelled(list, { requestId: 'r1', reason: 'steer_starter_only', starterUserId: 1 }, 2);
    expect(next.map((r) => r.requestId)).toEqual(['r2']);
  });

  it('a starter-only retag keeps the prompt for the starter, allow-once', () => {
    const next = applyPermissionCancelled(list, { requestId: 'r1', reason: 'steer_starter_only', starterUserId: 1 }, 1);
    expect(next).toEqual([{ requestId: 'r1', toolName: 'Write', steerTainted: true }, list[1]]);
  });

  it('an unknown viewer or starter fails closed (drops it)', () => {
    expect(applyPermissionCancelled(list, { requestId: 'r1', reason: 'steer_starter_only', starterUserId: 1 }, null))
      .toHaveLength(1);
    expect(applyPermissionCancelled(list, { requestId: 'r1', reason: 'steer_starter_only' }, 1)).toHaveLength(1);
  });

  it('no requestId changes nothing', () => {
    expect(applyPermissionCancelled(list, { reason: 'timeout' }, 1)).toBe(list);
  });
});
