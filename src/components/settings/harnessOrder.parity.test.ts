/**
 * harnessOrder.parity.test.ts — every list of harnesses follows the one display
 * order in `shared/harnessOrder.ts` (owner 2026-12-19: one order everywhere).
 *
 * A list passes when its ids, in the order it holds them, already equal the
 * same ids sorted by the canonical order. A new list, or a hand edit that
 * reorders one, fails here instead of reaching the owner as two screens that
 * disagree. The two server-fed screens (availability, updates) are checked by
 * render in their own test files.
 */
import { describe, expect, it } from 'vitest';

import { BATCH_HARNESS_IDS } from '../../../shared/harness-update-batch';
import { HARNESS_DISPLAY_ORDER, sortByHarnessOrder } from '../../../shared/harnessOrder';
import { ALL_PROVIDER_META } from '../chat/view/subcomponents/ProviderSelectionEmptyState';
import { providerCards } from '../onboarding/view/subcomponents/AgentConnectionsStep';
import { CLI_PROVIDERS } from '../provider-auth/types';

import { SETTINGS_AGENT_ORDER } from './view/tabs/agents-settings/visibleAgents';
import { BACKUP_HARNESSES } from './view/tabs/vendors-settings/vendorFeeds';

const SURFACES: Record<string, readonly string[]> = {
  'settings agent strip': SETTINGS_AGENT_ORDER,
  'new conversation picker': ALL_PROVIDER_META.map((meta) => meta.id),
  'onboarding cards': providerCards.map((card) => card.provider),
  'auth status probes': CLI_PROVIDERS,
  'update-all batch': BATCH_HARNESS_IDS,
  'backup and restore': BACKUP_HARNESSES,
};

describe('harness display order parity', () => {
  it.each(Object.entries(SURFACES))('%s follows the canonical order', (_name, ids) => {
    expect([...ids]).toEqual(sortByHarnessOrder(ids));
  });

  it('the settings strip is the canonical order itself', () => {
    expect([...SETTINGS_AGENT_ORDER]).toEqual([...HARNESS_DISPLAY_ORDER]);
  });

  it('puts unknown ids last and keeps their relative order', () => {
    expect(sortByHarnessOrder(['kimi', 'claude', 'cursor', 'antigravity'])).toEqual([
      'antigravity', 'claude', 'kimi', 'cursor',
    ]);
  });

  it('sorts objects by a key without mutating the input', () => {
    const input = [{ provider: 'opencode' }, { provider: 'codex' }];
    expect(sortByHarnessOrder(input, (row) => row.provider).map((row) => row.provider)).toEqual(['codex', 'opencode']);
    expect(input[0].provider).toBe('opencode');
  });
});
