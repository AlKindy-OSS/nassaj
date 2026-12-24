/** B-2131 / B-2132: which cut steps are completed from transcript_full.jsonl, and what never is. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, mock, test } from 'node:test';

import {
  buildAgyTurnProgressRows, summarizeAgyProgressStep, summarizeAgyTranscript,
} from '@/modules/providers/list/antigravity/agy-progress.js';

import { agyStep, cutStep, toJsonl, writeBrain, type AgyRecord } from './agy-transcript-fixture.js';

const reader = await import('@/modules/providers/shared/session-transcript-reader.js');
let opened: FileHandle[] = [];
let openCalls = 0;
mock.module('../../../shared/session-transcript-reader.js', { namedExports: {
  ...reader,
  openAnchoredFile: async (root: string, candidate: string) => {
    openCalls += 1;
    const result = await reader.openAnchoredFile(root, candidate);
    if ('handle' in result) opened.push(result.handle);
    return result;
  },
} });
const { completeAgyRecords } = await import('../agy-full-transcript.js');

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agy-full-')));
after(() => fs.rmSync(root, { recursive: true, force: true }));
beforeEach(() => { opened = []; openCalls = 0; });

const LONG = `start ${'x'.repeat(2000)} end`;
const reply = (index: number, fields = {}): AgyRecord => agyStep(index, 'PLANNER_RESPONSE', { content: LONG, ...fields });
let nextId = 1;

/** Completes `cut` against a full file with `fullText` (null: no such file). */
async function complete(cut: AgyRecord[], fullText: string | null, prepare?: (fullPath: string) => void) {
  const id = `21320000-0000-4000-8000-${String(nextId++).padStart(12, '0')}`;
  const { cutPath, fullPath } = await writeBrain(root, id, toJsonl(cut), fullText);
  prepare?.(fullPath);
  const result = await completeAgyRecords(cut, { root, cutPath });
  assert.ok(opened.every((handle) => handle.fd === -1), 'the full file is closed');
  return result;
}

test('content and thinking are completed, and the step says nothing is cut any more', async () => {
  const full = reply(3, { thinking: `think ${LONG}` });
  const [step] = await complete([cutStep(full)], toJsonl([full]));
  assert.deepEqual([step.content, step.thinking, step.truncated_fields], [full.content, full.thinking, []]);
});

test('a field stays cut when the full value is not text, and is still named', async () => {
  const full = reply(3, { thinking: LONG });
  const cut = cutStep(full);
  cut.truncated_fields = ['content', 'thinking', 'other'];
  const [step] = await complete([cut], toJsonl([{ ...full, thinking: { text: LONG } }]));
  assert.deepEqual([step.content, step.thinking, step.truncated_fields], [LONG, cut.thinking, ['thinking', 'other']]);
});

test('a step that differs in index, type or time is not the same step', async () => {
  const full = reply(3);
  const cut = cutStep(full);
  for (const other of [{ step_index: 4 }, { step_index: '3' }, { type: 'USER_INPUT' }, { created_at: '2026-12-23T09:09:09Z' }]) {
    assert.deepEqual(await complete([cut], toJsonl([{ ...full, ...other }])), [cut], JSON.stringify(other));
  }
});

test('an index that appears twice, in either file, completes nothing', async () => {
  const full = reply(3);
  const cut = cutStep(full);
  assert.deepEqual(await complete([cut], toJsonl([full, full])), [cut]);
  assert.deepEqual(await complete([cut, cut], toJsonl([full])), [cut, cut]);
});

test('a missing, linked, foreign or empty full file leaves the cut steps', async () => {
  const full = reply(3);
  const cut = cutStep(full);
  const elsewhere = path.join(root, 'elsewhere.jsonl');
  fs.writeFileSync(elsewhere, toJsonl([full]));
  assert.deepEqual(await complete([cut], null), [cut]);
  assert.deepEqual(await complete([cut], ''), [cut]);
  assert.deepEqual(await complete([cut], null, (fullPath) => fs.symlinkSync(elsewhere, fullPath)), [cut]);
  assert.deepEqual(await complete([cut], null, (fullPath) => fs.linkSync(elsewhere, fullPath)), [cut]);
  const outside = await writeBrain(root, 'outside', toJsonl([cut]), toJsonl([full]));
  const narrower = path.join(root, 'other-root');
  assert.deepEqual(await completeAgyRecords([cut], { root: narrower, cutPath: outside.cutPath }), [cut]);
  assert.ok(opened.every((handle) => handle.fd === -1));
});

test('damaged and half-written lines are skipped, the rest is used', async () => {
  const [first, second] = [reply(3), reply(5)];
  const text = `not json\n[1]\nnull\n${toJsonl([first])}${JSON.stringify(second).slice(0, 900)}`;
  const cut = [cutStep(first), cutStep(second)];
  assert.deepEqual((await complete(cut, text)).map((step) => step.content), [LONG, cut[1].content]);
});

test('a full file over 16 MiB is left alone with one warning that names nothing', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const full = reply(3);
  const cut = cutStep(full);
  const grow = (fullPath: string) => fs.truncateSync(fullPath, 16 * 1024 * 1024 + 1);
  assert.deepEqual(await complete([cut], toJsonl([full]), grow), [cut]);
  assert.equal(warn.mock.callCount(), 1);
  assert.doesNotMatch(warn.mock.calls[0].arguments.join(' '), /\/|start|21320000/);
});

test('the full file is not opened when no shown text is cut', async () => {
  const command = agyStep(2, 'RUN_COMMAND', { content: LONG });
  const steps = [agyStep(0, 'USER_INPUT', { content: 'hi' }), { ...reply(1), truncated_fields: ['tool_calls'] }, cutStep(command)];
  assert.deepEqual(await complete(steps, toJsonl([command])), steps);
  assert.equal(openCalls, 0);
});

test('tool calls keep the cut form, so live and history name the same subagents', async () => {
  const child = '21320000-0000-4000-8000-00000000c41d';
  const full = [
    agyStep(0, 'USER_INPUT', { content: LONG }),
    reply(1, { tool_calls: [{ name: 'invoke_subagent', args: { Subagents: [{ Role: 'Reader', TypeName: 'research', Prompt: 'p' }] } }] }),
    agyStep(2, 'GENERIC', { content: `[{"conversationId": "${child}"}]` }),
    agyStep(3, 'SYSTEM_MESSAGE', { content: `sender=${child} ${LONG}` }),
  ];
  const cut = full.map((step) => cutStep(step));
  const completed = await complete(cut, toJsonl(full));
  assert.equal(completed[1].content, LONG);
  assert.deepEqual(completed[1].tool_calls, cut[1].tool_calls);
  assert.equal(typeof (cut[1].tool_calls as Array<{ args: { Subagents: unknown } }>)[0].args.Subagents, 'string');

  const rowsOf = (steps: ReturnType<typeof summarizeAgyTranscript>) => buildAgyTurnProgressRows({
    steps, afterStepIndex: -1, brainUUID: child, sessionId: 's', plan: null,
  }).map((row) => [row.id, row.subagent]);
  const live = rowsOf(summarizeAgyTranscript(toJsonl(cut)));
  assert.equal(live.length, 1);
  assert.deepEqual(rowsOf(cut.map((step) => summarizeAgyProgressStep(step)).filter((step) => step !== null)), live);
  assert.deepEqual(rowsOf(completed.map((step) => summarizeAgyProgressStep(step)).filter((step) => step !== null)), live);
});
