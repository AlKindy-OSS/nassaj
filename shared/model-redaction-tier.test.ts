/**
 * model-redaction-tier.test (T-2189 slice 1, ADR-236 U15): the four warning tiers and the session
 * assessment the header warning and the server share. Owner wording: a warning in warning colour
 * only when protection is really off on the server (fault); everything else is a quiet dot.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  assessSession, legacyWarnings, tierOf, type RedactionStatusInput,
} from './model-redaction-coverage.js';

const healthy: RedactionStatusInput = { enabled: true, provisioned: true, stale: false, macOk: true };
const spawnOk = { state: 'ok', source: 'spawn' as const };

describe('tierOf', () => {
  it('nothing is ok; unprovisioned, integrity and Claude hook drift are faults', () => {
    assert.equal(tierOf([]), 'ok');
    assert.equal(tierOf(['unprovisioned']), 'fault');
    assert.equal(tierOf(['integrity']), 'fault');
    assert.equal(tierOf(['claude_hook_drift'], 'precheck'), 'fault');
  });

  it('claude_hook_inactive: spawn-measured is a fault, precheck-only is unknown, no provenance is the worst case', () => {
    assert.equal(tierOf(['claude_hook_inactive'], 'spawn'), 'fault');
    assert.equal(tierOf(['claude_hook_inactive'], 'precheck'), 'unknown');
    assert.equal(tierOf(['claude_hook_inactive']), 'fault', 'an old server sends no provenance');
  });

  it('stale, missing native hook, core lag and unreadable events are degraded', () => {
    for (const code of ['stale', 'native_hook_missing', 'codex_core_guards_incomplete', 'events_unreadable']) {
      assert.equal(tierOf([code]), 'degraded', code);
    }
  });

  it('harness limits and static guard gaps are limits, never more', () => {
    for (const code of ['harness_best_effort', 'harness_unenforced', 'agy_unjudged_tools', 'codex_write_stdin']) {
      assert.equal(tierOf([code]), 'limit', code);
    }
  });

  it('a failed read or an unrecognised value is unknown, never fine', () => {
    assert.equal(tierOf(['status_unreadable']), 'unknown');
    assert.equal(tierOf(['something_new']), 'unknown');
    assert.equal(tierOf([42]), 'unknown');
    assert.equal(tierOf(['harness_best_effort', 'something_new']), 'unknown');
  });

  it('the worst code wins', () => {
    assert.equal(tierOf(['stale', 'unprovisioned']), 'fault');
    assert.equal(tierOf(['harness_best_effort', 'stale']), 'degraded');
    assert.equal(tierOf(['stale', 'claude_hook_inactive'], 'precheck'), 'unknown');
  });
});

describe('assessSession', () => {
  it('Codex / agy with their hook shipped: node ok, the best-effort limit, no legacy warning', () => {
    for (const provider of ['codex', 'antigravity']) {
      const result = assessSession(healthy, provider, { nativeHookShipped: true });
      assert.equal(result.node, 'ok', provider);
      assert.ok(result.limits.includes('harness_best_effort'), provider);
      assert.deepEqual(legacyWarnings(result), [], provider);
    }
  });

  it('Codex without its hook shipped: degraded, and the limit says it hides nothing', () => {
    const result = assessSession(healthy, 'codex', { nativeHookShipped: false });
    assert.equal(result.node, 'degraded');
    assert.deepEqual(result.nodeReasons, ['native_hook_missing']);
    assert.deepEqual(result.limits, ['harness_unenforced', 'codex_write_stdin']);
    assert.deepEqual(legacyWarnings(result), ['harness_unenforced'], 'qa C1: an old client keeps its pill');
  });

  it('Claude: spawn-measured not_installed is a fault; precheck-only is unknown; drift is a fault either way', () => {
    const spawn = assessSession(healthy, 'claude', { claudeHook: { state: 'not_installed', source: 'spawn' } });
    assert.equal(spawn.node, 'fault');
    assert.deepEqual(legacyWarnings(spawn), ['claude_hook_inactive']);
    const pre = assessSession(healthy, 'claude', { claudeHook: { state: 'not_installed', source: 'precheck' } });
    assert.equal(pre.node, 'unknown');
    assert.deepEqual(legacyWarnings(pre), [], 'an old client loses the pill for a precheck guess');
    const drift = assessSession(healthy, 'claude', { claudeHook: { state: 'drift', source: 'precheck' } });
    assert.equal(drift.node, 'fault');
    assert.deepEqual(legacyWarnings(drift), ['claude_hook_inactive'], 'old clients know only the legacy code');
    assert.equal(assessSession(healthy, 'claude', { claudeHook: spawnOk }).node, 'ok');
  });

  it('a missing hook reading on a Claude run is the worst case', () => {
    assert.equal(assessSession(healthy, 'claude', {}).node, 'fault');
  });

  it('stale is degraded; unprovisioned is a fault and the only redaction reason', () => {
    assert.equal(assessSession({ ...healthy, stale: true }, 'dsh').node, 'degraded');
    const bare = assessSession({ ...healthy, provisioned: false }, 'claude', { claudeHook: spawnOk });
    assert.deepEqual(bare.nodeReasons, ['unprovisioned']);
    assert.deepEqual(legacyWarnings(bare), ['unprovisioned']);
  });

  it('unreadable events and core lag are degraded', () => {
    assert.deepEqual(assessSession(healthy, 'dsh', { eventsReadable: false }).nodeReasons, ['events_unreadable']);
    const lag = assessSession(healthy, 'codex', { nativeHookShipped: true, coreGuardsMissing: true });
    assert.deepEqual(lag.nodeReasons, ['codex_core_guards_incomplete']);
    assert.equal(lag.node, 'degraded');
  });

  it('switch OFF: an owner decision, no redaction reason; static guard gaps still listed', () => {
    const off = assessSession({ ...healthy, enabled: false, provisioned: false }, 'antigravity');
    assert.equal(off.node, 'ok');
    assert.deepEqual(off.limits, ['agy_unjudged_tools']);
  });

  it('an unlisted harness is a limit, not a fault', () => {
    const result = assessSession(healthy, 'some-new-body');
    assert.equal(result.node, 'ok');
    assert.deepEqual(result.limits, ['harness_unenforced']);
  });
});
