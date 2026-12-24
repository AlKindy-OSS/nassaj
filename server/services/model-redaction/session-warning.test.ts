/**
 * session-warning.test (T-1801 M5 qa round 1, ADR-236): the warnings of one run,
 * with the Claude hook state (C1), and the audit at run start (I2): once per
 * session and warning set, every run without a session id, nothing without a
 * warning, never a throw.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { guardGapsFor, knownGuardGapCodes } from '../../../shared/model-redaction-coverage.js';

import { recordClaudeHookDrift, resetClaudeHookDriftForTests } from './claude-hook-drift.js';
import {
  createSessionWarningAudit, defaultRunWarningDeps, runAssessment, runGuardGaps, runWarnings, type RunWarningDeps,
} from './session-warning.js';

const healthy = { enabled: true, provisioned: true, stale: false, macOk: true };

function deps(overrides: Partial<RunWarningDeps> = {}): RunWarningDeps {
  return {
    status: () => healthy,
    claudeHookState: () => 'ok',
    ...overrides,
  };
}

test('T-1801 M7: a Codex or agy run is best-effort when the core ships the hook; unenforced when not or unreadable', () => {
  for (const provider of ['codex', 'antigravity']) {
    assert.deepEqual(runWarnings({ provider, sessionId: 's' }, deps({ nativeHookShipped: () => true })), ['harness_best_effort']);
    assert.deepEqual(runWarnings({ provider, sessionId: 's' }, deps({ nativeHookShipped: () => false })), ['harness_unenforced']);
    const boom = deps({ nativeHookShipped: () => { throw new Error('boom'); } });
    assert.deepEqual(runWarnings({ provider, sessionId: 's' }, boom), ['harness_unenforced']);
  }
});

test('qa round 1 M1, B-2130: the run\'s member and session are passed to the shipped check', () => {
  const seen: unknown[] = [];
  const result = runWarnings({ provider: 'antigravity', sessionId: 's', userId: 7 }, deps({
    nativeHookShipped: (_provider, userId, sessionId) => { seen.push(userId, sessionId); return true; },
  }));
  assert.deepEqual(result, ['harness_best_effort']);
  assert.deepEqual(seen, [7, 's']);
});

test('owner 2026-12-12: no harness version adds a warning (the run deps carry no version check)', () => {
  const legacy = { nativeUnverified: () => true, claudeUnverified: () => true } as Partial<RunWarningDeps>;
  assert.deepEqual(runWarnings({ provider: 'codex', sessionId: 's' }, deps({ nativeHookShipped: () => true, ...legacy })),
    ['harness_best_effort']);
  assert.deepEqual(runWarnings({ provider: 'claude', sessionId: 's-1' }, deps(legacy)), []);
  assert.equal('claudeUnverified' in defaultRunWarningDeps, false);
  assert.equal('nativeUnverified' in defaultRunWarningDeps, false);
});

test('Claude with the hook ok and a healthy node: no warning', () => {
  assert.deepEqual(runWarnings({ provider: 'claude', sessionId: 's' }, deps()), []);
});

for (const state of ['not_installed', 'drift', 'unknown']) {
  test(`Claude with hook ${state}: claude_hook_inactive`, () => {
    const result = runWarnings({ provider: 'claude', sessionId: 's' }, deps({ claudeHookState: () => state }));
    assert.deepEqual(result, ['claude_hook_inactive']);
  });
}

test('R2-1: two members in different hook states each get their own warning', () => {
  resetClaudeHookDriftForTests();
  const at = new Date().toISOString();
  recordClaudeHookDrift(1, { state: 'drift', problems: ['bundle_missing'], checkedAt: at });
  recordClaudeHookDrift(2, { state: 'ok', problems: [], checkedAt: at });
  const real = deps({ claudeHookState: defaultRunWarningDeps.claudeHookState });
  try {
    assert.deepEqual(runWarnings({ provider: 'claude', sessionId: null, userId: 2 }, real), []);
    assert.deepEqual(runWarnings({ provider: 'claude', sessionId: null, userId: 1 }, real), ['claude_hook_inactive']);
    const rows: Array<{ userId: number | null }> = [];
    const audit = createSessionWarningAudit({ ...real, record: (row) => rows.push(row) });
    audit({ userId: 2, provider: 'claude', sessionId: 's-a' });
    audit({ userId: 1, provider: 'claude', sessionId: 's-b' });
    assert.deepEqual(rows.map((row) => row.userId), [1]);
  } finally {
    resetClaudeHookDriftForTests();
  }
});

test('a failing hook check reads as unknown, not ok', () => {
  const result = runWarnings({ provider: 'claude', sessionId: null }, deps({
    claudeHookState: () => { throw new Error('boom'); },
  }));
  assert.deepEqual(result, ['claude_hook_inactive']);
});

test('audit: once per session and warning set; every run without a session id', () => {
  const rows: Array<Record<string, unknown>> = [];
  const audit = createSessionWarningAudit({
    ...deps(), record: (row) => rows.push(row), maxRemembered: 2,
  });
  audit({ userId: 3, provider: 'codex', sessionId: 's-1' });
  audit({ userId: 3, provider: 'codex', sessionId: 's-1' });
  audit({ userId: 3, provider: 'codex', sessionId: null });
  audit({ userId: 3, provider: 'codex', sessionId: null });
  audit({ userId: 3, provider: 'dsh', sessionId: 's-2' });
  assert.equal(rows.length, 3);
  assert.deepEqual(rows[0], { userId: 3, metadata: { provider: 'codex', sessionId: 's-1', warnings: ['harness_unenforced'] } });
});

test('audit: a new warning set for the same session is audited again', () => {
  const rows: unknown[] = [];
  let state = 'ok';
  const audit = createSessionWarningAudit({ ...deps({ claudeHookState: () => state }), record: (row) => rows.push(row) });
  audit({ userId: 1, provider: 'claude', sessionId: 's' });
  state = 'drift';
  audit({ userId: 1, provider: 'claude', sessionId: 's' });
  audit({ userId: 1, provider: 'claude', sessionId: 's' });
  assert.equal(rows.length, 1);
});

test('audit never throws', () => {
  const audit = createSessionWarningAudit({
    ...deps({ status: () => { throw new Error('db down'); } }), record: () => { throw new Error('no'); },
  });
  assert.doesNotThrow(() => audit({ userId: 1, provider: 'codex', sessionId: 's' }));
});

test('the chat, REST and background turn entry points audit at run start (I2)', async () => {
  const { readFileSync } = await import('node:fs');
  const read = (file: string) => readFileSync(new URL(`../../../${file}`, import.meta.url), 'utf8');
  assert.match(read('server/index.js'), /\n\s+auditRunRedactionWarning,\n/);
  assert.match(read('server/modules/websocket/services/chat-websocket.service.ts'),
    /admitCredentialTurn\(\{[\s\S]{0,200}\}\);\n\s+dependencies\.auditRunRedactionWarning\?\.\(/);
  assert.match(read('server/routes/agent.js'), /auditRunRedactionWarning\(\{ userId: actor, provider,/);
  assert.match(read('server/index.js'), /configureLaunchRunAudit\(auditRunRedactionWarning\);/);
});

test('T-2128 item 3: the guard gaps of each harness (ADR-236 decision 3)', () => {
  assert.deepEqual(guardGapsFor('antigravity'), ['agy_unjudged_tools']);
  assert.deepEqual(guardGapsFor('codex'), ['codex_write_stdin']);
  for (const provider of ['claude', 'opencode', 'kimi', 'unknown', null, undefined, '__proto__', 'constructor']) {
    assert.deepEqual(guardGapsFor(provider), [], String(provider));
  }
  assert.deepEqual(knownGuardGapCodes(['codex_write_stdin', 'x', 3, 'agy_unjudged_tools']), ['codex_write_stdin', 'agy_unjudged_tools']);
  assert.deepEqual(knownGuardGapCodes('codex_write_stdin'), []);
});

test('T-2128 item 3: a Codex/agy run start leaves one durable guard-gap audit row per session, switch on or off', () => {
  const gaps: Array<Record<string, unknown>> = [];
  const audit = createSessionWarningAudit({
    ...deps({ status: () => ({ ...healthy, enabled: false }) }),
    record: () => { throw new Error('redaction is off: no redaction row'); },
    recordGuardGap: (row) => gaps.push(row),
  });
  audit({ userId: 4, provider: 'antigravity', sessionId: 's-a' });
  audit({ userId: 4, provider: 'antigravity', sessionId: 's-a' });
  audit({ userId: 4, provider: 'codex', sessionId: null });
  audit({ userId: 4, provider: 'claude', sessionId: 's-c' });
  assert.deepEqual(gaps, [
    { userId: 4, metadata: { provider: 'antigravity', sessionId: 's-a', gaps: ['agy_unjudged_tools'] } },
    { userId: 4, metadata: { provider: 'codex', sessionId: null, gaps: ['codex_write_stdin'] } },
  ]);
});

test('T-2128 item 3: a failing status read does not stop the guard-gap row, and nothing throws', () => {
  const gaps: unknown[] = [];
  const audit = createSessionWarningAudit({
    ...deps({ status: () => { throw new Error('db down'); } }), record: () => undefined, recordGuardGap: (row) => gaps.push(row),
  });
  assert.doesNotThrow(() => audit({ userId: 1, provider: 'codex', sessionId: 's' }));
  assert.equal(gaps.length, 1);
  const broken = createSessionWarningAudit({ ...deps(), record: () => undefined, recordGuardGap: () => { throw new Error('no'); } });
  assert.doesNotThrow(() => broken({ userId: 1, provider: 'codex', sessionId: 's' }));
});

test('fleet lag: a Codex run on a server whose nassaj-core lags names the missing guards; a full core adds nothing', () => {
  const lag = { coreGuardsMissing: () => ['key-path-guard', 'harness-catalog-guard'] };
  assert.deepEqual(runGuardGaps('codex', lag), {
    gaps: ['codex_write_stdin', 'codex_core_guards_incomplete'], missingGuards: ['key-path-guard', 'harness-catalog-guard'],
  });
  assert.deepEqual(runGuardGaps('codex', { coreGuardsMissing: () => [] }), { gaps: ['codex_write_stdin'], missingGuards: [] });
  assert.deepEqual(runGuardGaps('antigravity', lag), { gaps: ['agy_unjudged_tools'], missingGuards: [] }, 'the Codex dist only');
  assert.deepEqual(runGuardGaps('codex', { coreGuardsMissing: () => { throw new Error('io'); } }).gaps, ['codex_write_stdin']);
});

test('fleet lag: the run-start audit row carries the missing guards', () => {
  const gaps: Array<Record<string, unknown>> = [];
  const audit = createSessionWarningAudit({
    ...deps(), coreGuardsMissing: () => ['key-path-guard'], record: () => undefined, recordGuardGap: (row) => gaps.push(row),
  });
  audit({ userId: 2, provider: 'codex', sessionId: 's-lag' });
  assert.deepEqual(gaps, [{ userId: 2, metadata: {
    provider: 'codex', sessionId: 's-lag', gaps: ['codex_write_stdin', 'codex_core_guards_incomplete'], missingGuards: ['key-path-guard'],
  } }]);
});

test('T-2189: the assessment reads hook provenance, unreadable events and a failing hook check', () => {
  const claude = { provider: 'claude', sessionId: 's' };
  assert.equal(runAssessment(claude, deps({ claudeHookState: () => ({ state: 'unknown', source: 'precheck' }) })).node, 'unknown');
  assert.equal(runAssessment(claude, deps({ claudeHookState: () => ({ state: 'unknown', source: 'spawn' }) })).node, 'fault');
  assert.equal(runAssessment(claude, deps({ claudeHookState: () => 'not_installed' })).node, 'fault',
    'a bare state has no provenance: the worst case');
  assert.equal(runAssessment(claude, deps({ claudeHookState: () => { throw new Error('boom'); } })).node, 'fault');
  assert.deepEqual(runAssessment({ provider: 'dsh', sessionId: 's' }, deps({ eventsReadable: () => false })).nodeReasons,
    ['events_unreadable']);
  assert.deepEqual(runWarnings(claude, deps({ claudeHookState: () => ({ state: 'ok', source: 'spawn' }) })), [],
    'the audit rule reads the state of a reading');
});
