import { afterEach, describe, expect, it } from 'vitest';

import { OWNER_TOGGLEABLE_HARNESS_IDS } from '../../../../../../shared/harness-availability.contract';
import {
  __resetHarnessAvailabilityStore,
  applyHarnessAvailabilityResponse,
} from '../../../../../stores/harnessAvailabilityStore';

import {
  availableSettingsAgents,
  isUsableDefaultSettingsAgent,
  resolveInitialSettingsAgent,
  visibleSettingsAgents,
} from './visibleAgents';

describe('visibleSettingsAgents (T-1760 order)', () => {
  it('orders tiles by each company’s first generative-AI release', () => {
    expect(visibleSettingsAgents()).toEqual([
      'antigravity', 'codex', 'claude', 'dsh', 'opencode',
    ]);
  });

  it('hides globally disabled providers that are not coming-soon', () => {
    const agents = visibleSettingsAgents();
    expect(agents).not.toContain('glm');
    // hermes: disabled 2026-09-28 (owner decision), not a coming-soon tile.
    expect(agents).not.toContain('hermes');
    // qwen: disabled 2026-09-28 (owner decision), key to move to the OpenCode carrier.
    expect(agents).not.toContain('qwen');
    // cursor, kimi, and legacy deepseek API body stay hidden; DSH is the active harness.
    for (const hidden of ['cursor', 'kimi', 'deepseek']) expect(agents).not.toContain(hidden);
    expect(agents).toContain('dsh');
  });
});

/**
 * ADR-258 M1 (T-2231): the agents bar is a harness-picking surface, so it reads
 * the owner's switch. `visibleSettingsAgents()` stays the static list that the
 * vendor/key guards (T-1205) ask; `availableSettingsAgents()` narrows it.
 */
describe('availableSettingsAgents / resolveInitialSettingsAgent — owner switch (ADR-258)', () => {
  afterEach(() => __resetHarnessAvailabilityStore());

  it.each(OWNER_TOGGLEABLE_HARNESS_IDS)('drops %s from the bar while it is off, and nothing else', (off) => {
    const enabled = OWNER_TOGGLEABLE_HARNESS_IDS.filter((id) => id !== off);
    applyHarnessAvailabilityResponse({ enabled, default: enabled[0], revision: 1 });
    expect(availableSettingsAgents()).toEqual(visibleSettingsAgents().filter((agent) => agent !== off));
    expect(visibleSettingsAgents()).toContain(off);
  });

  it.each(OWNER_TOGGLEABLE_HARNESS_IDS)('a link or stored default naming switched-off %s falls to the node default', (off) => {
    const enabled = OWNER_TOGGLEABLE_HARNESS_IDS.filter((id) => id !== off);
    const nodeDefault = enabled[enabled.length - 1];
    applyHarnessAvailabilityResponse({ enabled, default: nodeDefault, revision: 1 });
    expect(resolveInitialSettingsAgent(off, '')).toBe(nodeDefault);
    expect(resolveInitialSettingsAgent(undefined, off)).toBe(nodeDefault);
    expect(isUsableDefaultSettingsAgent(off)).toBe(false);
  });

  it('with no stored default the node default opens, not a fixed agent', () => {
    applyHarnessAvailabilityResponse({ enabled: ['opencode', 'dsh'], default: 'dsh', revision: 1 });
    expect(resolveInitialSettingsAgent(undefined, '')).toBe('dsh');
  });
});
