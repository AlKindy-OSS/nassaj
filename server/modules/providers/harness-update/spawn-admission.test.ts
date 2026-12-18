// B-1349: FIRST import — HOME becomes a /var/tmp sandbox before anything reads it.
import '@/shared/__tests__/sandbox-home.js';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { getConnection } from '@/modules/database/index.js';

import {
  HARNESS_AVAILABILITY_KEY,
  OWNER_TOGGLEABLE_HARNESS_IDS,
  RUN_PROVIDER_TO_HARNESS as CONTRACT_RUN_PROVIDER_TO_HARNESS,
} from '../../../../shared/harness-availability.contract.js';

import { HARNESS_UPDATE_DESCRIPTORS } from './descriptors.js';
import {
  _resetHarnessLeases,
  acquireHarnessLease,
  releaseHarnessLease,
} from './lease.js';
import {
  RUN_PROVIDER_TO_HARNESS,
  _resetHarnessLaunches,
  admissionRefusal,
  assertHarnessNotUpdating,
  beginHarnessLaunch,
  hasLiveHarnessLaunch,
  isHarnessRecoveryBlocked,
  isSpawnBlockedForRunProvider,
  refuseSpawnIfHarnessUpdating,
} from './spawn-admission.js';

const SERVER_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../');

/** Every provider spawn ENTRY POINT and the run id it must guard with. */
const SPAWN_ENTRY_POINTS: ReadonlyArray<{ file: string; runProvider: string }> = [
  { file: 'claude-sdk.js', runProvider: 'claude' },
  { file: 'openai-codex.js', runProvider: 'codex' },
  { file: 'agy-cli.js', runProvider: 'antigravity' },
  { file: 'cursor-cli.js', runProvider: 'cursor' },
  { file: 'opencode-cli.js', runProvider: 'opencode' },
];

test('every provider spawn entry file consults the harness-update guard', () => {
  for (const { file, runProvider } of SPAWN_ENTRY_POINTS) {
    const source = readFileSync(path.join(SERVER_ROOT, file), 'utf8');
    assert.ok(
      source.includes('refuseSpawnIfHarnessUpdating'),
      `${file} must import/call refuseSpawnIfHarnessUpdating`,
    );
    assert.ok(
      source.includes(`refuseSpawnIfHarnessUpdating('${runProvider}'`),
      `${file} must guard with run id '${runProvider}'`,
    );
  }
});

test('a held lease blocks a spawn of that harness and sends a retryable frame', () => {
  _resetHarnessLeases();
  for (const { runProvider } of SPAWN_ENTRY_POINTS) {
    const harnessId = RUN_PROVIDER_TO_HARNESS[runProvider];
    const sent: Array<Record<string, unknown>> = [];
    const writer = { send: (m: Record<string, unknown>) => sent.push(m) };

    // Allowed when no lease is held.
    assert.equal(refuseSpawnIfHarnessUpdating(runProvider, writer, { sessionId: 's1' }), false);
    assert.equal(sent.length, 0);

    // Blocked while the harness lease is held.
    acquireHarnessLease(harnessId, 'job-1');
    assert.equal(isSpawnBlockedForRunProvider(runProvider), true, runProvider);
    assert.equal(refuseSpawnIfHarnessUpdating(runProvider, writer, { sessionId: 's1' }), true);
    assert.equal(sent.length, 1, runProvider);
    assert.equal(sent[0].code, 'harness_updating');
    assert.equal(sent[0].success, false);
    assert.equal(sent[0].retryable, true);
    assert.equal(sent[0].sessionId, 's1');

    // Allowed again after release.
    releaseHarnessLease(harnessId, 'job-1');
    assert.equal(refuseSpawnIfHarnessUpdating(runProvider, writer, {}), false);
  }
});

test('glm rides the opencode lease; pure-HTTP vendors are never blocked', () => {
  _resetHarnessLeases();
  acquireHarnessLease('opencode', 'job-oc');
  assert.equal(isSpawnBlockedForRunProvider('glm'), true, 'glm via opencode carrier is blocked');
  assert.equal(isSpawnBlockedForRunProvider('opencode'), true);
  releaseHarnessLease('opencode', 'job-oc');
  // deepseek maps to a no-cli harness that is never leased.
  assert.equal(isSpawnBlockedForRunProvider('deepseek'), false);
  assert.equal(isSpawnBlockedForRunProvider('unknown-runtime'), false);
});

test('T-2086 S4: an in-progress dsh update refuses dsh launches (both admission seams)', () => {
  _resetHarnessLeases();
  _resetHarnessLaunches();
  assert.equal(RUN_PROVIDER_TO_HARNESS.dsh, 'dsh');
  acquireHarnessLease('dsh', 'job-dsh');
  const sent: Array<Record<string, unknown>> = [];
  assert.equal(refuseSpawnIfHarnessUpdating('dsh', { send: (m: Record<string, unknown>) => sent.push(m) }, { sessionId: 'd1' }), true);
  assert.equal(sent[0]?.code, 'harness_updating');
  assert.equal(sent[0]?.retryable, true);
  assert.throws(() => beginHarnessLaunch('dsh'));
  releaseHarnessLease('dsh', 'job-dsh');
  const release = beginHarnessLaunch('dsh');
  assert.equal(typeof release, 'function');
  release();
});

test('RUN_PROVIDER_TO_HARNESS is in parity with the descriptor runProviders', () => {
  // Every mapping points at a real harness id…
  for (const [runId, harnessId] of Object.entries(RUN_PROVIDER_TO_HARNESS)) {
    assert.ok(HARNESS_UPDATE_DESCRIPTORS[harnessId], `${runId} → unknown harness ${harnessId}`);
    assert.ok(
      HARNESS_UPDATE_DESCRIPTORS[harnessId].runProviders.includes(runId),
      `${runId} not listed in ${harnessId}.runProviders`,
    );
  }
  // …and every descriptor runProviders entry is COVERED by the map (present as a
  // key), so no spawn site can lack a guard mapping. The mapped harness need not
  // share the run id's name: `glm` self-lists on the no-cli glm descriptor but is
  // deliberately mapped to `opencode` (its carrier binary) for spawn-blocking.
  for (const descriptor of Object.values(HARNESS_UPDATE_DESCRIPTORS)) {
    for (const runId of descriptor.runProviders) {
      assert.ok(
        runId in RUN_PROVIDER_TO_HARNESS,
        `descriptor ${descriptor.id} runProvider ${runId} missing from the spawn-block map`,
      );
    }
  }
});

/**
 * Writer-less spawn sites (T-1749 item 1 audit, section B of the module header).
 * Each must consult the throwing/boolean form of the guard for the harness whose
 * binary it launches, so a secondary path cannot bypass the update admission.
 */
const WRITERLESS_SPAWN_SITES: ReadonlyArray<{ file: string; needle: string }> = [
  { file: 'claude-sdk.js', needle: "assertHarnessNotUpdating('claude')" },
  { file: 'claude-sdk.js', needle: "admissionRefusal('claude')" },
  { file: 'modules/providers/list/claude/claude-catalog.client.ts', needle: "beginHarnessLaunch('claude')" },
  { file: 'services/isolation/managed-claude-launcher.ts', needle: "assertHarnessNotUpdating('claude')" },
  { file: 'modules/workflow-supervisor/systemd.ts', needle: "beginHarnessLaunch('claude')" },
  { file: 'modules/workflow-supervisor/resume-turn-runner.ts', needle: "isSpawnBlockedForRunProvider('claude')" },
  { file: 'modules/providers/list/codex/codex-reserved-spawn.js', needle: "beginHarnessLaunch('codex')" },
  { file: 'services/codex-app-server.js', needle: 'spawnReservedCodex(' },
  { file: 'modules/providers/list/codex/codex-models-refresh.ts', needle: 'spawnReservedCodex(' },
  { file: 'modules/providers/list/codex/codex-credentials.writer.ts', needle: "assertHarnessNotUpdating('codex')" },
  { file: 'modules/turn-supervisor/adapters/claude-sdk-adapter.ts', needle: "isSpawnBlockedForRunProvider('claude')" },
  { file: 'modules/turn-supervisor/adapters/codex-cli-adapter.ts', needle: "isSpawnBlockedForRunProvider('codex')" },
  { file: 'modules/turn-supervisor/adapters/extended-cli-adapter.ts', needle: 'isSpawnBlockedForRunProvider(provider)' },
  { file: 'modules/providers/list/cursor/cursor-models.provider.ts', needle: "beginHarnessLaunch('cursor')" },
  { file: 'modules/providers/list/opencode/opencode-models.provider.ts', needle: "beginHarnessLaunch('opencode')" },
  { file: 'modules/providers/list/antigravity/antigravity-models-cli.client.ts', needle: "beginHarnessLaunch('antigravity')" },
];

test('every writer-less provider spawn site consults the harness-update guard', () => {
  for (const { file, needle } of WRITERLESS_SPAWN_SITES) {
    const source = readFileSync(path.join(SERVER_ROOT, file), 'utf8');
    assert.ok(source.includes(needle), `${file} must call ${needle}`);
  }
});

test('assertHarnessNotUpdating throws a retryable harness_updating error while leased', () => {
  _resetHarnessLeases();
  assert.doesNotThrow(() => assertHarnessNotUpdating('claude'));
  acquireHarnessLease('claude', 'job-assert');
  assert.throws(
    () => assertHarnessNotUpdating('claude'),
    (error: Error & { code?: string; retryable?: boolean }) =>
      error.code === 'harness_updating' && error.retryable === true,
  );
  // An unknown/hosted run id has no updatable binary and never throws.
  assert.doesNotThrow(() => assertHarnessNotUpdating('deepseek'));
  releaseHarnessLease('claude', 'job-assert');
  assert.doesNotThrow(() => assertHarnessNotUpdating('claude'));
});

test('beginHarnessLaunch atomically refuses a child after an update lease wins', () => {
  _resetHarnessLeases();
  _resetHarnessLaunches();
  acquireHarnessLease('opencode', 'job-before-child');
  assert.throws(() => beginHarnessLaunch('opencode'), (error: Error & { code?: string }) =>
    error.code === 'harness_updating');
  releaseHarnessLease('opencode', 'job-before-child');
  const release = beginHarnessLaunch('opencode');
  release();
});

test('an unreadable durable recovery fence blocks admission', () => {
  assert.equal(isHarnessRecoveryBlocked('opencode', () => {
    throw new Error('database unavailable');
  }), true);
});

// ── ADR-258 C2 (T-2231): availability is checked first, before the lease and the ledger ──

const storeAvailability = (value: string | null) => {
  const db = getConnection();
  if (value === null) db.prepare('DELETE FROM app_config WHERE key = ?').run(HARNESS_AVAILABILITY_KEY);
  else db.prepare('INSERT INTO app_config (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(HARNESS_AVAILABILITY_KEY, value);
};

/** A stored row with `harnessId` turned off and a valid default. */
const disabling = (harnessId: string) => JSON.stringify({
  disabled: [harnessId],
  defaultHarness: OWNER_TOGGLEABLE_HARNESS_IDS.find(id => id !== harnessId) ?? null,
  revision: 1,
});

const runProvidersOf = (harnessId: string) => Object.entries(RUN_PROVIDER_TO_HARNESS)
  .filter(([, harness]) => harness === harnessId).map(([runProvider]) => runProvider);

test('the spawn map is the shared contract map (one mapping for both gates)', () => {
  assert.equal(RUN_PROVIDER_TO_HARNESS, CONTRACT_RUN_PROVIDER_TO_HARNESS);
});

for (const harnessId of OWNER_TOGGLEABLE_HARNESS_IDS) {
  test(`${harnessId} turned off: every admission form refuses harness_disabled, not retryable`, () => {
    _resetHarnessLeases();
    _resetHarnessLaunches();
    storeAvailability(disabling(harnessId));
    try {
      for (const runProvider of runProvidersOf(harnessId)) {
        assert.deepEqual(admissionRefusal(runProvider), { code: 'harness_disabled', retryable: false }, runProvider);
        assert.equal(isSpawnBlockedForRunProvider(runProvider), true);
        const sent: Array<Record<string, unknown>> = [];
        assert.equal(refuseSpawnIfHarnessUpdating(runProvider, { send: (m: Record<string, unknown>) => sent.push(m) }, { sessionId: 's' }), true);
        assert.deepEqual([sent[0]?.code, sent[0]?.retryable, sent[0]?.notStarted], ['harness_disabled', false, true]);
        assert.throws(() => assertHarnessNotUpdating(runProvider),
          (error: Error & { code?: string; retryable?: boolean }) => error.code === 'harness_disabled' && error.retryable === false);
        assert.throws(() => beginHarnessLaunch(runProvider), { code: 'harness_disabled' });
        assert.equal(hasLiveHarnessLaunch([runProvider]), false, 'a refused launch is never counted');
      }
      for (const other of OWNER_TOGGLEABLE_HARNESS_IDS.filter(id => id !== harnessId)) {
        assert.equal(admissionRefusal(other), null, `${other} stays admitted`);
      }
    } finally {
      storeAvailability(null);
    }
  });

  test(`${harnessId} turned off and mid-update: the availability refusal wins over the lease`, () => {
    _resetHarnessLeases();
    storeAvailability(disabling(harnessId));
    acquireHarnessLease(harnessId, 'job-disabled');
    try {
      assert.equal(admissionRefusal(harnessId)?.code, 'harness_disabled');
    } finally {
      releaseHarnessLease(harnessId, 'job-disabled');
      storeAvailability(null);
    }
  });
}

test('B1: a GLM spawn rides opencode; turning opencode off refuses it', () => {
  storeAvailability(disabling('opencode'));
  try {
    assert.equal(admissionRefusal('glm')?.code, 'harness_disabled');
    assert.equal(admissionRefusal('deepseek'), null, 'no body, outside the axis');
  } finally {
    storeAvailability(null);
  }
});

test('B2: an unreadable setting refuses every harness launch retryably', () => {
  storeAvailability('{corrupt');
  try {
    for (const harnessId of OWNER_TOGGLEABLE_HARNESS_IDS) {
      assert.deepEqual(admissionRefusal(harnessId), { code: 'harness_availability_unavailable', retryable: true }, harnessId);
      assert.throws(() => assertHarnessNotUpdating(harnessId),
        (error: Error & { code?: string; retryable?: boolean }) =>
          error.code === 'harness_availability_unavailable' && error.retryable === true);
    }
  } finally {
    storeAvailability(null);
  }
});

test('no stored row: admission is unchanged, including a retired body (Joining)', () => {
  storeAvailability(null);
  for (const runProvider of Object.keys(RUN_PROVIDER_TO_HARNESS)) assert.equal(admissionRefusal(runProvider), null, runProvider);
  storeAvailability('{corrupt');
  try {
    assert.equal(admissionRefusal('cursor'), null, 'outside the owner list: never refused on availability');
  } finally {
    storeAvailability(null);
  }
});
