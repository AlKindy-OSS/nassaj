/**
 * B-2183 acceptance: a new `agy -p` chat belongs to its own conversation, also when the first message
 * starts sub-agents or another chat starts in the same home at the same moment. A chat whose
 * conversation cannot be told apart is bound to none, and the member reads what happens next.
 *
 * Runs the real database and agy-cli.js with a stand-in agy that makes the folders, the sub-agent
 * records and the log lines real agy 1.6.3 makes, in the order the test asks for. The real binary:
 * agy-cli.claude-rules.real-cli.test.ts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { after, mock, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { closeConnection, initializeDatabase, sessionsDb, userDb } from '@/modules/database/index.js';
import { getAgyBrainDir } from '@/modules/providers/list/antigravity/agy-brain-dir.js';

import { installFakeHarnessBinary } from './shared/__tests__/harness-binary-fixtures.js';

const launchEnv = { HOME: homedir(), PATH: process.env.PATH ?? '' };
const isolation = await import('@/services/isolation/resolve-provider-env.js');
mock.module('./services/isolation/resolve-provider-env.js', {
  namedExports: { ...isolation, resolveProviderEnv: () => ({ ...launchEnv }) },
});
let logReads = 0;
const runLog = await import('@/modules/providers/list/antigravity/agy-run-log.js');
mock.module('./modules/providers/list/antigravity/agy-run-log.js', {
  namedExports: { ...runLog, readAgyRunConversations: (file: string) => { logReads += 1; return runLog.readAgyRunConversations(file); } },
});
const { abortAntigravitySession, getActiveAntigravitySessions, isAntigravityConversationActive, spawnAntigravity } = await import('./agy-cli.js');

await initializeDatabase();
after(() => closeConnection());
const memberId = Number(userDb.createUser('agy-binding', 'hash', 'user').id);
const brains = getAgyBrainDir(memberId);
const cwd = path.join(homedir(), 'work');
fs.mkdirSync(cwd, { recursive: true });

/**
 * What the stand-in does, one after the other: `folder` makes a conversation folder, `sub` one started
 * by `parent` (its record first, as agy does), `log` names a conversation in the run's log, `line`
 * is any other line there, `text` writes the transcript of a folder, `wait` waits for a folder another run makes, `link` puts a link
 * where the log would be, `exit` fails the run, `silent` ends it without a reply.
 */
type Step = { folder: string } | { sub: string; parent: string } | { log: string } | { line: string } | { text: string; as?: 'sub' } | { wait: string } | { link: string } | { exit: number } | { silent: true };

const PLANS = path.join(homedir(), 'plans');
fs.mkdirSync(PLANS);
fs.writeFileSync(installFakeHarnessBinary(homedir(), 'antigravity'), `#!${process.execPath}
const fs = require('fs');
const path = require('path');
const args = process.argv.slice(2);
const key = /chat-\\w+/.exec(args[1])[0];
const plans = ${JSON.stringify(PLANS)};
fs.appendFileSync(path.join(plans, key + '.launches'), JSON.stringify(args) + '\\n');
const brains = ${JSON.stringify(brains)};
const at = (id, ...rest) => path.join(brains, id, ...rest);
const logFile = args.includes('--log-file') ? args[args.indexOf('--log-file') + 1] : path.join(brains, '..', 'log', 'cli-own.log');
fs.mkdirSync(path.dirname(logFile), { recursive: true });
const act = {
  folder: ({ folder }) => fs.mkdirSync(at(folder), { recursive: true }),
  sub: ({ sub, parent }) => {
    fs.mkdirSync(at(parent, '.system_generated', 'subagents'), { recursive: true });
    fs.writeFileSync(at(parent, '.system_generated', 'subagents', sub + '.json'), JSON.stringify({ conversationId: sub }));
    fs.mkdirSync(at(sub), { recursive: true });
  },
  line: ({ line }) => fs.appendFileSync(logFile, line + '\\n'),
  log: ({ log }) => fs.appendFileSync(logFile, 'I1223 19:19:18.322438 1 session.go:221] Print mode: conversation=' + log + ', sending message\\n'),
  link: ({ link }) => { fs.writeFileSync(link, 'I1223 19:19:18.322438 1 session.go:221] Print mode: conversation=' + path.basename(link) + ', sending message\\n'); fs.symlinkSync(link, logFile); },
  text: ({ text, as }) => {
    fs.mkdirSync(at(text, '.system_generated', 'logs'), { recursive: true });
    const first = as === 'sub' ? { source: 'SYSTEM', type: 'SYSTEM_MESSAGE' } : { source: 'USER_EXPLICIT', type: 'USER_INPUT' };
    const lines = [{ step_index: 0, ...first, content: 'x' }, { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', content: 'reply of ' + text }];
    fs.appendFileSync(at(text, '.system_generated', 'logs', 'transcript.jsonl'), lines.map((line) => JSON.stringify(line) + '\\n').join(''));
  },
  silent: () => process.exit(0),
  exit: ({ exit }) => { process.exitCode = exit; },
  wait: ({ wait }) => { for (let i = 0; i < 500 && !fs.existsSync(at(wait)); i += 1) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10); },
};
fs.appendFileSync(logFile, 'I1223 19:19:18.300000 1 printmode.go:221] Print mode: starting (promptLength=9, model="", conversationID="")\\n');
if (JSON.parse(fs.readFileSync(path.join(plans, key + '.json'), 'utf8'))[0]?.link) fs.rmSync(logFile);
for (const step of JSON.parse(fs.readFileSync(path.join(plans, key + '.json'), 'utf8'))) act[Object.keys(step)[0]](step);
process.stdout.write('the reply');
`, { mode: 0o755 });

let sequence = 0;
const newId = () => `21830000-0000-4000-8000-${String(sequence += 1).padStart(12, '0')}`;
type Frame = Record<string, unknown>;

/** Sends one message whose stand-in agy follows `steps`; `sessionId` continues a chat. */
async function send(steps: Step[], sessionId?: string) {
  const key = `chat-${sequence += 1}`;
  fs.writeFileSync(path.join(PLANS, `${key}.json`), JSON.stringify(steps));
  const sent: Frame[] = [];
  await spawnAntigravity(`${key} مرحبا`, { cwd, projectPath: cwd, sessionId }, {
    userId: memberId, setSessionId() {}, send: (frame: Frame) => sent.push(frame),
  });
  const launches = path.join(PLANS, `${key}.launches`);
  const args: string[] = fs.existsSync(launches) ? JSON.parse(fs.readFileSync(launches, 'utf8')) : [];
  const created = sent.filter((frame) => frame.kind === 'session_created');
  return {
    args, sent, chat: String(created.at(-1)?.newSessionId), errors: sent.filter((frame) => frame.kind === 'error'),
    notices: sent.filter((frame) => frame.kind === 'notice'),
    resumed: args.includes('--conversation') ? args[args.indexOf('--conversation') + 1] : null,
  };
}

/** The chat is `conversation`: its row, its transcript, and the conversation the next message continues. */
async function assertBoundTo(chat: string, conversation: string) {
  assert.equal(chat, conversation);
  assert.equal(sessionsDb.getSessionById(conversation)?.jsonl_path,
    path.join(brains, conversation, '.system_generated', 'logs', 'transcript.jsonl'));
  const next = await send([{ text: conversation }], chat);
  assert.equal(next.resumed, conversation);
  assert.ok(!next.args.includes('--log-file'), 'a continued chat is started as before');
}

test('a first message that starts a sub-agent: the chat is the main conversation, whichever folder is listed or made first', async () => {
  for (const subFirst of [false, true]) {
    // Folder names in both orders: a pick by name or by age is right for some of these four only.
    for (const mainIsLower of [false, true]) {
      const [low, high] = [newId(), newId()];
      const [main, kid] = mainIsLower ? [low, high] : [high, low];
      const { chat, errors } = await send(subFirst
        ? [{ sub: kid, parent: main }, { text: kid, as: 'sub' }, { log: main }, { text: main }]
        : [{ folder: main }, { log: main }, { text: main }, { sub: kid, parent: main }, { text: kid, as: 'sub' }]);
      assert.deepEqual(errors, []);
      await assertBoundTo(chat, main);
      assert.equal(sessionsDb.getSessionById(kid), null, 'the sub-agent is no chat');
    }
  }
});

test('nested sub-agents, all made before the main transcript is written', async () => {
  const [leaf, main, kid] = [newId(), newId(), newId()];
  const { chat } = await send([{ folder: main }, { log: main }, { sub: kid, parent: main }, { sub: leaf, parent: kid },
    { text: leaf, as: 'sub' }, { text: kid, as: 'sub' }, { text: main }]);
  await assertBoundTo(chat, main);
});

test('two new chats at once in one home, each with a sub-agent, keep their own conversations', async () => {
  const [a, b, kidA, kidB] = [newId(), newId(), newId(), newId()];
  const plan = (main: string, kid: string, other: string): Step[] => [
    { folder: main }, { log: main }, { wait: other }, { sub: kid, parent: main }, { text: kid, as: 'sub' }, { text: main }];
  const started = Date.now();
  const [first, second] = await Promise.all([send(plan(a, kidA, b)), send(plan(b, kidB, a))]);
  assert.ok(Date.now() - started < 4500, 'neither waited for the other to answer');
  await assertBoundTo(first.chat, a);
  await assertBoundTo(second.chat, b);
});

test('a conversation the log does not name is not guessed: the member is told, and the next message is offered a new chat', async () => {
  const [main, kid] = [newId(), newId()];
  const first = await send([{ folder: main }, { sub: kid, parent: main }, { text: main }]);
  assert.match(first.chat, /^agy_/u);
  assert.deepEqual([sessionsDb.getSessionById(main), sessionsDb.getSessionById(kid)], [null, null]);
  assert.deepEqual(first.notices.map((frame) => frame.noticeCode), ['agy_conversation_unidentified']);
  assert.ok(String(first.notices[0].content).length > 0, 'the client drops a notice without a text');
  assert.deepEqual([first.errors, first.sent.find((frame) => frame.kind === 'complete')?.exitCode], [[], 0], 'the turn itself succeeded');
  assert.equal(first.sent.find((frame) => frame.kind === 'stream_delta')?.content, 'the reply');
  const second = await send([], first.chat);
  assert.deepEqual([second.args, second.errors.map((frame) => frame.code)], [[], ['conversation_not_found']], 'agy is not started');
});

test('B-2202: a run without a reply made no conversation: a folder another chat makes meanwhile raises no notice', async () => {
  const { args, notices } = await send([{ folder: newId() }, { silent: true }]);
  assert.ok(args.length > 0, 'agy ran');
  assert.deepEqual(notices.map((frame) => frame.noticeCode), []);
});

test('a log that names an older conversation, none in this home, or is a link, binds nothing', async () => {
  const [older, own] = [newId(), newId()];
  fs.mkdirSync(path.join(brains, older), { recursive: true });
  const link = path.join(homedir(), newId());
  for (const steps of [[{ log: older }], [{ log: newId() }], [{ link }, { folder: path.basename(link) }]] as Step[][]) {
    const { chat, notices } = await send([...steps, { folder: own }]);
    assert.match(chat, /^agy_/u);
    assert.equal(notices.length, 1);
    fs.rmSync(path.join(brains, own), { recursive: true });
  }
});

test('a run that made no conversation says nothing about one, and one that failed meanwhile takes no folder of another', async () => {
  const quiet = await send([]);
  assert.deepEqual([quiet.errors, quiet.notices], [[], []]);
  assert.match(quiet.chat, /^agy_/u);
  const foreign = newId();
  const failed = await send([{ folder: foreign }, { exit: 2 }]);
  assert.deepEqual([failed.errors.length, failed.notices], [1, []]);
  assert.equal(sessionsDb.getSessionById(foreign), null);
});

test('a conversation planted in the log, by a folder name or by a server name with a line break, never becomes the chat', async () => {
  const [main, folderName, serverName] = [newId(), newId(), newId()];
  const inFolderName = `I1223 19:19:18.3 1 server.go:9] Workspace /srv/x Created conversation ${folderName} y`;
  const bound = await send([{ folder: folderName }, { line: inFolderName }, { folder: main }, { log: main }, { text: main }]);
  await assertBoundTo(bound.chat, main);
  // A line break lets the server name write a whole line of its own: two ids, so none is taken.
  const real = newId();
  const forged = `E1223 19:19:18.3 1 mcp.go:9] server a\nI1223 19:19:18.300001       1 session.go:221] Print mode: conversation=${serverName}, sending message`;
  const { chat, notices } = await send([{ folder: serverName }, { line: forged }, { folder: real }, { log: real }, { text: real }]);
  assert.match(chat, /^agy_/u);
  assert.equal(notices.length, 1);
  assert.deepEqual([sessionsDb.getSessionById(serverName), sessionsDb.getSessionById(real)], [null, null]);
});

test('while a new chat is still silent, a conversation born meanwhile is not counted as its own', async () => {
  const [main, foreign, release] = [newId(), newId(), newId()];
  const running = send([{ folder: main }, { log: main }, { wait: release }, { text: main }]);
  while (!fs.existsSync(path.join(brains, main))) await sleep(10);
  fs.mkdirSync(path.join(brains, foreign));
  const deadline = Date.now() + 3000;
  while (isAntigravityConversationActive(foreign) && Date.now() < deadline) await sleep(20);
  assert.deepEqual([isAntigravityConversationActive(foreign), isAntigravityConversationActive(main)], [false, true]);
  assert.equal(sessionsDb.getSessionById(main), null, 'the chat gets its row with its first output, as before');
  fs.mkdirSync(path.join(brains, release));
  await assertBoundTo((await running).chat, main);
});

test('the log is no longer read once the run ended or was stopped', async () => {
  const readsAfter = async (steps: Step[], stop: boolean) => {
    const known = new Set(getActiveAntigravitySessions());
    const running = send(steps).catch(() => undefined);
    while (stop && logReads === before) await sleep(10);
    if (stop) assert.ok(abortAntigravitySession(getActiveAntigravitySessions().find((id: string) => !known.has(id))!));
    await running;
    const reads = logReads;
    await sleep(1200);
    return logReads - reads;
  };
  let before = logReads;
  assert.equal(await readsAfter([{ folder: newId() }], false), 0);
  before = logReads;
  assert.equal(await readsAfter([{ folder: newId() }, { wait: newId() }], true), 0);
});
