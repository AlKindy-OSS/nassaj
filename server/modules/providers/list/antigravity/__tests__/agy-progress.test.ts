/**
 * ADR-199 P5: agy plan (brain task.md) and subagents (invoke_subagent) at turn
 * end, live and history, on the LAST turn only.
 *
 * Fixture `agy-progress.real.json` (see its `_provenance`): a real agy smoke
 * transcript that invoked one subagent, and three real task.md files. The
 * brain tree is rebuilt under a temp root for each case. `agy-subagents-1.6.3.real.json`:
 * three turns with sub-agents as agy 1.6.3 records them.
 *
 * Runner: node scripts/run-isolated-node-tests.mjs server <this file>
 */
// B-1771: FIRST import — HOME, CLAUDE_CONFIG_DIR and provider credential env move
// into a sandbox, so an ad-hoc run cannot touch the operator's live logins.
import '@/shared/__tests__/sandbox-home.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, mock, test } from 'node:test';

import { assertOutsideRealCredentials } from '@/shared/__tests__/real-credential-guard.js';

// B-1564: history reads only brains under a provider root; numbered member trees are such roots.
const sandbox = path.join(os.homedir(), '.nassaj-users');
// The after() hook removes this whole tree: never let it be the real one (B-1771).
assertOutsideRealCredentials(sandbox);
fs.mkdirSync(sandbox, { recursive: true });
let jsonlPath = '';
mock.module('@/modules/database/index.js', { namedExports: {
  sessionsDb: {
    getSessionById: () => ({ jsonl_path: jsonlPath }),
    // ADR-201: the history reader resolves the row through the bounded lookup.
    getHistorySource: (sessionId: string) => ({ session_id: sessionId, provider: 'antigravity', jsonl_path: jsonlPath }),
  },
  providerRunFailuresDb: { getFailure: () => null },
} });
const progress = await import('../agy-progress.js');
const { AGY_BRAIN_UNDER_HOME } = await import('../agy-brain-layout.js');
const { AntigravitySessionsProvider } = await import('../antigravity-sessions.provider.js');
after(() => fs.rmSync(sandbox, { recursive: true, force: true }));

type Row = Record<string, any>;
const real = JSON.parse(fs.readFileSync(
  path.join(import.meta.dirname, '__fixtures__', 'agy-progress.real.json'), 'utf8')) as Row;
const real163 = JSON.parse(fs.readFileSync(
  path.join(import.meta.dirname, '__fixtures__', 'agy-subagents-1.6.3.real.json'), 'utf8')) as Row;
const childReal = JSON.parse(fs.readFileSync(
  path.join(import.meta.dirname, '__fixtures__', 'agy-child-tool.real.json'), 'utf8')) as Row;
const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value));
const BRAIN: string = real.brainUUID;
const CHILD: string = real.childUUID;
const jsonl = (rows: Row[]) => `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`;
let counter = 0;

/** Writes `<root>/brain/<uuid>/{task.md, .system_generated/logs/transcript.jsonl}`; returns the brain root. */
function brainTree(rows: Row[], task: string | null, uuid = BRAIN): string {
  const root = path.join(sandbox, String(counter++), AGY_BRAIN_UNDER_HOME);
  const logs = path.join(root, uuid, '.system_generated', 'logs');
  fs.mkdirSync(logs, { recursive: true });
  fs.writeFileSync(path.join(logs, 'transcript.jsonl'), jsonl(rows));
  if (task !== null) fs.writeFileSync(path.join(root, uuid, 'task.md'), task);
  return root;
}

/** The real one-turn transcript followed by a second real-shaped turn (cloned steps). */
function twoTurns(): Row[] {
  const first = copy(real.transcript) as Row[];
  const userInput = { ...copy(first[0]), step_index: 6, created_at: '2026-09-27T21:20:00Z' };
  const reply = { ...copy(first[5]), step_index: 7, created_at: '2026-09-27T21:20:05Z' };
  return [...first, userInput, reply];
}

test('checklist: [x] done, [/] in progress, [ ] pending; backtick boxes and links read as text', () => {
  const plan = progress.agyChecklistPlan(real.taskInProgress);
  assert.deepEqual(plan?.items.map((item: Row) => item.status),
    ['completed', 'completed', 'in_progress', 'pending', 'pending']);
  assert.deepEqual(plan?.counts, { done: 2, total: 5 });
  assert.equal(plan?.source, 'artifact');
  assert.deepEqual(progress.agyChecklistPlan(real.taskBackticks)?.counts, { done: 7, total: 7 });
  const linked = progress.agyChecklistPlan(real.taskLinks);
  assert.ok(linked?.items.every((item: Row) => !item.label.includes('file://') && !item.label.includes('`')));
  assert.equal(linked?.items[0].label, 'file-1.ts step 1');
  assert.equal(progress.agyChecklistPlan('# heading only\nplain text'), null);
});

test('invoke_subagent: role label only, completed once the child reports back', () => {
  const steps = progress.summarizeAgyTranscript(jsonl(real.transcript));
  const rows = progress.buildAgyTurnProgressRows({ steps, afterStepIndex: -1, brainUUID: BRAIN, sessionId: BRAIN, plan: null });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kind, 'status');
  assert.deepEqual(rows[0].subagent, {
    id: `antigravity_${BRAIN}_progress_0_agent_0`, parentId: null, label: 'scribe', state: 'completed', agentName: 'scribe',
  });
  assert.ok(!JSON.stringify(rows).includes('prompt text'), 'the prompt never leaks into the label');

  const unreported = copy(real.transcript).filter((row: Row) => !String(row.content ?? '').includes(`sender=${CHILD}`));
  const [running] = progress.buildAgyTurnProgressRows({
    steps: progress.summarizeAgyTranscript(jsonl(unreported)), afterStepIndex: -1, brainUUID: BRAIN, sessionId: BRAIN, plan: null,
  });
  assert.equal(running.subagent.state, 'running');
});

/** Label and state of each sub-agent row of these transcript rows. */
function stateRows(rows: Row[]) {
  const steps = progress.summarizeAgyTranscript(jsonl(rows));
  return progress.buildAgyTurnProgressRows({ steps, afterStepIndex: -1, brainUUID: BRAIN, sessionId: BRAIN, plan: null })
    .map((row) => [row.subagent?.label, row.subagent?.state]);
}
/** A recorded agy 1.6.3 turn up to and including step `last`. */
const upTo = (name: string, last = Infinity): Row[] => real163[name].filter((row: Row) => row.step_index <= last);

test('agy 1.6.3: one call per sub-agent, each with its own answer; "gone idle" is its end', () => {
  assert.deepEqual(stateRows(upTo('parallel')), [['one', 'completed'], ['bad', 'failed'], ['two', 'completed']]);
  assert.deepEqual(stateRows(upTo('parallel', 7)), [['one', 'completed'], ['bad', 'failed'], ['two', 'running']]);
  assert.deepEqual(stateRows(upTo('parallel', 1)), [['one', 'running'], ['bad', 'running'], ['two', 'running']]);
});

test('agy 1.6.3: other tools in the same step do not shift the answers; a denied sub-agent failed', () => {
  assert.deepEqual(stateRows(upTo('mixed')), [['one', 'completed'], ['two', 'completed']]);
  assert.deepEqual(stateRows(upTo('denied')), [['one', 'failed'], ['two', 'failed']]);
});

test('agy 1.6.3: a sub-agent whose model call failed is failed, one that ended without a word is completed', () => {
  assert.deepEqual(stateRows(upTo('modelFailed')), [['fails', 'failed'], ['works', 'completed']]);
  assert.deepEqual(stateRows(upTo('silent')), [['silent', 'completed']]);
  assert.deepEqual(stateRows(upTo('silent', 4)), [['silent', 'running']]);
});

test('a sub-agent\'s reply that quotes agy\'s own messages ends that sub-agent, not the one it quotes', () => {
  const [one, two] = upTo('parallel').filter((row) => row.content?.includes('Created the following'))
    .map((row) => /"conversationId": "([^"]+)"/.exec(row.content)![1]);
  const header = '[Message] timestamp=2026-12-23T15:39:39Z sender=system priority=MESSAGE_PRIORITY_HIGH content=';
  const said = [`The subagent two (self) with id "${two}" encountered an error and has either stopped`, `Subagent ${two} has gone idle.`];
  for (const quote of said.flatMap((text) => [`sender=system content=${text}`, header + text, `\n${header}${text}`])) {
    const reply = copy(upTo('parallel', 5)) as Row[];
    reply[5].content = reply[5].content.replace('response: DONE', () => `response: ${quote}`);
    assert.deepEqual(stateRows(reply), [['one', 'completed'], ['bad', 'failed'], ['two', 'running']], quote);
    const report = copy(reply) as Row[];
    report[5].content = report[5].content.replace(/sender=system (\S+) content=.*/, (_: string, priority: string) => `sender=${one} ${priority} content=${quote}`);
    assert.deepEqual(stateRows(report), [['one', 'completed'], ['bad', 'failed'], ['two', 'running']], `reported: ${quote}`);
  }
});

test('agy 1.6.3: a call without a Role is refused as INVALID, so its row has the type as label and failed', () => {
  assert.deepEqual(stateRows(upTo('noRole')), [['self', 'failed'], ['works', 'completed']]);
});

test('a call agy stopped before it was answered failed (statuses named in the 1.6.3 binary, not recorded)', () => {
  for (const status of ['CANCELED', 'INTERRUPTED', 'HALTED']) {
    const rows = copy(upTo('noRole', 2));
    rows[2].status = status;
    assert.deepEqual(stateRows(rows)[0], ['self', 'failed'], status);
  }
});

test('agy 1.6.3: killed sub-agents failed, by id and with kill_all; a refused kill changes nothing', () => {
  assert.deepEqual(stateRows(upTo('killed')), [['slow', 'failed']]);
  assert.deepEqual(stateRows(upTo('killed', 3)), [['slow', 'running']]);
  assert.deepEqual(stateRows(upTo('killedAll', 6)), [['slow one, a', 'running'], ['slow two', 'running'], ['quick', 'running']]);
  assert.deepEqual(stateRows(upTo('killedAll')), [['slow one, a', 'failed'], ['slow two', 'failed'], ['quick', 'failed']]);
});

test('a kill by id leaves another sub-agent of the same role, and one that had ended stays completed', () => {
  const recorded = JSON.stringify(upTo('parallel', 5)).replaceAll('\\"two\\"', '\\"one\\"');
  const [, second] = [...recorded.matchAll(/\\"conversationId\\": \\"([^\\]+)/g)].map((match) => match[1]);
  const kill = (ids: string[] | null): Row[] => [
    { step_index: 6, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE',
      tool_calls: [{ name: 'manage_subagents', args: ids ? { Action: '"kill"', ConversationIds: JSON.stringify(ids) } : { Action: '"kill_all"' } }] },
    { ...copy(upTo('killed')[4]), step_index: 7, content: 'Successfully killed 2 subagent(s) and their descendants.\nKilled roles: one, one' },
  ];
  const states = (ids: string[] | null, last = 5) => stateRows([...JSON.parse(recorded).filter((row: Row) => row.step_index <= last), ...kill(ids)])
    .map(([, state]) => state);
  assert.deepEqual(states(null), ['completed', 'failed', 'failed']);
  assert.deepEqual(states([second], 4), ['running', 'failed', 'failed']);
});

test('agy 1.6.3: a role agy cut is shown from its first character, without the marks of JSON text', () => {
  const [[label]] = stateRows(upTo('cutRole'));
  assert.match(String(label), /^He said "long role long role/);
  assert.ok(!String(label).includes('truncated'));
});

/** The real old-format turn with `extra` put right after the call. */
const oldFormatWith = (...extra: Row[]): Row[] => {
  const [asked, call, ...rest] = copy(real.transcript) as Row[];
  return [asked, call, ...extra, ...rest].map((row, index) => ({ ...row, step_index: index }));
};

test('old format: an extra model step or planner step before the listing does not hide the sub-agent\'s end', () => {
  const step = { source: 'MODEL', status: 'DONE', created_at: '2026-09-27T21:14:40Z' };
  assert.deepEqual(stateRows(oldFormatWith()), [['scribe', 'completed']]);
  assert.deepEqual(stateRows(oldFormatWith({ ...step, type: 'GENERIC', content: 'note' })), [['scribe', 'completed']]);
  assert.deepEqual(stateRows(oldFormatWith({ ...step, type: 'PLANNER_RESPONSE', content: 'text' })), [['scribe', 'completed']]);
});

test('agy 1.6.3: an extra step or a missing answer does not give a sub-agent another one\'s end', () => {
  const rows = copy(upTo('parallel')) as Row[];
  const extra = { step_index: 1.5, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'note' };
  const shifted = [...rows.slice(0, 2), extra, ...rows.slice(2)].map((row, index) => ({ ...row, step_index: index }));
  assert.deepEqual(stateRows(shifted), [['one', 'completed'], ['bad', 'failed'], ['two', 'completed']]);
  assert.deepEqual(stateRows(upTo('parallel', 2)), [['one', 'running'], ['bad', 'running'], ['two', 'running']]);
});

test('child conversation tool_calls are attached to the matching subagent', async () => {
  const childId = childReal.childUUID as string;
  const root = path.join(sandbox, `child-${counter++}`);
  const transcript = path.join(root, childId, '.system_generated', 'logs', 'transcript.jsonl');
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.writeFileSync(transcript, jsonl([childReal.row]));
  const rows = await progress.readAgyChildTools(root, [childId]);
  assert.deepEqual(rows.get(childId), [{ name: 'view_file' }]);
  fs.rmSync(root, { recursive: true, force: true });
});

test('child tool transcript reads a bounded tail when the transcript exceeds one MiB', async () => {
  const childId = childReal.childUUID as string;
  const root = path.join(sandbox, `child-tail-${counter++}`);
  const transcript = path.join(root, childId, '.system_generated', 'logs', 'transcript.jsonl');
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  const early = JSON.stringify({ tool_calls: [{ name: 'early_tool' }] });
  const filler = JSON.stringify({ content: 'x'.repeat(1024 * 1024) });
  const late = JSON.stringify({ tool_calls: [{ name: 'tail_tool' }] });
  fs.writeFileSync(transcript, `${early}\n${filler}\n${late}\n`);
  try {
    const rows = await progress.readAgyChildTools(root, [childId]);
    assert.deepEqual(rows.get(childId), [{ name: 'tail_tool' }]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('history: plan and subagents land on the LAST turn only, after its steps', async () => {
  const rows = twoTurns();
  const root = brainTree(rows, real.taskInProgress);
  jsonlPath = path.join(root, BRAIN, '.system_generated', 'logs', 'transcript.jsonl');
  const { messages } = await new AntigravitySessionsProvider().fetchHistory(BRAIN);
  const progressRows = messages.filter((row: Row) => row.plan || row.subagent);
  assert.equal(progressRows.length, 1, 'the first turn\'s subagent is not re-stamped on the last turn');
  assert.equal(progressRows[0].id, `antigravity_${BRAIN}_progress_6_plan`);
  assert.deepEqual(progressRows[0].plan.counts, { done: 2, total: 5 });
  assert.equal(messages.indexOf(progressRows[0]), messages.length - 1);
  assert.equal(progressRows[0].timestamp, '2026-09-27T21:20:05Z');
});

test('history: a single-turn conversation carries its plan and subagent', async () => {
  const root = brainTree(copy(real.transcript), real.taskBackticks);
  jsonlPath = path.join(root, BRAIN, '.system_generated', 'logs', 'transcript.jsonl');
  const { messages } = await new AntigravitySessionsProvider().fetchHistory(BRAIN);
  const ids = messages.filter((row: Row) => row.plan || row.subagent).map((row: Row) => row.id);
  assert.deepEqual(ids, [`antigravity_${BRAIN}_progress_0_plan`, `antigravity_${BRAIN}_progress_0_agent_0`]);
});

test('only the sub-agents of the turn that is shown have their tools read', () => {
  const steps = progress.summarizeAgyTranscript(jsonl(twoTurns()));
  assert.deepEqual(progress.shownAgySubagents(steps, -1), [CHILD]);
  assert.deepEqual(progress.shownAgySubagents(steps, progress.lastAgyTurnBaseline(steps)), []);
});

test('live and history build the same ids for the same turn', () => {
  const steps = progress.summarizeAgyTranscript(jsonl(twoTurns()));
  const plan = progress.agyChecklistPlan(real.taskInProgress);
  const live = progress.buildAgyTurnProgressRows({ steps, afterStepIndex: 5, brainUUID: BRAIN, sessionId: 'agy_spawn', plan });
  const history = progress.buildAgyTurnProgressRows({
    steps, afterStepIndex: progress.lastAgyTurnBaseline(steps), brainUUID: BRAIN, sessionId: BRAIN, plan,
  });
  assert.deepEqual(live.map((row: Row) => row.id), history.map((row: Row) => row.id));
});

test('task.md is read only inside the given brain root', async () => {
  const root = brainTree(copy(real.transcript), real.taskInProgress);
  assert.ok(await progress.readAgyTaskFile(root, BRAIN));
  assert.equal(await progress.readAgyTaskFile(root, '../outside'), null, 'not a uuid');
  assert.equal(await progress.readAgyTaskFile(root, CHILD), null, 'absent brain');

  // A brain dir that is a symlink to another user's brain is refused.
  const other = brainTree(copy(real.transcript), real.taskBackticks, CHILD);
  const linkedRoot = path.join(sandbox, `case-${counter++}`, 'brain');
  fs.mkdirSync(linkedRoot, { recursive: true });
  fs.symlinkSync(path.join(other, CHILD), path.join(linkedRoot, CHILD));
  assert.equal(await progress.readAgyTaskFile(linkedRoot, CHILD), null);

  // A task.md that is itself a symlink is refused.
  fs.rmSync(path.join(root, BRAIN, 'task.md'));
  fs.symlinkSync(path.join(other, CHILD, 'task.md'), path.join(root, BRAIN, 'task.md'));
  assert.equal(await progress.readAgyTaskFile(root, BRAIN), null);

  // A symlinked ROOT (as on the operator's per-user tree) still resolves inside itself.
  const aliasRoot = path.join(sandbox, `case-${counter++}`);
  fs.mkdirSync(aliasRoot);
  fs.symlinkSync(other, path.join(aliasRoot, 'brain'));
  assert.ok(await progress.readAgyTaskFile(path.join(aliasRoot, 'brain'), CHILD));
});

test('a transcript path outside the brain layout yields no brain', () => {
  assert.equal(progress.agyBrainOfTranscript('/x/brain/not-a-uuid/.system_generated/logs/transcript.jsonl'), null);
  assert.equal(progress.agyBrainOfTranscript(`/x/brain/${BRAIN}/transcript.jsonl`), null);
  assert.equal(progress.agyBrainOfTranscript('relative/path'), null);
  assert.deepEqual(progress.agyBrainOfTranscript(`/x/brain/${BRAIN}/.system_generated/logs/transcript.jsonl`),
    { brainRoot: '/x/brain', brainUUID: BRAIN });
});

test('a turn that began after a refused read starts at its own prompt, and has no steps before that', () => {
  const at = (stepIndex: number, createdAt?: string) => ({ stepIndex, type: 'USER_INPUT', createdAt });
  const began = Date.parse('2026-12-23T10:00:05.900Z');
  const old = [at(0, '2026-12-23T09:00:00Z'), at(3)];
  assert.equal(progress.agyTurnBaselineSince(old, began), Infinity);
  assert.equal(progress.agyTurnBaselineSince([...old, at(7, '2026-12-23T10:00:05Z')], began), 6, 'agy writes whole seconds');
  assert.equal(progress.agyTurnBaselineSince([...old, at(7, '2026-12-23T10:00:04Z')], began), Infinity);
});

/** Runs `read` and says whether it waited on the FIFO at `file`; lets a waiting reader go, so a failure cannot hang. */
async function readsPastFifo(file: string, read: () => Promise<unknown>) {
  fs.rmSync(file, { force: true });
  execFileSync('mkfifo', [file]);
  let waited = false;
  const release = setInterval(() => {
    try {
      fs.closeSync(fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK));
      waited = true;
    } catch { /* ENXIO: nobody waits */ }
  }, 50);
  const nap = new Promise((resolve) => { setTimeout(resolve, 200); });
  try { return { answer: (await Promise.all([read(), nap]))[0], waited }; } finally { clearInterval(release); }
}

test('a FIFO in place of task.md or of a sub-agent\'s transcript holds nothing and gives nothing', { timeout: 20_000 }, async () => {
  const root = brainTree(copy(real.transcript), real.taskInProgress);
  assert.deepEqual(await readsPastFifo(path.join(root, BRAIN, 'task.md'), () => progress.readAgyTaskFile(root, BRAIN)),
    { answer: null, waited: false });
  const transcript = path.join(root, BRAIN, '.system_generated', 'logs', 'transcript.jsonl');
  assert.equal((await progress.readAgyChildTools(root, [BRAIN])).size, 1);
  assert.deepEqual(await readsPastFifo(transcript, () => progress.readAgyChildTools(root, [BRAIN])), { answer: new Map(), waited: false });
});

test('a sub-agent\'s transcript that is a link, or lies behind one, gives no tools', async () => {
  const other = brainTree([childReal.row], null, CHILD);
  const logs = path.join('.system_generated', 'logs');
  const file = path.join(logs, 'transcript.jsonl');
  const read = (root: string) => progress.readAgyChildTools(root, [CHILD]);
  assert.equal((await read(other)).size, 1);
  for (const [linked, link] of [[file, fs.symlinkSync], [file, fs.linkSync], [logs, fs.symlinkSync], ['', fs.symlinkSync]] as const) {
    const root = brainTree([], 'x', CHILD);
    fs.rmSync(path.join(root, CHILD, linked), { recursive: true });
    link(path.join(other, CHILD, linked), path.join(root, CHILD, linked).replace(/\/$/u, ''));
    assert.equal((await read(root)).size, 0, `${linked} ${link.name}`);
    fs.rmSync(path.join(root, CHILD), { recursive: true }); // The next one needs the target with a single link again.
  }
});
