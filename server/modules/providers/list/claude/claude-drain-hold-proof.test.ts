/**
 * B-1132 (design 2.2b, revision 3): the drain releases a held control channel only when
 * the pending task is PROVEN not running. Phantom-denial guard table: every row must end
 * `held`, whatever the anchor age; the released rows are the only ones that may close.
 * Trees and frames come from the caged spike logs (fixture b1132-drain-hold.fixture.json).
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  fakeProcFs, ledgerRowFor, spikeFixture, type FakeProcOptions, type TreeRow,
} from './__tests__/drain-hold-fake-proc.js';
import {
  countLiveNonExempt, createDrainHoldProbe, createDrainHoldSlot, judgeRunState, trackControlCallbacks,
  type CliSample, type HoldRunSnapshot, type ProcIdentity,
} from './claude-drain-hold-proof.js';
import { captureCliBaseline, createStrictProcReader, sampleCliTree } from './claude-drain-hold-proc.js';

const TAG = 'b1132-fixture-tag';
const SESSION = 'b1132-guard-session';
const ANCHOR = 1_000;
const LEAKED_ID = 'leaked-b1132-task-1';

const leakedTree = spikeFixture.leaked.afterShellExit.tree as TreeRow[];
const liveTree = spikeFixture.live.duringTask.tree as TreeRow[];
const mcpAfterExit = spikeFixture.mcp.afterShellExit.tree as TreeRow[];
const mcpBaseline = spikeFixture.mcp.baseline as ProcIdentity[];
const targetOf = (rows: TreeRow[]) => rows.find((row) => row[2] !== 'bwrap')![0];

/** The held run as the leaked spike run left it: quiet, one foreground-registered shell entry. */
const heldSnapshot = (): HoldRunSnapshot => ({
  quiet: true, pending: 1, continuationExpected: false, steerPending: false,
  planReason: 'background-idle-cap', holdAnchorAt: ANCHOR,
  pendingTasks: [{ id: LEAKED_ID, taskType: 'local_bash' }], callbacksInFlight: 0,
});

type Scenario = {
  rows?: TreeRow[];
  proc?: Partial<FakeProcOptions>;
  snapshot?: Partial<HoldRunSnapshot>;
  baseline?: ProcIdentity[];
  row?: (row: ReturnType<typeof ledgerRowFor>) => ReturnType<typeof ledgerRowFor> | null;
  /** Called before tick n (1-based) with a handle on the live state. */
  beforeTick?: (n: number, world: World) => void;
  /** Called after reinitialize() is sent and before its frame arrives. */
  duringAwait?: (world: World) => void;
  frame?: 'level' | 'listed' | 'untracked' | 'ambient-only' | 'none' | 'not-array' | 'reject';
  ticks?: number;
};
type World = { snapshot: HoldRunSnapshot; setRows: (rows: TreeRow[]) => void; rows: () => TreeRow[] };

/** Drives one probe through `ticks` ticks (default 4) and its final phase. */
async function runScenario(scenario: Scenario) {
  const rows = scenario.rows ?? leakedTree;
  const proc = fakeProcFs(rows, { tag: TAG, ...scenario.proc });
  const reader = createStrictProcReader(proc.procFs);
  const world: World = { snapshot: { ...heldSnapshot(), ...scenario.snapshot }, setRows: proc.setRows, rows: proc.rows };
  const baseRow = ledgerRowFor(rows, SESSION, TAG);
  const row = scenario.row ? scenario.row(baseRow) : baseRow;
  const timers: Array<() => void> = [];
  const logs: string[] = [];
  let released = 0;
  let reinitCalls = 0;
  const frameTasks = {
    listed: [{ task_id: LEAKED_ID, task_type: 'local_bash' }],
    // qa-critic C1: a live agent whose task_started was lost or skipped (ambient/skip_transcript).
    untracked: [{ task_id: 'b1132-lost-agent', task_type: 'local_agent' }],
    'ambient-only': [{ task_id: 'b1132-ambient', task_type: 'local_bash', ambient: true }],
  }[scenario.frame as string] ?? [];
  const probe = createDrainHoldProbe({
    sessionId: () => SESSION,
    windowAnchor: ANCHOR,
    snapshot: () => world.snapshot,
    sample: (): CliSample => (row ? sampleCliTree(reader, row, TAG) : { ok: false, why: 'no-ledger-row' }),
    baseline: () => scenario.baseline ?? [],
    reinitialize: async () => {
      reinitCalls += 1;
      if (scenario.frame === 'reject') throw new Error('control channel closed');
      return {};
    },
    release: () => { released += 1; },
    log: (line) => { logs.push(line); },
    setTimer: (fn) => { timers.push(fn); return timers.length; },
    clearTimer: () => undefined,
  });
  for (let n = 1; n <= (scenario.ticks ?? 4); n += 1) {
    scenario.beforeTick?.(n, world);
    probe.tick();
  }
  await new Promise<void>((resolve) => { setImmediate(resolve); });
  if (reinitCalls > 0) {
    scenario.duringAwait?.(world);
    if (scenario.frame === 'none' || scenario.frame === 'reject') timers.forEach((fire) => fire());
    else {
      probe.onMessage({ type: 'system', subtype: 'background_tasks_changed',
        tasks: scenario.frame === 'not-array' ? 'nope' : frameTasks });
    }
  }
  return { released, reinitCalls, logs };
}

const withChild = (rows: TreeRow[], child: TreeRow): TreeRow[] => [...rows, child];
const zombieChild = (rows: TreeRow[]): TreeRow => [9_900_001, targetOf(rows), 'bash', 'Z', 900_000];
const liveChild = (rows: TreeRow[]): TreeRow => [9_900_002, targetOf(rows), 'bash', 'S', 900_001];

const heldRows: Array<[string, Scenario]> = [
  ['live non-exempt child (spike S1: bash and sleep under the CLI)', { rows: liveTree }],
  ['children file missing (ENOENT)', { proc: { fail: { [`${targetOf(leakedTree)}/task/${targetOf(leakedTree)}/children`]: 'ENOENT' } } }],
  ['one thread file vanished between readdir and read', { proc: { vanishedThreadOf: targetOf(leakedTree) } }],
  ['task dir unreadable (EACCES)', { proc: { fail: { [`${targetOf(leakedTree)}/task`]: 'EACCES' } } }],
  ['empty thread list', { proc: { emptyTaskDirOf: targetOf(leakedTree) } }],
  ['stat unreadable', { proc: { fail: { [`${targetOf(leakedTree)}/stat`]: 'EACCES' } } }],
  ['exe unreadable', { proc: { fail: { [`${leakedTree[0][0]}/exe`]: 'EACCES' } } }],
  ['environ unreadable', { proc: { fail: { [`${targetOf(leakedTree)}/environ`]: 'EACCES' } } }],
  ['boot id unreadable', { proc: { fail: { 'sys/kernel/random/boot_id': 'ENOENT' } } }],
  ['no ledger row', { row: () => null }],
  ['row from another run of the session', { row: (row) => ({ ...row, runTag: 'b1132-other-run' }) }],
  ['CLI start ticks changed (pid reused)', { row: (row) => ({ ...row, cliStartTicks: '1' }) }],
  ['another boot', { row: (row) => ({ ...row, bootId: 'other-boot' }) }],
  ['run tag not in the environ', { proc: { tag: () => null } }],
  ['bwrap with 0 children', { rows: leakedTree.slice(0, 1) }],
  ['bwrap with 2 children (detached sleep under the cage init, spike S6)',
    { rows: withChild(leakedTree, [9_900_003, leakedTree[1][0], 'sleep', 'S', 900_002]) }],
  ['in-process task type (local_agent)', { snapshot: { pendingTasks: [{ id: LEAKED_ID, taskType: 'local_agent' }] } }],
  ['agent task beside a shell task', { snapshot: { pending: 2, pendingTasks: [
    { id: LEAKED_ID, taskType: 'local_bash' }, { id: 'b1132-agent', taskType: 'local_agent' }] } }],
  ['unknown task type', { snapshot: { pendingTasks: [{ id: LEAKED_ID, taskType: null }] } }],
  ['task id still listed in the task set', { frame: 'listed' }],
  ['frame lists a task id we do not track', { frame: 'untracked' }],
  ['no level frame within the bound', { frame: 'none' }],
  ['reinitialize() rejected', { frame: 'reject' }],
  ['level frame is not an array', { frame: 'not-array' }],
  ['main loop resumes during the reinitialize await', { duringAwait: (world) => { world.snapshot = { ...world.snapshot, quiet: false }; } }],
  ['new task during the reinitialize await (anchor moves)', { duringAwait: (world) => {
    world.snapshot = { ...world.snapshot, holdAnchorAt: ANCHOR + 1 }; } }],
  ['child appears during the reinitialize await', { duringAwait: (world) => {
    world.setRows(withChild(world.rows(), liveChild(world.rows()))); } }],
  ['child appearing on tick 3 (count resets)', { beforeTick: (n, world) => {
    if (n === 3) world.setRows(withChild(leakedTree, liveChild(leakedTree)));
    if (n === 4) world.setRows(leakedTree);
  } }],
  ['anchor moved between ticks', { beforeTick: (n, world) => {
    if (n === 2) world.snapshot = { ...world.snapshot, holdAnchorAt: ANCHOR + 5 }; } }],
  ['MCP child started after the baseline (not in it)', { rows: mcpAfterExit, baseline: [] }],
  ['baseline process whose pid was reused (ticks differ)', { rows: mcpAfterExit,
    baseline: mcpBaseline.map((entry) => ({ ...entry, startTicks: entry.startTicks + 1 })) }],
  ['declared timeout pending', { snapshot: { planReason: 'background-timeout-cap' } }],
  ['steer work pending', { snapshot: { steerPending: true } }],
  ['run not quiet', { snapshot: { quiet: false } }],
  ['continuation expected', { snapshot: { continuationExpected: true } }],
  ['permission request or PreToolUse callback outstanding', { snapshot: { callbacksInFlight: 1 } }],
  ['callback starts during the reinitialize await', { duringAwait: (world) => {
    world.snapshot = { ...world.snapshot, callbacksInFlight: 1 }; } }],
  ['only 3 ticks so far', { ticks: 3 }],
];

/** The reason each row holds for (its last log line), so no row passes by accident. */
const expectedWhy = [
  'live-child', 'proc-unknown', 'proc-unknown', 'proc-unknown', 'proc-unknown', 'proc-unknown', 'proc-unknown',
  'proc-unknown', 'proc-unknown', 'no-ledger-row', 'identity-mismatch', 'identity-mismatch', 'identity-mismatch',
  'identity-mismatch', 'identity-mismatch', 'identity-mismatch', 'in-process-task', 'in-process-task',
  'in-process-task', 'task-listed', 'task-listed', 'no-level-frame', 'no-level-frame', 'no-level-frame', 'run-busy',
  'anchor-moved', 'live-child', 'window-open', 'anchor-moved', 'live-child', 'live-child', 'run-busy', 'run-busy',
  'run-busy', 'run-busy', 'callback-pending', 'callback-pending', 'window-open',
];
assert.equal(expectedWhy.length, heldRows.length);

for (const [index, [name, scenario]] of heldRows.entries()) {
  test(`B-1132 guard: ${name} → held`, async () => {
    const outcome = await runScenario(scenario);
    assert.equal(outcome.released, 0, `${name} must hold`);
    assert.match(outcome.logs.at(-1) ?? '', new RegExp(` verdict=held why=${expectedWhy[index]} `, 'u'));
    if (expectedWhy[index] === 'window-open') assert.equal(outcome.reinitCalls, 0, 'the window never completed');
  });
}

const releasedRows: Array<[string, Scenario]> = [
  ['leaked shell entry, no child, level frame without the id (spike S2)', {}],
  ['zombie-only children', { rows: withChild(leakedTree, zombieChild(leakedTree)) }],
  ['level frame lists only an ambient task', { frame: 'ambient-only' }],
  ['only baseline MCP children and their descendants (spike S4)', { rows: withChild(mcpAfterExit,
    [9_900_004, mcpBaseline[0].pid, 'node', 'S', 900_003]), baseline: mcpBaseline }],
];

for (const [name, scenario] of releasedRows) {
  test(`B-1132 guard: ${name} → released once`, async () => {
    const outcome = await runScenario(scenario);
    assert.equal(outcome.released, 1);
    assert.equal(outcome.reinitCalls, 1);
  });
}

test('B-1132: the task-set check runs only after 4 clean ticks, never per tick', async () => {
  assert.equal((await runScenario({ rows: liveTree, ticks: 12 })).reinitCalls, 0);
  assert.equal((await runScenario({ ticks: 3 })).reinitCalls, 0);
  assert.equal((await runScenario({ snapshot: { callbacksInFlight: 1 } })).reinitCalls, 0,
    'reinitialize() is never sent while a hook or permission callback is outstanding');
});

test('B-1132: a held window starts again after a failed final phase', async () => {
  const outcome = await runScenario({ frame: 'none', ticks: 4 });
  assert.equal(outcome.released, 0);
  assert.equal(outcome.reinitCalls, 1);
});

test('B-1132: one log line per verdict change, with the session, verdict, reason and pending count', async () => {
  const held = await runScenario({ rows: liveTree, ticks: 6 });
  assert.deepEqual(held.logs, [`[DRAIN-HOLD-PROOF] session=${SESSION} verdict=held why=live-child pending=1`]);
  const released = await runScenario({});
  assert.deepEqual(released.logs, [
    `[DRAIN-HOLD-PROOF] session=${SESSION} verdict=held why=window-open pending=1`,
    `[DRAIN-HOLD-PROOF] session=${SESSION} verdict=released why=proven-idle pending=1`,
  ]);
});

test('B-1132: run-state conditions name their reason', () => {
  assert.equal(judgeRunState(heldSnapshot(), ANCHOR), null);
  assert.equal(judgeRunState({ ...heldSnapshot(), pending: 0 }, ANCHOR), 'run-busy');
  assert.equal(judgeRunState({ ...heldSnapshot(), holdAnchorAt: ANCHOR + 1 }, ANCHOR), 'anchor-moved');
  assert.equal(judgeRunState({ ...heldSnapshot(), pendingTasks: [{ id: 'x', taskType: 'local_workflow' }] }, ANCHOR),
    'in-process-task');
});

test('B-1132: exemption follows the ppid chain to a baseline process with matching identity', () => {
  const target = 10;
  const nodes = [
    { pid: 11, ppid: 10, state: 'S', startTicks: '5' },
    { pid: 12, ppid: 11, state: 'S', startTicks: '6' },
    { pid: 13, ppid: 10, state: 'S', startTicks: '7' },
    { pid: 14, ppid: 10, state: 'Z', startTicks: '8' },
  ];
  assert.equal(countLiveNonExempt(target, nodes, [{ pid: 11, startTicks: 5 }]), 1);
  assert.equal(countLiveNonExempt(target, nodes, [{ pid: 11, startTicks: 9 }]), 3);
  assert.equal(countLiveNonExempt(target, nodes, []), 3);
  assert.equal(countLiveNonExempt(target, nodes, [{ pid: 11, startTicks: 5 }, { pid: 13, startTicks: 7 }]), 0);
});

test('B-1132 strict reader: the spike trees read cleanly and resolve the caged CLI', () => {
  const proc = fakeProcFs(liveTree, { tag: TAG });
  const reader = createStrictProcReader(proc.procFs);
  const sample = sampleCliTree(reader, ledgerRowFor(liveTree, SESSION, TAG), TAG);
  assert.equal(sample.ok, true);
  assert.ok(sample.ok && sample.target === targetOf(liveTree));
  assert.equal(sample.ok && countLiveNonExempt(sample.target, sample.descendants, []), spikeFixture.live.duringTask.liveNonExempt);
  assert.deepEqual(reader.stat(liveTree[0][0]), { pid: liveTree[0][0], ppid: liveTree[0][1], state: 'S',
    startTicks: String(liveTree[0][4]) });
});

test('B-1132 strict reader: a stat whose comm holds ") " parses after the last paren', () => {
  const procFs = {
    readdir: () => { throw new Error('unused'); },
    readFile: () => Buffer.from('7 (odd) name) R 3 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 4242 0 0\n'),
    readlink: () => '',
  };
  assert.deepEqual(createStrictProcReader(procFs).stat(7), { pid: 7, ppid: 3, state: 'R', startTicks: '4242' });
});

test('B-1132 strict reader: the spike\'s one transient null (grandchild gone mid-walk) holds', () => {
  const { tree, vanishedPid, target } = spikeFixture.transientNull as { tree: TreeRow[]; vanishedPid: number; target: number };
  // The vanished pid was listed by its parent but its own files were gone.
  const rows = withChild(tree, [vanishedPid, target, 'sh', 'S', 1]);
  const proc = fakeProcFs(rows, { tag: TAG, fail: { [`${vanishedPid}/stat`]: 'ENOENT' } });
  const sample = sampleCliTree(createStrictProcReader(proc.procFs), ledgerRowFor(rows, SESSION, TAG), TAG);
  assert.deepEqual(sample, { ok: false, why: 'proc-unknown' });
});

test('B-1132 baseline: the direct children of the CLI, or null when anything is unreadable', () => {
  const proc = fakeProcFs(mcpAfterExit, { tag: TAG });
  const row = ledgerRowFor(mcpAfterExit, SESSION, TAG);
  assert.deepEqual(captureCliBaseline(createStrictProcReader(proc.procFs), row, TAG), mcpBaseline);
  const broken = fakeProcFs(mcpAfterExit, { tag: TAG, fail: { [`${targetOf(mcpAfterExit)}/task`]: 'EACCES' } });
  assert.equal(captureCliBaseline(createStrictProcReader(broken.procFs), row, TAG), null);
  assert.equal(captureCliBaseline(createStrictProcReader(proc.procFs), row, 'b1132-other-run'), null);
});

test('B-1132 slot: same reason and anchor keep the probe; anything else replaces or drops it', () => {
  const registry = new Map<object, { cancel(): void }>();
  const made: number[] = [];
  const cancelled: number[] = [];
  const slot = createDrainHoldSlot(registry, (anchor) => {
    made.push(anchor);
    return { tick: () => undefined, onMessage: () => undefined, cancel: () => { cancelled.push(anchor); } };
  });
  slot.sync('background-idle-cap', 1);
  slot.sync('background-idle-cap', 1);
  assert.deepEqual(made, [1]);
  slot.sync('background-idle-cap', 2);
  assert.deepEqual(made, [1, 2]);
  assert.deepEqual(cancelled, [1]);
  slot.sync('background-timeout-cap', 2);
  assert.equal(registry.size, 0);
  slot.sync('background-idle-cap', 3);
  assert.equal(registry.size, 1);
  slot.drop();
  assert.equal(registry.size, 0);
  assert.deepEqual(cancelled, [1, 2, 3]);
});

test('B-1132: hook and permission callbacks are counted while they run, results unchanged', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const options: Record<string, any> = {
    canUseTool: async (name: string) => { await gate; return { behavior: 'allow', name }; },
    hooks: { PreToolUse: [{ matcher: 'Agent', hooks: [async (input: unknown) => ({ input })] }] },
  };
  const counter = trackControlCallbacks(options);
  const pending = options.canUseTool('Bash');
  assert.equal(counter.inFlight(), 1);
  assert.deepEqual(await options.hooks.PreToolUse[0].hooks[0]('x'), { input: 'x' });
  assert.equal(counter.inFlight(), 1);
  release();
  assert.deepEqual(await pending, { behavior: 'allow', name: 'Bash' });
  assert.equal(counter.inFlight(), 0);
  const throwing: Record<string, any> = { hooks: { PreToolUse: [{ hooks: [async () => { throw new Error('boom'); }] }] } };
  const throwingCounter = trackControlCallbacks(throwing);
  await assert.rejects(throwing.hooks.PreToolUse[0].hooks[0](), /boom/u);
  assert.equal(throwingCounter.inFlight(), 0, 'a throwing callback is no longer counted');
  assert.equal(trackControlCallbacks({}).inFlight(), 0, 'no hooks, no callbacks: nothing to wrap');
});

test('B-1132 (qa L1): a late answer to an older reinitialize() attempt is ignored', async () => {
  const proc = fakeProcFs(leakedTree, { tag: TAG });
  const reader = createStrictProcReader(proc.procFs);
  const row = ledgerRowFor(leakedTree, SESSION, TAG);
  const answers: Array<() => void> = [];
  const timers: Array<() => void> = [];
  let released = 0;
  const probe = createDrainHoldProbe({
    sessionId: () => SESSION, windowAnchor: ANCHOR, snapshot: heldSnapshot,
    sample: () => sampleCliTree(reader, row, TAG), baseline: () => [],
    reinitialize: () => new Promise((resolve) => { answers.push(() => resolve({})); }),
    release: () => { released += 1; }, log: () => undefined,
    setTimer: (fn) => { timers.push(fn); return timers.length; }, clearTimer: () => undefined,
  });
  const flushNow = () => new Promise<void>((resolve) => { setImmediate(resolve); });
  for (let n = 0; n < 4; n += 1) probe.tick();
  timers[0]();
  for (let n = 0; n < 4; n += 1) probe.tick();
  assert.equal(answers.length, 2, 'a second attempt after the first timed out');
  probe.onMessage({ type: 'system', subtype: 'background_tasks_changed', tasks: [] });
  answers[0]();
  await flushNow();
  assert.equal(released, 0, 'the first attempt\'s answer does not complete the second');
  timers[0]();
  answers[1]();
  await flushNow();
  assert.equal(released, 1, 'the current attempt completes; the stale timer did nothing');
});
