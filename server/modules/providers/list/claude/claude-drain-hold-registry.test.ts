/**
 * B-1132 registry: the baseline rule (coordinator decision 2026-12-18) and the drain tick.
 * The baseline is the CLI's direct children when the run's ledger row is first written,
 * and only if no tool call is outstanding and no task has started then; otherwise it is
 * empty and every child counts as live. Trees from the caged spike S4 run (MCP child).
 *
 * Runner: node:test with --experimental-test-module-mocks.
 */
import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

import { fakeProcFs, ledgerRowFor, spikeFixture, type TreeRow } from './__tests__/drain-hold-fake-proc.js';

type LedgerEvent = { sessionId: string; runTag: string | null; key: Record<string, unknown> };
const listeners: Array<(event: LedgerEvent) => void> = [];
mock.module('@/services/session-process-monitor.js', {
  namedExports: {
    getRunLedgerKey: () => null,
    onRunLedgerRecorded: (listener: (event: LedgerEvent) => void) => { listeners.push(listener); return () => undefined; },
  },
});
mock.module('@/modules/providers/services/run-liveness-ledger.service.js', {
  namedExports: { readRunRow: () => null },
});

const registry = await import('./claude-drain-hold-registry.js');

const TAG = 'b1132-registry-tag';
const SESSION = 'b1132-registry-session';
const mcpAfterExit = spikeFixture.mcp.afterShellExit.tree as TreeRow[];
const leakedStream = spikeFixture.leaked.stream as Array<Record<string, unknown>>;

/** A held run over the S4 tree; returns whether the drain released it after one window. */
async function heldRunReleased(gateMessages: Array<Record<string, unknown>>,
  inPipe: Array<Record<string, unknown>> = [], proofOff = false): Promise<boolean> {
  registry.resetDrainHoldProofForTests();
  const proc = fakeProcFs(mcpAfterExit, { tag: TAG });
  const row = ledgerRowFor(mcpAfterExit, SESSION, TAG);
  let tick: () => void = () => undefined;
  let settle: () => void = () => undefined;
  let rowReads = 0;
  registry.setDrainHoldProofPortsForTests({
    procFs: proc.procFs,
    ledgerKey: () => ({ sessionId: SESSION }),
    ledgerRow: () => { rowReads += 1; return row; },
    schedule: (fn) => { tick = fn; return () => undefined; },
    settleBaseline: (confirm) => { settle = confirm; },
  });
  const gate = registry.createBaselineGate();
  for (const message of gateMessages) gate.observe(message);
  let released = 0;
  const hold = registry.createRunDrainHold({
    runTag: TAG,
    sessionId: () => SESSION,
    snapshot: () => ({ quiet: true, pending: 1, continuationExpected: false, steerPending: false,
      planReason: 'background-idle-cap', holdAnchorAt: 7, pendingTasks: [{ id: 'leaked', taskType: 'local_bash' }],
      callbacksInFlight: 0 }),
    reinitialize: async () => ({}),
    release: () => { released += 1; },
    baselineEligible: gate.eligible,
    baselineMarks: gate.marks,
  });
  // session-process-monitor writes the run's ledger row (first poll that resolves the pid).
  if (proofOff) process.env.NASSAJ_DRAIN_HOLD_PROOF = 'off';
  for (const listener of listeners) listener({ sessionId: SESSION, runTag: TAG, key: { sessionId: SESSION } });
  delete process.env.NASSAJ_DRAIN_HOLD_PROOF;
  const readsAtCapture = rowReads;
  // Messages the CLI had already written when the row was recorded arrive in the settle window.
  for (const message of inPipe) gate.observe(message);
  settle();
  if (proofOff) assert.equal(readsAtCapture, 0, 'no /proc capture while the proof is off');
  hold.sync('background-idle-cap', 7);
  assert.equal(registry.startBackgroundHoldProofForDrain(), true);
  for (let n = 0; n < 4; n += 1) tick();
  await new Promise<void>((resolve) => { setImmediate(resolve); });
  hold.onMessage({ type: 'system', subtype: 'background_tasks_changed', tasks: [] });
  hold.dispose();
  return released === 1;
}

const toolUse = { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tu_x', name: 'Bash', input: {} }] } };
const toolResult = { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu_x' }] } };

test('B-1132 baseline: MCP children at the first ledger write are exempt when nothing was in flight', async () => {
  assert.equal(await heldRunReleased([leakedStream[0]]), true);
});

test('B-1132 baseline: a tool call without its result at the first ledger write leaves the baseline empty', async () => {
  assert.equal(await heldRunReleased([toolUse]), false);
});

test('B-1132 baseline: a task already started at the first ledger write leaves the baseline empty', async () => {
  const started = leakedStream.find((m) => m.subtype === 'task_started')!;
  assert.equal(await heldRunReleased([toolUse, toolResult, started]), false);
});

test('B-1132 baseline (qa I1): a tool_use still in the pipe at capture voids the baseline', async () => {
  assert.equal(await heldRunReleased([leakedStream[0]], [toolUse]), false);
});

test('B-1132 baseline (qa I1): a task_started still in the pipe at capture voids the baseline', async () => {
  const started = leakedStream.find((m) => m.subtype === 'task_started')!;
  assert.equal(await heldRunReleased([leakedStream[0]], [started]), false);
});

test('B-1132 baseline (qa L3): no capture while the proof is switched off', async () => {
  assert.equal(await heldRunReleased([leakedStream[0]], [], true), false);
});

test('B-1132 baseline gate: tool calls close with their result', () => {
  const gate = registry.createBaselineGate();
  gate.observe(toolUse);
  assert.equal(gate.eligible(), false);
  gate.observe(toolResult);
  assert.equal(gate.eligible(), true);
});

test('B-1132 registry: a probe that throws on tick never stops the others', () => {
  registry.resetDrainHoldProofForTests();
  let tick: () => void = () => undefined;
  registry.setDrainHoldProofPortsForTests({ schedule: (fn) => { tick = fn; return () => undefined; } });
  const hold = registry.createRunDrainHold({
    runTag: TAG, sessionId: () => SESSION,
    snapshot: () => { throw new Error('snapshot exploded'); },
    reinitialize: async () => ({}), release: () => assert.fail('must not release'), baselineEligible: () => true,
    baselineMarks: () => 0,
  });
  hold.sync('background-idle-cap', 1);
  registry.startBackgroundHoldProofForDrain();
  assert.doesNotThrow(() => tick());
  hold.dispose();
  registry.resetDrainHoldProofForTests();
});
