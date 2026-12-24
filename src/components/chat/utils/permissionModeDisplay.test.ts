import { describe, expect, it } from 'vitest';

import { isUnattendedRiskMode, permissionModeDotClass, permissionModeLabelKey } from './permissionModeDisplay';

describe('permission mode display (composer bar and schedules)', () => {
  it.each(['default', 'acceptEdits', 'auto', 'bypassPermissions', 'plan'])('names %s with the composer bar key', (mode) => {
    expect(permissionModeLabelKey(mode)).toBe(`codex.modes.${mode}`);
  });

  it('falls back to the default label for a missing or unknown mode, as the composer bar does', () => {
    expect(permissionModeLabelKey(undefined)).toBe('codex.modes.default');
    expect(permissionModeLabelKey('yolo')).toBe('codex.modes.default');
  });

  it('keeps the composer bar dot colour for each mode', () => {
    expect(permissionModeDotClass('default')).toBe('bg-muted-foreground');
    expect(permissionModeDotClass('acceptEdits')).toBe('bg-green-500');
    expect(permissionModeDotClass('auto')).toBe('bg-blue-500');
    expect(permissionModeDotClass('bypassPermissions')).toBe('bg-orange-500');
    expect(permissionModeDotClass('plan')).toBe('bg-primary');
  });

  it('gives a missing or unknown mode the default dot, matching its default label', () => {
    expect(permissionModeDotClass(undefined)).toBe('bg-muted-foreground');
    expect(permissionModeDotClass('yolo')).toBe('bg-muted-foreground');
  });

  it('flags only the modes that act without asking', () => {
    expect(['default', 'acceptEdits', 'auto', 'bypassPermissions', 'plan', undefined].map((mode) => isUnattendedRiskMode(mode, 'claude')))
      .toEqual([false, false, true, true, false, false]);
  });
});
