/**
 * B-2322 (owner 2026-12-31, continued 2027-01-01), last part: a reply another session started reaches its
 * spend limit after a person joined it. Everyone watching is told once, the reply really ends, and the
 * person's next message starts an ordinary turn on his own account, without that limit.
 *
 * The path is the production one, wired as server/index.js wires it: relay intake, dispatcher and turn
 * runner, the chat socket handler (join, view, send), permission gateway, credential gate, queryClaudeSDK.
 * Stand-in: the CLI behind the SDK. It does what CLI 2.1.325 does at --max-budget-usd (read from its
 * bundle): it ends the turn with `error_max_budget_usd`, stops its background agents, answers every later
 * message with the same error, and exits only once its input closed, ending the background shells then.
 */
import { removeSandbox, sandboxRoot } from '@/modules/providers/tests/helpers/hermetic-sandbox.js';
import './shared/__tests__/stub-harness-binaries.js';

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test, { after, afterEach, before, beforeEach, mock } from 'node:test';

type Frame = Record<string, any>;
type Launch = {
  configDir: string; options: Record<string, any>; prompt: string; synthetic: boolean;
  /** Bodies of the messages the CLI took after the first one. */
  taken: string[];
  inputClosed: boolean; exited: boolean;
  /** What became of the background shell, if the reply started one. */
  shell: 'none' | 'running' | 'stopped';
  spendTo: (usd: number) => void;
  /** Ends the turn normally, with this running total. */
  answer: (usd: number) => void;
};
const launches: Launch[] = [];
/** The background shell the next woken reply starts. */
let startsShell = false;

const transcriptIn = (configDir: string, cwd: string, id: string) => path.join(configDir, 'projects', cwd.replace(/[^A-Za-z0-9]/gu, '-'), `${id}.jsonl`);
const append = (file: string, line: object) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.appendFileSync(file, `${JSON.stringify(line)}\n`); };

async function* cli(arg: { prompt: AsyncIterable<any>; options: Record<string, any> }, stopped: Promise<void>) {
  const { options } = arg;
  const configDir = options.env.CLAUDE_CONFIG_DIR as string;
  const sessionId = (options.resume ?? options.sessionId ?? randomUUID()) as string;
  const file = transcriptIn(configDir, options.cwd, sessionId);
  const input = arg.prompt[Symbol.asyncIterator]();
  const { value: first } = await input.next();
  const queue: object[] = [];
  let wake = () => {};
  const say = (message: object) => { queue.push(message); wake(); };
  const usage = { input_tokens: 1, output_tokens: 1 };
  const overBudget = () => say({ type: 'result', subtype: 'error_max_budget_usd', session_id: sessionId, is_error: true,
    errors: [`Reached maximum budget ($${options.maxBudgetUsd})`], total_cost_usd: spent, usage });
  let spent = 0.4;
  let isOver = false;
  let isDone = false;
  const launch: Launch = { configDir, options, prompt: String(first.message.content), synthetic: first.isSynthetic === true,
    taken: [], inputClosed: false, exited: false, shell: 'none',
    spendTo: (usd) => { spent = usd; if (options.maxBudgetUsd !== undefined && usd >= options.maxBudgetUsd) { isOver = true; overBudget(); } },
    answer: (usd) => { spent = usd; say({ type: 'result', subtype: 'success', session_id: sessionId, is_error: false, result: 'done', total_cost_usd: usd, usage }); } };
  launches.push(launch);
  const record = (message: Frame) => {
    const source = message.isSynthetic ? { isMeta: true, isSynthetic: true, message: { role: 'user', content: NON_USER_SOURCE_PREFIX + String(message.message.content) } }
      : { message: message.message };
    append(file, { ...fixture.syntheticUserLine, isMeta: undefined, ...source, uuid: message.uuid ?? randomUUID(), sessionId, cwd: options.cwd });
  };
  record(first);
  const end = (shell: Launch['shell']) => { if (launch.shell === 'running') launch.shell = shell; isDone = true; wake(); };
  void (async () => {
    for (;;) {
      const next = await input.next();
      if (next.done) { launch.inputClosed = true; end('stopped'); return; }
      launch.taken.push(String(next.value.message.content));
      record(next.value);
      if (isOver) overBudget();
    }
  })();
  void stopped.then(() => end('stopped'));
  yield { type: 'system', subtype: 'init', session_id: sessionId, claude_code_version: '2.1.355' };
  if (startsShell && launch.synthetic) {
    launch.shell = 'running';
    yield { type: 'system', subtype: 'task_started', session_id: sessionId, task_id: 'sh-1', tool_use_id: 'tu-1',
      task_type: 'local_bash', description: 'npm test', is_backgrounded: true };
  }
  yield { type: 'assistant', session_id: sessionId, parent_tool_use_id: null,
    message: { id: `msg_${launches.length}`, role: 'assistant', model: 'claude-opus-4-8', content: [{ type: 'text', text: 'working' }] } };
  if (!launch.synthetic) launch.answer(0.4);
  while (!isDone || queue.length > 0) {
    if (queue.length > 0) { yield queue.shift()!; continue; }
    await new Promise<void>((resolve) => { wake = resolve; if (queue.length > 0 || isDone) resolve(); });
  }
  launch.exited = true;
}

mock.module('@anthropic-ai/claude-agent-sdk', { namedExports: {
  query: (arg: never) => {
    let interrupt = () => {};
    const stream = cli(arg, new Promise<void>((resolve) => { interrupt = resolve; }));
    return { [Symbol.asyncIterator]: () => stream, interrupt: async () => { interrupt(); },
      supportedCommands: async () => [], supportedModels: async () => [] };
  },
  createSdkMcpServer: () => ({}), tool: () => ({}),
} });

const fixture = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'modules/peer-relay/__fixtures__/peer-relay.real.json'), 'utf8'));
const { appConfigDb, getConnection, initializeDatabase, messageCoordinationDb, participantsDb, peerMessagesDb, projectMembersDb, projectsDb, sessionsDb, userDb } = await import('@/modules/database/index.js');
const { NON_USER_SOURCE_PREFIX } = await import('./modules/peer-relay/peer-wire.js');
const { enqueuePeerMessage } = await import('./modules/peer-relay/peer-relay.service.js');
const relay = await import('./modules/peer-relay/index.js');
const { resetPeerParkForTests } = await import('./modules/peer-relay/peer-park.js');
const { admitPeerSteer } = await import('./modules/peer-relay/peer-steer.js');
const { setSteerConsent } = await import('./modules/session-steer/index.js');
const sdk = (await import('./claude-sdk.js')) as unknown as Record<string, any>;
const chat = await import('@/modules/websocket/services/chat-websocket.service.js');
const { WebSocketWriter } = await import('@/modules/websocket/services/websocket-writer.service.js');
const { authorizeRuntimeProviderExecution } = await import('@/modules/execution-permissions/runtime-gateway.js');
const { configureClaudeResumeBridge, configureClaudeSharedTurnAuthority } = await import('@/modules/providers/index.js');
const { admitCredentialTurn } = await import('./services/isolation/credential-gate.js');
const { userConfigDir } = await import('./services/isolation/provision-user-dirs.js');

const LIMIT_USD = 2.5;
let owner = 0;
let sender = 0;
let third = 0;
let repo = '';
let theirs = '';
let mine = '';
let runtime: ReturnType<typeof relay.createPeerRelayRuntime>;

const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
const treeOf = (userId: number) => userConfigDir(userId, '.claude') as string;
const row = (id: string) => peerMessagesDb.get(id)!;
const sleep = (ms: number) => new Promise((resolve) => { setTimeout(resolve, ms); });
async function until(what: string, holds: () => unknown, ms = 4000): Promise<void> {
  const last = Date.now() + ms;
  while (!holds()) { assert.ok(Date.now() < last, `not in time: ${what}`); await sleep(10); }
}

const off = () => false;
const chatDependencies = {
  getSessionProvider: (sessionId: string | null) => (sessionId ? sessionsDb.getSessionById(sessionId)?.provider ?? null : null),
  authorizeProviderExecution: authorizeRuntimeProviderExecution, admitCredentialTurn,
  queryClaudeSDK: sdk.queryClaudeSDK, getActiveClaudeSDKSessions: sdk.getActiveClaudeSDKSessions,
  isClaudeSDKSessionActive: sdk.isClaudeSDKSessionActive, attachClaudeSDKSession: sdk.attachClaudeSDKSession,
  getPendingApprovalsForSession: () => [], acquireWriterLease: async () => ({ release: () => undefined }),
  isCodexSessionActive: off, isAntigravitySessionActive: off, isOpenCodeSessionActive: off, isKimiSessionActive: off, isGlmSessionActive: off,
  reconnectSessionWriter: off,
  releasePeerDeliveries: (sessionId: string, principal: unknown, startedAt: number) => { relay.releaseParkedPeerRowsForTurn(sessionId, principal, startedAt); },
};

/** A member with the conversation open in his browser: what he sees, and what he types there. */
async function viewer(userId: number) {
  const seen: Frame[] = [];
  const listeners: Record<string, Array<(arg: unknown) => void>> = {};
  const on = (event: string, cb: (arg: unknown) => void) => { (listeners[event] ||= []).push(cb); };
  const socket = { readyState: 1, userId, on, once: on, off: () => undefined, send: (data: string) => { seen.push(JSON.parse(data)); } };
  const type = (message: object) => { for (const cb of listeners.message ?? []) cb(JSON.stringify(message)); };
  chat.handleChatConnection(socket as never, { user: { id: userId, role: 'user', authenticationKind: 'session', authorizationGeneration: 1 } } as never,
    chatDependencies as never);
  type({ type: 'check-session-status', sessionId: theirs, provider: 'claude' });
  await until('the browser is connected to the conversation', () => seen.some((frame) => frame.type === 'session-status'));
  await sleep(50);
  seen.length = 0; // what the previous reply left in the replay buffer
  const turn = () => seen.filter((frame) => frame.type === 'steer-turn-state').at(-1);
  return {
    seen, turn,
    notices: () => seen.filter((frame) => frame.kind === 'notice'),
    /** The browser stops showing a running reply on its end. */
    sawTheEnd: () => seen.some((frame) => frame.kind === 'complete' && frame.sessionId === theirs),
    statusOf: (clientMsgId: string) => seen.filter((frame) => frame.clientMsgId === clientMsgId && String(frame.type).startsWith('steer-')).at(-1)?.deliveryStatus,
    /** Writes into the running reply, as the composer does. */
    join: async (text: string): Promise<{ id: string; answer: Frame }> => {
      const id = `steer-${randomUUID()}`;
      type({ type: 'session-steer', sessionId: theirs, turnId: turn()!.turnId, clientMsgId: id, text, autoSteer: true });
      const answer = () => seen.find((frame) => frame.type === 'session-steer-result' && frame.clientMsgId === id);
      await until('the answer to a message written into the reply', answer);
      return { id, answer: answer()! };
    },
    /** An ordinary message, as the composer sends it once no reply runs. */
    send: (command: string) => type({ type: 'claude-command', command, sessionId: theirs,
      options: { cwd: repo, projectPath: repo, sessionId: theirs, permissionMode: 'default', clientMsgId: randomUUID() } }),
  };
}

function link(userId: number): void {
  const file = path.join(treeOf(userId), '.credentials.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ claudeAiOauth: { accessToken: 'made-up', refreshToken: 'made-up',
    expiresAt: Date.now() + 3_600_000, refreshTokenExpiresAt: Date.now() + 86_400_000, scopes: ['user:inference'] } }));
}

/** A conversation `userId` started, recorded as nassaj records it. */
async function conversation(userId: number): Promise<string> {
  await chat.dispatchProviderCommand('claude-command', { type: 'claude-command', command: 'hello',
    options: { cwd: repo, projectPath: repo, permissionMode: 'default', clientMsgId: randomUUID() } } as never,
  new WebSocketWriter({ readyState: 1, send() {} } as never, userId), chatDependencies as never, userId,
  Object.freeze({ id: userId, role: 'user', authenticationKind: 'session', authorizationGeneration: 1 }) as never);
  const dir = path.join(treeOf(userId), 'projects');
  const file = fs.globSync('*/*.jsonl', { cwd: dir }).map((name) => path.join(dir, name)).at(0)!;
  const id = path.basename(file, '.jsonl');
  sessionsDb.createSession(id, 'claude', repo, `session of ${userId}`, undefined, undefined, file);
  participantsDb.recordSpawn(id, userId, { provider: 'claude', projectPath: repo });
  return id;
}

/** My session writes to his. */
function writeToHis(message: string): string {
  const run = relay.createPeerRunState({ activeMemberCount: 3, userId: sender, sessionId: mine, permissionMode: 'bypassPermissions' });
  return enqueuePeerMessage({ run, senderSessionId: mine, senderAgentId: null, targetSessionId: theirs, message, summary: null, hop: 1, notifyWhenIdle: false }).id!;
}

/** My session writes to his; its idle conversation wakes up with a reply on my account. */
async function wake(message = 'please look') {
  const id = writeToHis(message);
  const settled = runtime.tick();
  await until('the woken reply runs', () => sdk.findClaudePeerSteerTarget(theirs) && launches.length > 0);
  return { id, settled, reply: launches.at(-1)! };
}

before(async () => {
  process.env.PROJECT_MEMBERSHIP_ENFORCE = '1';
  process.env.SESSION_REGISTRY_claude = '1'; // the replay buffer, as in production
  process.env.CLAUDE_SDK_INPUT_CLOSE_GRACE_MS = '20';
  await initializeDatabase();
  [owner, sender, third] = ['theirs', 'mine', 'third'].map((name) => (userDb.createUser(name, 'hash', 'user') as { id: number }).id) as [number, number, number];
  repo = fs.realpathSync(fs.mkdtempSync(path.join(sandboxRoot, 'repo-')));
  git('init', '-q', '-b', 'main');
  git('-c', 'user.name=t', '-c', 'user.email=t@example.test', 'commit', '-q', '--allow-empty', '-m', 'chore: base');
  const projectId = projectsDb.createProjectPath(repo, 'Shared', owner).project!.project_id;
  configureClaudeResumeBridge({ isSharedWriter: chat.isSharedSessionWriter });
  configureClaudeSharedTurnAuthority({ isSharedWriter: chat.isSharedSessionWriter, isStopPrivileged: () => false,
    isSessionOwner: chat.isOwnVisibleSession });
  runtime = relay.createPeerRelayRuntime({
    env: process.env, isSessionRunLive: sdk.isClaudeSDKSessionActive, findSteerTarget: sdk.findClaudePeerSteerTarget,
    resolveClaudeBinary: () => process.execPath, ledgerCostUsd: async () => null,
    canReadSession: chat.isSessionVisibleToUser, isProjectMember: chat.isSharedSessionWriter,
    sessionRunning: () => null, notifySession: () => undefined, activeMemberCount: () => 3,
    getUser: (id: number) => userDb.getUserById(id) as never,
    createWriter: (userId: number, sessionId: string) => {
      const writer = new WebSocketWriter({ readyState: 1, send() {} } as never, userId);
      writer.setSessionId(sessionId);
      return writer;
    },
    dispatchProviderCommand: (type: string, data: unknown, writer: unknown, userId: number, principal: unknown) =>
      chat.dispatchProviderCommand(type, data as never, writer as never, chatDependencies as never, userId, principal as never),
    acquireWriterLease: async () => ({ release: () => undefined }),
    runOutsideWriterContext: (fn: () => Promise<any>) => fn(), isUnsupportedPath: () => false, abortSession: sdk.abortClaudeSDKSession,
  } as never);
  for (const id of [owner, sender, third]) { link(id); projectMembersDb.addAndRotateProjectAccess(projectId, id, 'member', owner); }
  setSteerConsent(sender, { allowSteerOnMyRuns: true });
  appConfigDb.set('peer_relay_turn_budget', JSON.stringify({ turnBudgetUsd: LIMIT_USD }));
  theirs = await conversation(owner);
  mine = await conversation(sender);
});

after(() => {
  runtime.stop();
  delete process.env.PROJECT_MEMBERSHIP_ENFORCE;
  removeSandbox();
});

beforeEach(() => {
  getConnection().prepare('DELETE FROM peer_messages').run();
  resetPeerParkForTests(); // a hold an earlier reply left
  launches.length = 0;
  startsShell = false;
});

afterEach(async () => {
  if (sdk.isClaudeSDKSessionActive(theirs)) await sdk.abortClaudeSDKSession(theirs);
  await until('no reply is left over', () => launches.every((launch) => launch.exited));
  await sleep(50);
});

/** The one notice about the limit, as every viewer must have got it. */
function assertToldOnce(who: Record<string, Frame[]>, background = false): void {
  for (const [name, notices] of Object.entries(who)) {
    assert.deepEqual(notices.map((notice) => [notice.noticeCode, notice.noticeReason ?? null, notice.spendLimitUsd]),
      [['peer_spend_limit', background ? 'background_stopped' : null, LIMIT_USD]], `${name}: one notice, with the limit that applied`);
    assert.match(notices[0].content, /started by another session.*spend limit of \$2\.50/u);
  }
}

/** `person` writes "continue": an ordinary turn of his own. */
async function assertContinuesAsOwnTurn(person: Awaited<ReturnType<typeof viewer>>, userId: number, previous: Launch): Promise<void> {
  const denied = previous.options.disallowedTools as string[];
  assert.ok(denied.includes('ScheduleWakeup'), 'the woken reply itself kept its limits');
  person.send('continue');
  await until('his message starts a turn', () => launches.length === 2);
  const { peerRun } = sdk.findClaudePeerSteerTarget(theirs) ?? { peerRun: { peerHop: 0, peerWoken: false } };
  const turn = launches[1];
  assert.deepEqual([turn.options.resume, turn.configDir, turn.prompt, turn.synthetic], [theirs, treeOf(userId), 'continue', false],
    'the same conversation, on his own account, as his own message');
  assert.equal('maxBudgetUsd' in turn.options && turn.options.maxBudgetUsd !== undefined, false, 'without the limit');
  for (const tool of ['ScheduleWakeup', 'CronCreate', 'RemoteTrigger', 'Workflow']) {
    assert.equal((turn.options.disallowedTools ?? []).includes(tool), false, `${tool} is his to use`);
  }
  assert.deepEqual([peerRun.peerHop, peerRun.peerWoken], [0, false]);
  await until('his turn ends', () => turn.exited && !sdk.isClaudeSDKSessionActive(theirs));
}

test('جلسة أخرى أيقظت ردًّا وانضم إليه شخص وبلغ حدّ الإنفاق: إشعار واحد للجميع، وينتهي الرد، ورسالته التالية تبدأ دوراً عادياً بحسابه', async () => {
  const [his, other] = [await viewer(owner), await viewer(third)];
  const { id, settled, reply } = await wake();
  assert.equal(reply.options.maxBudgetUsd, LIMIT_USD);
  await until('he sees the reply', () => his.turn());
  assert.equal((await his.join('also check the tests')).answer.ok, true);
  await until('the reply took his message', () => reply.taken.length === 1);
  reply.spendTo(2.6);

  await until('the reply ends by itself', () => reply.exited && !sdk.isClaudeSDKSessionActive(theirs));
  await settled;
  assertToldOnce({ his: his.notices(), other: other.notices() });
  for (const person of [his, other]) {
    assert.deepEqual([person.turn()!.steerable, person.turn()!.starterSteerable], [false, false], 'the reply takes no more messages');
    assert.equal(person.sawTheEnd(), true, 'and it no longer looks like it is running');
  }
  assert.deepEqual([row(id).state, row(id).cause], ['delivered', 'budget_stop'], 'the message of the other session settles as before');
  assert.equal(launches.length, 1, 'nothing is started again by itself');
  await assertContinuesAsOwnTurn(his, owner, reply);
  assert.equal(his.notices().length, 1);
});

test('a message the reply took but never answered is shown as unconfirmed, not as delivered, and is not sent again by itself', async () => {
  const his = await viewer(owner);
  const { settled, reply } = await wake();
  await until('he sees the reply', () => his.turn());
  reply.spendTo(LIMIT_USD - 0.01);
  const { id } = await his.join('and what about the budget?');
  await until('the CLI took it', () => reply.taken.length === 1);
  reply.spendTo(2.6);
  await until('the reply ends', () => reply.exited);
  await settled;
  await until('his message has a verdict', () => his.statusOf(id) !== 'queued');
  await sleep(50);
  assert.equal(his.statusOf(id), 'unconfirmed');
  assert.match(his.notices()[0].content, /unanswered, send it again/u);
  assert.equal(messageCoordinationDb.listSteerBySession(theirs).at(-1)?.deliveryStatus, 'unconfirmed');
  assert.equal(launches.length, 1);
});

test('background work: the reply still ends, the notice says that work was stopped, and the next message starts a turn', async () => {
  startsShell = true;
  const his = await viewer(owner);
  const { settled, reply } = await wake();
  await until('he sees the reply', () => his.turn());
  await his.join('go on');
  await until('the reply took his message', () => reply.taken.length === 1);
  reply.spendTo(2.6);
  await until('the reply ends, though a shell was still running', () => reply.exited);
  await settled;
  assert.equal(reply.shell, 'stopped');
  assertToldOnce({ his: his.notices() }, true);
  assert.match(his.notices()[0].content, /[Bb]ackground/u);
  await assertContinuesAsOwnTurn(his, owner, reply);
});

test('the server\'s own spend watch stops a joined reply the same way: one notice, an end, and an ordinary next turn', async () => {
  const [his, other] = [await viewer(owner), await viewer(third)];
  const { id, settled, reply } = await wake();
  await until('he sees the reply', () => his.turn());
  // Another row joins the live reply; from here the watch counts, from the session's recorded total. The
  // dispatcher keeps a session it is delivering to for that one row, so the row is admitted directly.
  const second = admitPeerSteer(sdk.findClaudePeerSteerTarget(theirs), { row: { ...row(id), id: 'pm_second' }, onlyStarter: sender,
    wrapped: 'one more thing', baselineUsd: 0.4, maxTurnMs: 60_000 });
  assert.ok(second);
  await until('the row joined', () => reply.taken.length === 1);
  await his.join('go on');
  await until('the reply took his message', () => reply.taken.length === 2);
  reply.answer(0.4 + LIMIT_USD + 0.1); // no error from the CLI: only the watch saw it
  await until('the reply was stopped', () => reply.exited && !sdk.isClaudeSDKSessionActive(theirs));
  await settled;
  assertToldOnce({ his: his.notices(), other: other.notices() });
  for (const person of [his, other]) {
    assert.deepEqual([person.turn()!.steerable, person.turn()!.starterSteerable], [false, false]);
    assert.equal(person.sawTheEnd(), true);
  }
  assert.equal((await second).stop, 'budget_stop');
  await assertContinuesAsOwnTurn(his, owner, reply);
});

test('رسالة أخرى من تلك الجلسة كانت تنتظر حين بلغ الرد حدّه: تنتظر رسالة الشخص، ثم تُسلَّم بعدها كالمعتاد', async () => {
  const his = await viewer(owner);
  const { settled, reply } = await wake();
  await until('he sees the reply', () => his.turn());
  await his.join('go on');
  await until('the reply took his message', () => reply.taken.length === 1);
  const waiting = writeToHis('and one more thing');
  reply.spendTo(2.6);
  await until('the reply ends', () => reply.exited && !sdk.isClaudeSDKSessionActive(theirs));
  await settled;
  const late = writeToHis('sent after the reply ended');
  await runtime.tick();
  await sleep(100);
  assert.equal(launches.length, 1, 'no new limited reply takes the place of the one that ended');
  for (const id of [waiting, late]) assert.deepEqual([row(id).state, row(id).cause, row(id).attempts], ['queued', null, 0], 'neither lost, refused nor charged');
  await assertContinuesAsOwnTurn(his, owner, reply);
  for (const [index, id] of [waiting, late].entries()) {
    await until('the waiting message is delivered', () => launches.length === 3 + index);
    launches[2 + index].answer(0.5);
    await until('and settled', () => row(id).state === 'delivered');
    assert.equal(row(id).attempts, 1);
    assert.match(launches[2 + index].prompt, index === 0 ? /one more thing/u : /sent after the reply ended/u);
  }
});

test('a reply nobody joined reaches its limit as before: no new notice, and its input stays open for its background work', async () => {
  startsShell = true;
  const his = await viewer(owner);
  const { id, settled, reply } = await wake();
  reply.spendTo(2.6);
  await sleep(150);
  assert.deepEqual([reply.inputClosed, reply.shell, sdk.isClaudeSDKSessionActive(theirs)], [false, 'running', true]);
  assert.deepEqual(his.notices(), []);
  assert.equal((await sdk.abortClaudeSDKSession(theirs)).aborted, true);
  await settled;
  assert.deepEqual([row(id).state, row(id).cause], ['delivered', 'budget_stop']);
});
