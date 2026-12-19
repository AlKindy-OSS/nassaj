import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';

import {
  claudeCompactBoundarySnapshot,
  claudeContextSnapshot,
  claudeLiveContextSnapshot,
  claudeTranscriptContextSnapshot,
  claudeTranscriptWindowTokens,
  readClaudeContextSnapshot,
} from './claude-token-usage.js';
const identity = { sessionId: 'session-a', modelId: 'claude-model-a' };

test('native control response preserves zero, actual window, native baseline and owner thresholds', () => {
  const snapshot = claudeContextSnapshot({ model: 'claude-model-a', totalTokens: 0, maxTokens: 1000000, autoCompactThreshold: 900000 }, identity);
  assert.equal(snapshot.usedTokens, 0);
  assert.equal(snapshot.usageKind, 'native_reported_context');
  assert.equal(snapshot.nativeCompactTokens, 900000);
  assert.equal(snapshot.proposedCompactTokens, 150000);
  assert.equal(snapshot.newSessionTokens, 200000);
});

test('invalid or missing measurements cannot become an occupancy or pressure trigger', () => {
  for (const response of [null, {}, { model: 'claude-model-a', totalTokens: -1, maxTokens: 200000 }, { model: 'claude-model-a', totalTokens: 10, maxTokens: NaN }]) {
    const snapshot = claudeContextSnapshot(response, identity, 1200);
    assert.equal(snapshot.usageKind, 'last_request_input');
    assert.equal(snapshot.windowTokens, null);
    assert.equal(snapshot.proposedCompactTokens, null);
  }
  const unknownModel = claudeContextSnapshot({ model: 'claude-model-a', totalTokens: 50, maxTokens: 200000 }, { ...identity, modelId: null });
  assert.equal(unknownModel.modelId, 'claude-model-a');
  assert.equal(unknownModel.proposedCompactTokens, 150000);
});

test('control request failure and missing SDK support are nonfatal and never fabricate context', async () => {
  for (const query of [null, {}, { getContextUsage: async () => { throw new Error('failure'); } }]) {
    assert.equal((await readClaudeContextSnapshot(query, identity)).usageKind, 'unknown');
  }
});

test('postcompact native response replaces the prior value without inheritance', async () => {
  const snapshot = await readClaudeContextSnapshot({ getContextUsage: async () => ({ model: 'claude-model-a', totalTokens: 200, maxTokens: 200000 }) }, identity);
  assert.equal(snapshot.usedTokens, 200);
});

test('hung native control request is bounded and leaves unavailable telemetry', async () => {
  const started = Date.now();
  const snapshot = await readClaudeContextSnapshot(
    { getContextUsage: () => new Promise(() => {}) }, identity, { timeoutMs: 50, log: () => {} },
  );
  assert.ok(Date.now() - started < 900, 'the injected timeout, not the 3000 ms default, bounds the read');
  assert.equal(snapshot.usageKind, 'unknown');
  assert.equal(snapshot.usedTokens, null);
});

test('B-1803: every read emits exactly one outcome line with the session id and elapsed ms', async () => {
  const cases: Array<[string, { getContextUsage?: () => Promise<unknown> } | null]> = [
    ['ok', { getContextUsage: async () => ({ model: 'claude-model-a', totalTokens: 5, maxTokens: 200000 }) }],
    ['timeout', { getContextUsage: () => new Promise(() => {}) }],
    ['unsupported', {}],
    ['unsupported', null],
    ['error', { getContextUsage: async () => { throw new Error('secret-ish detail'); } }],
  ];
  for (const [outcome, query] of cases) {
    const lines: string[] = [];
    await readClaudeContextSnapshot(query, identity, { timeoutMs: 20, log: (line) => lines.push(line) });
    assert.equal(lines.length, 1, outcome);
    assert.match(lines[0], new RegExp(`^\\[CONTEXT-USAGE-READ\\] session=session-a outcome=${outcome} ms=\\d+$`));
  }
});

test('B-1803: the compaction reset carries an explicit invalidation the client must clear on', () => {
  const snapshot = claudeCompactBoundarySnapshot('session-a');
  assert.equal(snapshot.invalidatedBy, 'compact_boundary');
  assert.equal(snapshot.sessionId, 'session-a');
  assert.equal(snapshot.modelId, null);
  assert.equal(snapshot.usedTokens, null);
  assert.equal(snapshot.usageKind, 'unknown');
  // An ordinary reading never claims an invalidation.
  assert.equal(claudeContextSnapshot(null, identity).invalidatedBy, undefined);
});

test('B-1803: the live compact_boundary branch emits the explicit invalidation snapshot', () => {
  const source = readFileSync(new URL('../../../../claude-sdk.js', import.meta.url), 'utf8');
  const at = source.indexOf("message.subtype === 'compact_boundary' && !message.parent_tool_use_id");
  assert.notEqual(at, -1, 'compact_boundary branch not found');
  assert.match(source.slice(at, at + 600), /claudeCompactBoundarySnapshot\(/);
});

test('caller-supplied identity is preserved; control model does not override it; missing control model still blocks occupancy', () => {
  // B-1295: control.model ('model-b') must not overwrite a provided identity.
  const next = claudeContextSnapshot({ model: 'model-b', totalTokens: 50, maxTokens: 200000 }, identity);
  assert.equal(next.modelId, 'claude-model-a');  // identity wins, not control.model
  assert.equal(next.windowTokens, 200000);         // window still read from control
  assert.equal(next.usageKind, 'native_reported_context');
  // When no identity is provided, control.model may populate it.
  const noId = claudeContextSnapshot({ model: 'model-b', totalTokens: 50, maxTokens: 200000 }, { ...identity, modelId: null });
  assert.equal(noId.modelId, 'model-b');
  assert.equal(claudeContextSnapshot({ totalTokens: 50, maxTokens: 200000 }, identity).usageKind, 'unknown');
});

test('picker alias identity survives getContextUsage round-trip (B-1295)', async () => {
  // The SDK returns the native model id ('claude-opus-5') but the caller passes
  // the picker alias ('opus[1m]').  The snapshot must carry the alias so that
  // contextUsagePresentation can match it against sessionCurrentModel.
  const aliasIdentity = { sessionId: 'session-x', modelId: 'opus[1m]' };
  const snapshot = await readClaudeContextSnapshot(
    { getContextUsage: async () => ({ model: 'claude-opus-5', totalTokens: 150_000, maxTokens: 1_048_576 }) },
    aliasIdentity,
  );
  assert.equal(snapshot.modelId, 'opus[1m]');
  assert.equal(snapshot.windowTokens, 1_048_576);
  assert.equal(snapshot.usageKind, 'native_reported_context');
});

test('B-1356: transcript window follows the model id and never guesses an unknown one', () => {
  const cases: Array<[string | null, number | null]> = [
    ['claude-opus-5-5', 1_000_000],
    ['claude-opus-4-8', 1_000_000],
    ['claude-opus-4-6', 1_000_000],
    ['claude-opus-4-1-20250805', 200_000],
    ['claude-opus-4-20250514', 200_000],
    ['claude-fable-5', 1_000_000],
    // The transcript records the base id for sonnet[1m] too: ambiguity takes the smaller window.
    ['claude-sonnet-4-6', 200_000],
    ['claude-sonnet-4-6[1m]', 1_000_000],
    ['claude-haiku-4-5-20251001', 200_000],
    ['claude-3-5-sonnet-20241022', 200_000],
    ['<synthetic>', null],
    ['gpt-5', null],
    ['claude-unknown', null],
    ['', null],
    [null, null],
  ];
  for (const [modelId, expected] of cases) {
    assert.equal(claudeTranscriptWindowTokens(modelId), expected, String(modelId));
  }
});

test('B-1356: transcript snapshot keeps restoration semantics and carries the window', () => {
  const snapshot = claudeTranscriptContextSnapshot('session-a', 'claude-opus-5-5', 81392);
  assert.equal(snapshot.observedAt, null);
  assert.equal(snapshot.usageKind, 'last_request_input');
  assert.equal(snapshot.usedTokens, 81392);
  assert.equal(snapshot.windowTokens, 1_000_000);
  assert.equal(snapshot.proposedCompactTokens, null);
  assert.equal(snapshot.newSessionTokens, null);

  const unknown = claudeTranscriptContextSnapshot('session-a', '<synthetic>', 10);
  assert.equal(unknown.windowTokens, null);
  const noModel = claudeTranscriptContextSnapshot('session-a', null, 81392);
  assert.equal(noModel.usageKind, 'unknown');
  assert.equal(noModel.windowTokens, null);
});

test('B-1803: a restored snapshot carries the client-facing identity while the window follows the native id', () => {
  const snapshot = claudeTranscriptContextSnapshot('session-a', 'claude-opus-5-5', 81392, 'opus[1m]');
  assert.equal(snapshot.modelId, 'opus[1m]');
  assert.equal(snapshot.windowTokens, 1_000_000);
  assert.equal(snapshot.usedTokens, 81392);
  assert.equal(snapshot.usageKind, 'last_request_input');
  // No native model in the transcript: no reading, whatever identity is shown.
  const noNative = claudeTranscriptContextSnapshot('session-a', null, 81392, 'opus[1m]');
  assert.equal(noNative.usageKind, 'unknown');
  assert.equal(noNative.windowTokens, null);
});

test('B-1998: a live last-request snapshot carries the client identity and the native-id window', () => {
  const snapshot = claudeLiveContextSnapshot('session-a', 'claude-opus-5-5', 70_000, 'opus[1m]');
  assert.equal(snapshot.modelId, 'opus[1m]');
  assert.equal(snapshot.usageKind, 'last_request_input');
  assert.equal(snapshot.usedTokens, 70_000);
  assert.equal(snapshot.windowTokens, 1_000_000);
  assert.equal(typeof snapshot.observedAt, 'string');
  assert.equal(snapshot.proposedCompactTokens, null);
  // An unrecognised native id never gets a guessed window; the count itself stays.
  const unknown = claudeLiveContextSnapshot('session-a', '<synthetic>', 70_000, 'opus[1m]');
  assert.equal(unknown.usedTokens, 70_000);
  assert.equal(unknown.windowTokens, null);
  const noIdentity = claudeLiveContextSnapshot('session-a', 'claude-opus-5-5', 70_000);
  assert.equal(noIdentity.modelId, 'claude-opus-5-5');
});

test('B-1998: live assistant usage uses the picker-alias identity of the result path', () => {
  const source = readFileSync(new URL('../../../../claude-sdk.js', import.meta.url), 'utf8');
  const at = source.indexOf('function extractTokenBudget(');
  assert.notEqual(at, -1, 'extractTokenBudget not found');
  assert.match(source.slice(at, at + 1600), /claudeLiveContextSnapshot\(/);
  assert.match(source, /extractTokenBudget\(message, capturedSessionId \|\| sessionId \|\| null, claudeSnapshotModelId\(/);
});

test('T-2241: the default native read waits past 1 s, so a slow control reply is still measured', async () => {
  const lines: string[] = [];
  const slow = { getContextUsage: () => new Promise((resolve) => {
    setTimeout(() => resolve({ model: 'claude-model-a', totalTokens: 4_200, maxTokens: 200_000 }), 1_300);
  }) };
  const snapshot = await readClaudeContextSnapshot(slow, identity, { log: (line) => lines.push(line) });
  assert.equal(snapshot.usageKind, 'native_reported_context');
  assert.equal(snapshot.usedTokens, 4_200);
  assert.match(lines[0], /outcome=ok/);
});

test('T-2241: the live estimate counts the last reply output, the next request carries it', () => {
  const snapshot = claudeLiveContextSnapshot('session-a', 'claude-opus-5-5', 70_000, 'opus[1m]', 1_500);
  assert.equal(snapshot.usedTokens, 71_500);
  assert.equal(snapshot.usageKind, 'last_request_input');
  assert.equal(claudeLiveContextSnapshot('session-a', 'claude-opus-5-5', 70_000, 'opus[1m]').usedTokens, 70_000);
  // No input reading: output alone never fabricates a context size.
  assert.equal(claudeLiveContextSnapshot('session-a', 'claude-opus-5-5', null, 'opus[1m]', 1_500).usageKind, 'unknown');
});

test('T-2241: the transcript estimate counts the last reply output; no model still means unknown', () => {
  const snapshot = claudeTranscriptContextSnapshot('session-a', 'claude-opus-5-5', 81_392, 'opus[1m]', 608);
  assert.equal(snapshot.usedTokens, 82_000);
  assert.equal(snapshot.observedAt, null);
  assert.equal(claudeTranscriptContextSnapshot('session-a', null, 81_392, 'opus[1m]', 608).usageKind, 'unknown');
});

test('T-2241: both estimate callers pass the reply output while input fields keep their meaning', () => {
  const sdk = readFileSync(new URL('../../../../claude-sdk.js', import.meta.url), 'utf8');
  const at = sdk.indexOf('function extractTokenBudget(');
  const body = sdk.slice(at, at + 1600);
  assert.match(body, /inputTokens: full, outputTokens,/);
  assert.match(body, /breakdown: \{ input: full,/);
  assert.match(body, /claudeLiveContextSnapshot\([^;]*full, [^;]*, outputTokens\)/s);
  const service = readFileSync(new URL('../../services/session-token-usage.service.ts', import.meta.url), 'utf8');
  assert.match(service, /claudeTranscriptContextSnapshot\(row\.session_id, modelName, inputTokens, identityModel, outputTokens\)/);
});
