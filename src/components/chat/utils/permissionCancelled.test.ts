import { describe, expect, it } from 'vitest';

import type { PendingPermissionRequest } from '../types/types';

import { applyPermissionCancelled } from './permissionCancelled';

const list: PendingPermissionRequest[] = [
  { requestId: 'r1', toolName: 'Write' },
  { requestId: 'r2', toolName: 'Bash' },
];

describe('applyPermissionCancelled', () => {
  it('a cancellation drops the prompt for everyone', () => {
    expect(applyPermissionCancelled(list, { requestId: 'r1' }).map((r) => r.requestId)).toEqual(['r2']);
  });

  it('no requestId changes nothing', () => {
    expect(applyPermissionCancelled(list, {})).toBe(list);
  });
});
