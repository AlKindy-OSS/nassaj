import { afterEach, describe, expect, it } from 'vitest';

import { OWNER_TOGGLEABLE_HARNESS_IDS } from '../../../shared/harness-availability.contract';
import {
  __resetHarnessAvailabilityStore,
  applyHarnessAvailabilityResponse,
} from '../../stores/harnessAvailabilityStore';

import {
  canOpenSettingsTab,
  clearSettingsDestination,
  readSettingsDestination,
  writeSettingsDestination,
} from './settingsUrl';

afterEach(() => {
  window.history.replaceState(null, '', '/');
  __resetHarnessAvailabilityStore();
});

/** ADR-258 A14 (T-2231): a link to a harness the owner turned off opens the agents list. */
describe('settings URL destination — owner harness switch', () => {
  it.each(OWNER_TOGGLEABLE_HARNESS_IDS)('drops switched-off %s and keeps the agents tab', (off) => {
    const enabled = OWNER_TOGGLEABLE_HARNESS_IDS.filter((id) => id !== off);
    applyHarnessAvailabilityResponse({ enabled, default: enabled[0], revision: 1 });
    expect(readSettingsDestination(`?settings=agents&settingsAgent=${off}&settingsCategory=account`)).toEqual({
      tab: 'agents',
      category: 'account',
    });
    expect(readSettingsDestination(`?settings=agents&settingsAgent=${enabled[0]}`)).toEqual({
      tab: 'agents',
      agent: enabled[0],
    });
  });
});

describe('settings URL destination', () => {
  it('reads a validated main tab and agent surface from a shared URL', () => {
    expect(readSettingsDestination('?settings=agents&settingsAgent=codex&settingsCategory=permissions')).toEqual({
      tab: 'agents',
      agent: 'codex',
      category: 'permissions',
    });
  });

  it('keeps malformed tab parameters from opening an arbitrary surface', () => {
    expect(readSettingsDestination('?settings=unknown&settingsAgent=codex')).toBeUndefined();
    expect(readSettingsDestination('?settings=agents&settingsAgent=unknown&settingsCategory=unknown')).toEqual({
      tab: 'agents',
    });
  });

  it('redirects the legacy ?settings=local-models deep link to agents + localModels', () => {
    expect(readSettingsDestination('?settings=local-models')).toEqual({
      tab: 'agents',
      localModels: true,
    });
  });

  it('reads ?settingsLocalModels=true on the agents tab', () => {
    expect(readSettingsDestination('?settings=agents&settingsLocalModels=true')).toEqual({
      tab: 'agents',
      localModels: true,
    });
  });

  it('writes and clears only settings parameters', () => {
    window.history.replaceState(null, '', '/session/one?projectId=p1');

    writeSettingsDestination({ tab: 'agents', agent: 'claude', category: 'account' });
    expect(window.location.search).toBe(
      '?projectId=p1&settings=agents&settingsAgent=claude&settingsCategory=account',
    );

    clearSettingsDestination();
    expect(window.location.search).toBe('?projectId=p1');
  });

  it('writes settingsLocalModels and omits agent/category for the local-models card', () => {
    window.history.replaceState(null, '', '/session/one?projectId=p1');

    writeSettingsDestination({ tab: 'agents', localModels: true });
    expect(window.location.search).toBe('?projectId=p1&settings=agents&settingsLocalModels=true');

    clearSettingsDestination();
    expect(window.location.search).toBe('?projectId=p1');
  });

  it('keeps role-restricted settings URLs out of unavailable tabs', () => {
    expect(canOpenSettingsTab('users', 'user')).toBe(false);
    expect(canOpenSettingsTab('users', 'admin')).toBe(true);
    expect(canOpenSettingsTab('command-board', 'admin')).toBe(false);
    expect(canOpenSettingsTab('command-board', 'owner')).toBe(true);
  });

  // T-1866: the old ?settings=command-board deep link must keep opening
  // Command Board itself (role access / raw-exec / safe & custom commands) —
  // moving storage/tmpfs/permissions out of it must not touch
  // this destination's own validity or role gate.
  it('T-1866: ?settings=command-board still opens Command Board unchanged', () => {
    expect(readSettingsDestination('?settings=command-board')).toEqual({ tab: 'command-board' });
    expect(canOpenSettingsTab('command-board', 'owner')).toBe(true);
    expect(canOpenSettingsTab('command-board', 'admin')).toBe(false);
  });

  it('T-1866: ?settings=system is a recognized deep link, accessible to maintenance administrators', () => {
    expect(readSettingsDestination('?settings=system')).toEqual({ tab: 'system' });
    expect(canOpenSettingsTab('system', 'owner')).toBe(true);
    expect(canOpenSettingsTab('system', 'admin')).toBe(true);
    expect(canOpenSettingsTab('system', 'user')).toBe(false);
  });

  describe('B-1076: fenceFilter deep link (permission-fence outbox card)', () => {
    it('reads a well-formed filter on the system tab', () => {
      expect(readSettingsDestination('?settings=system&settingsFenceFilter=sess-abc_123')).toEqual({
        tab: 'system',
        fenceFilter: 'sess-abc_123',
      });
    });

    it.each([
      '<script>alert(1)</script>',
      'javascript:alert(1)',
      'x'.repeat(65),
      'a b',
      '../etc/passwd',
    ])('drops a malicious or oversized filter: %j', (poison) => {
      expect(readSettingsDestination(`?settings=system&settingsFenceFilter=${encodeURIComponent(poison)}`))
        .toEqual({ tab: 'system' });
    });

    it('ignores the filter on any tab other than system', () => {
      expect(readSettingsDestination('?settings=agents&settingsFenceFilter=sess-abc')).toEqual({ tab: 'agents' });
    });

    it('writes and clears settingsFenceFilter without leaking it onto other tabs', () => {
      window.history.replaceState(null, '', '/session/one?projectId=p1');

      writeSettingsDestination({ tab: 'system', fenceFilter: 'sess-abc' });
      expect(window.location.search).toBe('?projectId=p1&settings=system&settingsFenceFilter=sess-abc');

      writeSettingsDestination({ tab: 'agents' });
      expect(window.location.search).not.toContain('settingsFenceFilter');

      clearSettingsDestination();
      expect(window.location.search).toBe('?projectId=p1');
    });

    it('never writes a malicious filter into the URL', () => {
      window.history.replaceState(null, '', '/');
      writeSettingsDestination({ tab: 'system', fenceFilter: '<script>alert(1)</script>' });
      expect(window.location.search).toBe('?settings=system');
    });
  });

  // T-1906: qwen and hermes are globally disabled (shared/disabledProviders.ts)
  // — a deep link naming either must fall back to the default agent, the same
  // treatment as an unknown agent id, rather than pin a hidden surface with no
  // category content to render.
  it('T-1906: a deep link to a globally disabled agent falls back to no agent pinned', () => {
    expect(readSettingsDestination('?settings=agents&settingsAgent=qwen&settingsCategory=account')).toEqual({
      tab: 'agents',
      category: 'account',
    });
    expect(readSettingsDestination('?settings=agents&settingsAgent=hermes&settingsCategory=account')).toEqual({
      tab: 'agents',
      category: 'account',
    });
  });
  // T-2107: DeepSeek Harness is a visible settings tile, so a shared link to its
  // account panel must pin it; the hidden legacy `deepseek` id must not.
  it('T-2107: a deep link to the DeepSeek Harness pins dsh; legacy deepseek falls back', () => {
    expect(readSettingsDestination('?settings=agents&settingsAgent=dsh&settingsCategory=account')).toEqual({
      tab: 'agents',
      agent: 'dsh',
      category: 'account',
    });
    expect(readSettingsDestination('?settings=agents&settingsAgent=deepseek&settingsCategory=account')).toEqual({
      tab: 'agents',
      category: 'account',
    });
  });
  it('T-2083: the credential-grants section round-trips on the agents tab only', () => {
    window.history.replaceState(null, '', '/?projectId=p1');
    writeSettingsDestination({
      tab: 'agents', agent: 'claude', category: 'account', section: 'credential-grants',
    });
    expect(readSettingsDestination()).toEqual({
      tab: 'agents', agent: 'claude', category: 'account', section: 'credential-grants',
    });
    expect(readSettingsDestination('?settings=vendors&settingsSection=credential-grants')).toEqual({
      tab: 'vendors',
    });
    expect(readSettingsDestination('?settings=agents&settingsSection=elsewhere')).toEqual({ tab: 'agents' });
    clearSettingsDestination();
    expect(window.location.search).toBe('?projectId=p1');
  });
});
