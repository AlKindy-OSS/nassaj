/**
 * B-2131 / B-2132 acceptance: agy cuts long texts in transcript.jsonl and keeps
 * them whole in transcript_full.jsonl. The member must see what was really
 * typed and answered, under their own name, and a resumed conversation must not
 * be sent the project instructions again.
 *
 * Runs the real database, sessions service, history provider and agy-cli.js
 * with a stand-in agy program that records how it was started.
 */
import './shared/__tests__/sandbox-home.js';

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { after, mock, test } from 'node:test';

import {
  closeConnection, initializeDatabase, messageAuthorsDb, participantsDb, sessionsDb, userDb,
} from '@/modules/database/index.js';
import { getAgyBrainDir } from '@/modules/providers/list/antigravity/agy-brain-dir.js';
import { AntigravitySessionSynchronizer } from '@/modules/providers/list/antigravity/antigravity-session-synchronizer.provider.js';
import { AntigravitySessionsProvider } from '@/modules/providers/list/antigravity/antigravity-sessions.provider.js';
import { peekHistoryRevision } from '@/modules/providers/services/session-history-light.service.js';
import { sessionsService } from '@/modules/providers/services/sessions.service.js';
import { withRuntimeInstructions } from '@/services/runtime-instructions.js';

import { COORDINATION_LEVELS } from '../shared/coordinationDirectives.js';

import {
  agyStep, cutStep, toJsonl, wrapRequest, writeBrain, type AgyRecord,
} from './modules/providers/list/antigravity/__tests__/agy-transcript-fixture.js';
import { installFakeHarnessBinary } from './shared/__tests__/harness-binary-fixtures.js';

const launchEnv = { HOME: homedir(), PATH: process.env.PATH ?? '' };
const isolation = await import('@/services/isolation/resolve-provider-env.js');
mock.module('./services/isolation/resolve-provider-env.js', {
  namedExports: { ...isolation, resolveProviderEnv: () => ({ ...launchEnv }) },
});
const { spawnAntigravity } = await import('./agy-cli.js');

await initializeDatabase();
after(() => closeConnection());
const memberId = Number(userDb.createUser('agy-member', 'hash', 'user').id);
const brainRoot = getAgyBrainDir(memberId);

const ASK = 'صمّم صفحة الهبوط';
const RULES = 'Keep the project rules.\n'.repeat(400);
const cwd = path.join(homedir(), 'work');
fs.mkdirSync(cwd, { recursive: true });
fs.writeFileSync(path.join(cwd, 'NASSAJ.md'), RULES);

const LAUNCH_LOG = path.join(homedir(), 'launch.json');
fs.writeFileSync(installFakeHarnessBinary(homedir(), 'antigravity'), `#!${process.execPath}
const fs = require('fs');
fs.writeFileSync(${JSON.stringify(LAUNCH_LOG)}, JSON.stringify(process.argv.slice(2)));
const plan = ${JSON.stringify(path.join(homedir(), 'reply.json'))};
const id = process.argv[process.argv.indexOf('--conversation') + 1];
const quick = [[${JSON.stringify(brainRoot)} + '/' + id + '/.system_generated/logs/transcript.jsonl',
  JSON.stringify({ step_index: Date.now(), source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'ok' }) + '\\n']];
for (const [file, line] of fs.existsSync(plan) ? JSON.parse(fs.readFileSync(plan, 'utf8')) : quick) {
  if (typeof line === 'string') { fs.appendFileSync(file, line); continue; }
  if (line.exit) { process.exitCode = line.exit; continue; }
  if (line.late) {
    const write = 'setTimeout(() => fs.appendFileSync(process.argv[1], process.argv[2]), 600)';
    require('child_process').spawn(process.execPath, ['-e', write, file, line.late], { detached: true, stdio: 'ignore' }).unref();
    continue;
  }
  fs.rmSync(file);
  if (line.symlink) fs.symlinkSync(line.symlink, file);
  if (line.fifo) require('child_process').execFileSync('mkfifo', [file]);
}
process.stdout.write('replayed output');
`, { mode: 0o755 });

/** The prompt Nassaj really sends for a first message: instructions, then its own blocks around them. */
const sentPrompt = (text: string): string =>
  withRuntimeInstructions(`<instructions>\n${RULES.trim()}\n</instructions>\n\n${text}`, 'delegate');

let nextId = 1;
type Conversation = { id: string; cutPath: string; fullPath: string };

/** A registered conversation from full steps; `full: false` leaves agy's cut file alone. */
async function conversation(steps: AgyRecord[], options: { full: boolean; head?: number; tail?: number }): Promise<Conversation> {
  const id = `21310000-0000-4000-8000-${String(nextId++).padStart(12, '0')}`;
  const cut = steps.map((step) => cutStep(step, options.head, options.tail));
  const files = await writeBrain(brainRoot, id, toJsonl(cut), options.full ? toJsonl(steps) : null);
  sessionsDb.createSession(id, 'antigravity', cwd, undefined, undefined, undefined, files.cutPath);
  participantsDb.recordSpawn(id, memberId);
  return { id, ...files };
}

async function history(id: string) {
  const result = await sessionsService.fetchHistory(id, memberId);
  return { ...result, user: result.messages.find((message) => message.role === 'user') };
}

/** Continues the conversation through agy-cli.js and returns the prompt agy was started with. */
async function resume(
  id: string, text = 'التالي', coordinationLevel?: string, userId = memberId,
): Promise<{ prompt: string; sent: Array<Record<string, unknown>> }> {
  fs.rmSync(LAUNCH_LOG, { force: true });
  const sent: Array<Record<string, unknown>> = [];
  await spawnAntigravity(text, { sessionId: id, cwd, projectPath: cwd, coordinationLevel }, {
    userId, setSessionId() {}, send: (frame: Record<string, unknown>) => sent.push(frame),
  });
  assert.ok(fs.existsSync(LAUNCH_LOG), `agy was not started: ${JSON.stringify(sent)}`);
  return { prompt: JSON.parse(fs.readFileSync(LAUNCH_LOG, 'utf8'))[1], sent };
}

/**
 * What the stand-in agy does to a file during the turn: append a text, now or 0.6 s after it exits (`late`), or
 * remove it and put something else there. `exit` is its exit code; it names no file.
 */
type FileChange = [string, string | { symlink?: string; fifo?: boolean; late?: string; exit?: number }];

/** `resume`, with a stand-in agy that makes these changes. */
async function resumeWith(changes: FileChange[], id: string, userId = memberId) {
  const replyPlan = path.join(homedir(), 'reply.json');
  fs.writeFileSync(replyPlan, JSON.stringify(changes));
  try { return await resume(id, undefined, undefined, userId); } finally { fs.rmSync(replyPlan); }
}

const chatText = (sent: Array<Record<string, unknown>>) =>
  sent.filter((frame) => frame.kind === 'stream_delta').map((frame) => frame.content);

const instructionBlocks = (prompt: string): number => prompt.split('<instructions>\n').length - 1;

test('the bubble shows the typed text, whole, when the full file is there', async () => {
  const long = `البداية ${'نص طويل من العضو. '.repeat(500)}النهاية`;
  for (const text of [ASK, long]) {
    const { id } = await conversation([agyStep(0, 'USER_INPUT', { content: wrapRequest(sentPrompt(text)) })], { full: true });
    assert.equal((await history(id)).user?.content, text);
  }
});

test('the bubble shows the typed text when only the cut file is there', async () => {
  const content = wrapRequest(sentPrompt(ASK));
  const { id } = await conversation([agyStep(0, 'USER_INPUT', { content })],
    { full: false, head: content.indexOf('<nassaj_design_skill>') + 100, tail: 400 });
  assert.equal((await history(id)).user?.content, ASK);
});

test('replies, thinking and system results are shown whole', async () => {
  const reply = `أول الرد ${'ر'.repeat(5000)} آخر الرد`;
  const thinking = `start ${'t'.repeat(5000)} end`;
  const report = `report ${'s'.repeat(5000)} done`;
  const { id } = await conversation([
    agyStep(0, 'USER_INPUT', { content: wrapRequest(ASK) }),
    agyStep(1, 'PLANNER_RESPONSE', { content: reply, thinking }),
    agyStep(2, 'SYSTEM_MESSAGE', { content: `<RESULT>\n${report}\n</RESULT>` }),
  ], { full: true });
  const { messages } = await new AntigravitySessionsProvider().fetchHistory(id);
  assert.equal(messages.find((message) => message.kind === 'thinking')?.content, thinking);
  assert.equal(messages.find((message) => message.role === 'assistant' && message.kind === 'text')?.content, reply);
  assert.equal(messages.find((message) => message.kind === 'tool_result')?.content, report);
});

test('a cut first prompt still belongs to the member who typed it', async () => {
  const typed = `${'فقرة طويلة. '.repeat(600)}تم`;
  const { id } = await conversation([agyStep(0, 'USER_INPUT', { content: wrapRequest(sentPrompt(typed)) })], { full: true });
  messageAuthorsDb.recordUserMessage(id, memberId, typed);
  assert.equal((await history(id)).user?.userId, memberId);
});

test('a conversation Nassaj started is not sent the instructions again', async () => {
  const content = wrapRequest(sentPrompt(ASK));
  const opener = content.indexOf('<instructions>');
  const closerToEnd = content.length - content.indexOf('</instructions>');
  const cut = { head: opener - 50, tail: closerToEnd + 200 };
  const lostBoth = { head: opener - 50, tail: closerToEnd - '</instructions>'.length };
  for (const options of [{ full: true, ...cut }, { full: true, ...lostBoth }, { full: false, ...cut }, { full: false, ...lostBoth }]) {
    const { id } = await conversation([agyStep(0, 'USER_INPUT', { content })], options);
    const { prompt } = await resume(id);
    assert.equal(instructionBlocks(prompt), 0, JSON.stringify(options));
    assert.ok(prompt.endsWith('التالي'));
  }
});

test('nothing agy-cli.js really sends, at any coordination level, reaches the bubble', async () => {
  for (const level of COORDINATION_LEVELS) {
    const outside = await conversation([agyStep(0, 'USER_INPUT', { content: wrapRequest('hello') })], { full: true });
    const { prompt } = await resume(outside.id, ASK, level);
    assert.ok(prompt.length > ASK.length && instructionBlocks(prompt) === 1);
    const { id } = await conversation([agyStep(0, 'USER_INPUT', { content: wrapRequest(prompt) })], { full: true });
    assert.equal((await history(id)).user?.content, ASK, level);
  }
});

test('a conversation born outside Nassaj gets the instructions exactly once', async () => {
  for (const full of [true, false]) {
    const first = agyStep(0, 'USER_INPUT', { content: wrapRequest(`${'my own long prompt. '.repeat(500)}end`) });
    const born = await conversation([first], { full });
    const { prompt } = await resume(born.id);
    assert.equal(instructionBlocks(prompt), 1);

    const second = agyStep(1, 'USER_INPUT', { content: wrapRequest(prompt) });
    fs.appendFileSync(born.cutPath, toJsonl([cutStep(second)]));
    if (full) fs.appendFileSync(born.fullPath, toJsonl([second]));
    assert.equal(instructionBlocks((await resume(born.id)).prompt), 0, `full file: ${full}`);
  }
});

test('the reply of a resumed turn reaches the chat whole', async () => {
  const born = await conversation([agyStep(0, 'USER_INPUT', { content: wrapRequest(ASK) })], { full: true });
  const step = agyStep(1, 'PLANNER_RESPONSE', { content: `أول ${'ر'.repeat(4000)} آخر` });
  const { sent } = await resumeWith([[born.cutPath, toJsonl([cutStep(step)])], [born.fullPath, toJsonl([step])]], born.id);
  assert.deepEqual(chatText(sent), [step.content]);
});

test('an outside chat that merely mentions the tag still gets the instructions once', async () => {
  for (const text of ['what does <instructions> do?', 'explain\n<instructions>\nx\n</instructions>']) {
    const { id } = await conversation([agyStep(0, 'USER_INPUT', { content: wrapRequest(text) })], { full: true });
    assert.equal(instructionBlocks((await resume(id)).prompt), 1, text);
  }
});

test('a full file that cannot be read never breaks the history', async () => {
  const step = agyStep(0, 'USER_INPUT', { content: wrapRequest('hello') });
  const { id, fullPath } = await conversation([step], { full: false });
  fs.symlinkSync(fullPath, fullPath);
  const read = await history(id);
  const peek = await peekHistoryRevision(id, memberId);
  assert.equal(read.user?.content, 'hello');
  assert.ok(!peek.readFailed && peek.revision === read.revision);
});

test('a full file that arrives later changes the revision, and peek agrees with fetch', async () => {
  const step = agyStep(0, 'USER_INPUT', { content: wrapRequest(`أول ${'x'.repeat(4000)} آخر`) });
  const { id, fullPath } = await conversation([step], { full: false });
  const before = await history(id);
  const peekBefore = await peekHistoryRevision(id, memberId);
  fs.writeFileSync(fullPath, toJsonl([step]));
  const later = await history(id);
  const peekLater = await peekHistoryRevision(id, memberId);
  assert.notEqual(later.revision, before.revision);
  assert.ok(!peekBefore.readFailed && peekBefore.revision === before.revision);
  assert.ok(!peekLater.readFailed && peekLater.revision === later.revision);
  assert.equal(peekLater.bytes, peekBefore.bytes, 'the size is still that of transcript.jsonl');
  assert.match(before.user?.content ?? '', /<truncated \d+ bytes>/);
  assert.doesNotMatch(later.user?.content ?? '', /<truncated/);
});

test('a brain that holds only the full file stays invisible', async () => {
  const id = '21319999-0000-4000-8000-000000000001';
  const step = agyStep(0, 'USER_INPUT', { content: wrapRequest('deleted conversation') });
  const { cutPath, fullPath } = await writeBrain(brainRoot, id, null, toJsonl([step]));
  const synchronizer = new AntigravitySessionSynchronizer();
  await synchronizer.synchronize();
  await synchronizer.synchronizeFile(fullPath);
  assert.equal(sessionsDb.getSessionById(id), null);

  sessionsDb.createSession(id, 'antigravity', cwd, undefined, undefined, undefined, cutPath);
  participantsDb.recordSpawn(id, memberId);
  const read = await history(id);
  assert.deepEqual([read.messages.length, read.readFailed], [0, true]);
});

/**
 * A turn with a step for each reader of a finished turn: progress, reply and timing. Timing reads only
 * when the transcript was readable before the turn, so only a file swapped during it tests that reader.
 */
const finishedTurn = (label: string): string => toJsonl([
  agyStep(1, 'USER_INPUT', { content: wrapRequest('go') }),
  agyStep(2, 'PLANNER_RESPONSE', { tool_calls: [{ name: 'invoke_subagent', args: { Subagents: JSON.stringify([{ Role: `${label}-ROLE` }]) } }] }),
  agyStep(3, 'PLANNER_RESPONSE', { content: `${label}-REPLY` }),
]);

test('a turn takes nothing from another conversation its transcript was linked to', async () => {
  for (const link of [fs.symlinkSync, fs.linkSync]) {
    const [mine, other] = [await conversation([], { full: false }), await conversation([agyStep(0, 'USER_INPUT', { content: 'x' })], { full: false })];
    fs.rmSync(mine.cutPath);
    link(other.cutPath, mine.cutPath);
    const { sent } = await resumeWith([[other.cutPath, finishedTurn('OTHER')]], mine.id);
    const done = sent.find((frame) => frame.kind === 'complete');
    assert.deepEqual([JSON.stringify(sent).includes('OTHER-'), done?.exitCode, done?.responseTurnMetric], [false, 0, undefined], link.name);
  }
});

test('a turn takes nothing from a conversation its transcript is linked to while it runs', async () => {
  const [mine, other] = [await conversation([agyStep(0, 'USER_INPUT', { content: 'x' })], { full: false }), await conversation([], { full: false })];
  fs.writeFileSync(other.cutPath, finishedTurn('OTHER'));
  const { sent } = await resumeWith([[mine.cutPath, { symlink: other.cutPath }]], mine.id);
  const done = sent.find((frame) => frame.kind === 'complete');
  assert.deepEqual([JSON.stringify(sent).includes('OTHER-'), done?.exitCode, done?.responseTurnMetric], [false, 0, undefined]);
});

/** Runs `turn` and says whether anything waited on the FIFO at `file`; lets a waiting reader go, so a failure cannot hang. */
async function waitsOnFifo(file: string, turn: () => Promise<{ sent: Array<Record<string, unknown>> }>) {
  let waited = false;
  const release = setInterval(() => {
    if (!fs.lstatSync(file).isFIFO()) return;
    try {
      fs.closeSync(fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK));
      waited = true;
    } catch { /* ENXIO: nobody waits */ }
  }, 100);
  try {
    const { sent } = await turn();
    return [waited, sent.find((frame) => frame.kind === 'complete')?.exitCode];
  } finally { clearInterval(release); }
}

test('a FIFO in place of the transcript, before or during the turn, does not hold it', { timeout: 30_000 }, async () => {
  const before = await conversation([], { full: false });
  fs.rmSync(before.cutPath);
  execFileSync('mkfifo', [before.cutPath]);
  assert.deepEqual(await waitsOnFifo(before.cutPath, () => resumeWith([], before.id)), [false, 0]);
  const during = await conversation([agyStep(0, 'USER_INPUT', { content: 'x' })], { full: false });
  assert.deepEqual(await waitsOnFifo(during.cutPath, () => resumeWith([[during.cutPath, { fifo: true }]], during.id)), [false, 0]);
});

test('a member whose brain folder is a link (shared brain) gets reply, progress and timing', async () => {
  const guest = Number(userDb.createUser('agy-guest', 'hash', 'user').id);
  const linked = getAgyBrainDir(guest);
  fs.rmSync(linked, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(linked), { recursive: true });
  fs.symlinkSync(brainRoot, linked);
  const born = await conversation([agyStep(0, 'USER_INPUT', { content: wrapRequest(ASK) })], { full: false });
  const { sent } = await resumeWith([[born.cutPath, finishedTurn('OWN')]], born.id, guest);
  assert.deepEqual(chatText(sent), ['OWN-REPLY']);
  assert.ok(JSON.stringify(sent.filter((frame) => frame.kind === 'status')).includes('OWN-ROLE'));
  assert.ok(sent.find((frame) => frame.kind === 'complete')?.responseTurnMetric);
});

test('a damaged line in the transcript does not break the end of the turn', async () => {
  const born = await conversation([agyStep(0, 'USER_INPUT', { content: wrapRequest(ASK) })], { full: false });
  const { sent } = await resumeWith([[born.cutPath, `null\n${finishedTurn('OWN')}`]], born.id);
  assert.deepEqual([chatText(sent), sent.find((frame) => frame.kind === 'complete')?.exitCode], [['OWN-REPLY'], 0]);
});

test('a transcript refused only before the turn gives this turn\'s reply and progress, not the old ones', async () => {
  const invoke = (index: number, role: string) => agyStep(index, 'PLANNER_RESPONSE',
    { tool_calls: [{ name: 'invoke_subagent', args: { Subagents: JSON.stringify([{ Role: role }]) } }] });
  const reply = (index: number, content: string) => agyStep(index, 'PLANNER_RESPONSE', { content });
  const ask = (index: number, asked: object = {}) => agyStep(index, 'USER_INPUT', { content: wrapRequest('go'), ...asked });
  const now = { created_at: '2100-01-01T00:00:00Z' };
  const old = [ask(0), invoke(1, 'OLD-ROLE'), reply(2, 'OLD-ONE'), ask(3), reply(4, 'OLD-TWO')];
  const turns: Array<[AgyRecord[], string]> = [
    [[ask(5, now), invoke(6, 'NEW-ROLE'), reply(7, 'NEW')], 'NEW'],
    // With two inputs in one turn only what follows the last is certainly new.
    [[ask(5, now), reply(6, 'EARLY'), ask(7, now), invoke(8, 'NEW-ROLE'), reply(9, 'LATE')], 'LATE'],
  ];
  for (const [steps, expected] of turns) {
    const born = await conversation(old, { full: false });
    const extra = `${born.cutPath}.extra`;
    fs.linkSync(born.cutPath, extra);
    const { sent } = await resumeWith([[extra, {}], [born.cutPath, toJsonl(steps)]], born.id);
    assert.deepEqual(chatText(sent), [expected]);
    const roles = JSON.stringify(sent.filter((frame) => frame.kind === 'status'));
    assert.deepEqual([roles.includes('OLD-ROLE'), roles.includes('NEW-ROLE')], [false, true]);
  }
});

/** A conversation with one finished turn whose transcript has a second link, so the read before the next turn is refused. */
async function refusedConversation() {
  const born = await conversation([
    agyStep(0, 'USER_INPUT', { content: wrapRequest(ASK) }),
    agyStep(1, 'PLANNER_RESPONSE', { content: 'OLD', tool_calls: [{ name: 'invoke_subagent', args: { Role: '"OLD-ROLE"' } }] }),
  ], { full: false });
  const extra = `${born.cutPath}.extra`;
  fs.linkSync(born.cutPath, extra);
  return { ...born, extra };
}

/** This turn's prompt and reply, recorded now. */
const freshTurn = (content: string): string => toJsonl([agyStep(2, 'USER_INPUT', { content: wrapRequest('go') }), agyStep(3, 'PLANNER_RESPONSE', { content })]
  .map((step) => ({ ...step, created_at: new Date().toISOString() })));

test('after a refused first read, a prompt recorded late still gives this turn\'s reply, not the old one', async () => {
  const { id, cutPath, extra } = await refusedConversation();
  const { sent } = await resumeWith([[extra, {}], [cutPath, { late: freshTurn('NEW') }]], id);
  assert.deepEqual(chatText(sent), ['NEW']);
});

test('after a refused first read, an agy that fails before it records the prompt gives the error and no old reply', async () => {
  for (const readableAgain of [true, false]) {
    const { id, extra } = await refusedConversation();
    const { sent } = await resumeWith([...(readableAgain ? [[extra, {}] as FileChange] : []), ['', { exit: 3 }]], id);
    assert.deepEqual([chatText(sent), sent.some((frame) => frame.kind === 'error')], [[], true]);
    assert.ok(!JSON.stringify(sent).includes('OLD'), JSON.stringify(sent));
    assert.equal(sent.find((frame) => frame.kind === 'complete')?.exitCode, 3);
  }
});

test('a step whose type is not a name costs neither the reply nor the end of the turn', async () => {
  const odd = '{"step_index":6,"type":{"toString":1}}\n';
  const readable = await conversation([agyStep(0, 'USER_INPUT', { content: wrapRequest(ASK) })], { full: false });
  const refused = await refusedConversation();
  for (const { id, cutPath, extra } of [{ ...readable, extra: null }, refused]) {
    const { sent } = await resumeWith([...(extra ? [[extra, {}] as FileChange] : []), [cutPath, odd + freshTurn('NEW')]], id);
    assert.deepEqual([chatText(sent), sent.find((frame) => frame.kind === 'complete')?.exitCode], [['NEW'], 0]);
    assert.ok((await history(id)).messages.some((message) => message.content === 'NEW'), 'and the history opens');
  }
});

test('tool arguments of any shape cost neither the reply, the end of the turn nor the history', async () => {
  const odd = { toString: 1 };
  const calls = [
    { name: 'manage_subagents', args: { Action: '"kill"', ConversationIds: JSON.stringify([odd]) } },
    { name: 'manage_subagents', args: { Action: odd, ConversationIds: [odd, null, 7] } },
    ...[odd, null, 7, [odd], JSON.stringify(odd)].map((value) => ({ name: 'invoke_subagent', args: { Role: value, TypeName: value, Prompt: value } })),
    ...[odd, [odd, null, 7], JSON.stringify([{ Role: odd, TypeName: odd }, null])].map((Subagents) => ({ name: 'invoke_subagent', args: { Subagents } })),
    { name: odd, args: odd }, { name: 'invoke_subagent', args: null }, null, 7,
  ];
  for (const call of calls) {
    const { id, cutPath, extra } = await refusedConversation();
    const line = toJsonl([agyStep(2, 'PLANNER_RESPONSE', { tool_calls: [call] })]);
    const { sent } = await resumeWith([[extra, {}], [cutPath, line + freshTurn('NEW').replaceAll('"step_index":3', '"step_index":4').replaceAll('"step_index":2', '"step_index":3')]], id);
    assert.deepEqual([chatText(sent), sent.find((frame) => frame.kind === 'complete')?.exitCode], [['NEW'], 0], JSON.stringify(call));
    assert.deepEqual((await history(id)).messages.filter((message) => message.kind === 'text').map((message) => message.content), [ASK, 'OLD', 'go', 'NEW'], JSON.stringify(call));
  }
});

test('a conversation without a transcript before the turn gives every reply in it', async () => {
  const born = await conversation([], { full: false });
  fs.rmSync(born.cutPath);
  const steps = [0, 2].flatMap((index) => [agyStep(index, 'USER_INPUT', { content: 'x' }), agyStep(index + 1, 'PLANNER_RESPONSE', { content: `R${index}` })]);
  const { sent } = await resumeWith([[born.cutPath, toJsonl(steps)]], born.id);
  assert.deepEqual(chatText(sent), ['R0\n\nR2']);
});
