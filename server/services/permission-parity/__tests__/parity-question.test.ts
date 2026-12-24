/**
 * parity-question.test — ADR-275 S12: a harness question becomes Claude's AskUserQuestion card
 * and its answer returns to the running turn. An unanswered question ends as in Claude, a late
 * answer does nothing, and only the turn's owner answers.
 */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

import { createClaudeParityEngine } from '@/services/permission-parity/claude-parity-engine.js';
import { opencode2ParityAdapter } from '@/services/permission-parity/opencode2-claude-tools.js';
import { questionReply } from '@/services/permission-parity/opencode-question.js';
import { createParityBroker } from '@/services/permission-parity/parity-broker.js';
import {
  cancelParityPermissionsForRun, pendingParityPermissions, requestParityQuestion, resolveParityPermission,
} from '@/services/permission-parity/parity-permissions.js';

type Row = Record<string, any>;
const ARGS = { questions: [{ question: 'Which colour?', header: 'Colour', multiple: true,
  options: [{ label: 'blue', description: 'calm' }, { label: 'red', description: 'loud' }] }] };
const CARD = { questions: [{ question: 'Which colour?', header: 'Colour', multiSelect: true, options: ARGS.questions[0].options }] };
const answered = { ...CARD, answers: { 'Which colour?': 'blue, red' } };
const wait = (ms: number) => new Promise((resolve) => { setTimeout(resolve, ms); });

function memberWriter() {
  const frames: Row[] = [];
  const ws = Object.assign(new EventEmitter(), { readyState: 1 });
  return { frames, ws, send: (frame: Row) => { frames.push(frame); }, isPrimarySocketAlive() { return this.ws.readyState === 1; } };
}
const ask = (writer: Row, over: Row = {}) => requestParityQuestion({ provider: 'opencode', runId: 'q', ownerUserId: 7,
  sessionId: 'sq', toolName: 'AskUserQuestion', input: CARD, writer, ...over } as any);

describe('S12: the question card', () => {
  it('shows the card and returns the owner\'s answers, once', async () => {
    const writer = memberWriter();
    const asked = ask(writer);
    const { requestId, toolName, input } = writer.frames[0];
    assert.equal(toolName, 'AskUserQuestion');
    assert.deepEqual(input, CARD);
    assert.equal(resolveParityPermission(requestId, { allow: true, updatedInput: answered, requesterUserId: 8 }), false, 'another member');
    assert.equal(resolveParityPermission(requestId, { allow: true, updatedInput: answered, requesterUserId: 7 }), true);
    assert.deepEqual(await asked, { how: 'allow', updatedInput: answered });
    assert.equal(resolveParityPermission(requestId, { allow: true, updatedInput: answered, requesterUserId: 7 }), false, 'once');
  });

  it('a timeout and a stopped run end it; a late answer does nothing', async () => {
    const writer = memberWriter();
    assert.equal((await ask(writer, { timeoutMs: 5 })).how, 'timeout');
    assert.equal(writer.frames[1].kind, 'permission_cancelled');
    assert.equal(resolveParityPermission(writer.frames[0].requestId, { allow: true, updatedInput: answered, requesterUserId: 7 }), false);
    const stopped = ask(writer, { runId: 'q-stop' });
    cancelParityPermissionsForRun('q-stop');
    assert.equal((await stopped).how, 'cancel');
  });

  it('a dropped socket keeps the question for Claude\'s grace window; a returning tab gets the card again', async () => {
    const writer = memberWriter();
    const asked = ask(writer, { graceMs: 40 });
    writer.ws.readyState = 3;
    writer.ws.emit('close');
    await wait(5);
    const [listed] = pendingParityPermissions('sq');
    assert.deepEqual({ ...listed, receivedAt: null }, { requestId: writer.frames[0].requestId, provider: 'opencode', toolName: 'AskUserQuestion',
      ownerUserId: 7, input: CARD, sessionId: 'sq', receivedAt: null });
    writer.ws = Object.assign(new EventEmitter(), { readyState: 1 });
    await wait(60);
    assert.equal(resolveParityPermission(listed.requestId, { allow: true, updatedInput: answered, requesterUserId: 7 }), true);
    assert.equal((await asked).how, 'allow');
    assert.deepEqual(pendingParityPermissions('sq'), []);
  });

  it('another tab still showing the session keeps it', async () => {
    const writer = Object.assign(memberWriter(), { hasLiveMirror: (id: string) => id === 'sq' });
    const asked = ask(writer, { graceMs: 5, timeoutMs: 60 });
    writer.ws.readyState = 3;
    writer.ws.emit('close');
    assert.equal((await asked).how, 'timeout', 'the ceiling ends it, not the closed tab');
  });

  it('nobody back within the window: cancelled', async () => {
    const writer = memberWriter();
    const asked = ask(writer, { graceMs: 10 });
    writer.ws.readyState = 3;
    writer.ws.emit('close');
    assert.equal((await asked).how, 'offline');
  });
});

describe('S12: the answer the model reads', () => {
  it('names each question with its answer, and an unanswered one', () => {
    const input = { questions: [CARD.questions[0], { ...CARD.questions[0], question: 'Size?' }] };
    assert.deepEqual(questionReply(input, { how: 'allow', updatedInput: answered }), {
      answers: [['blue, red'], []],
      text: 'User has answered your questions: "Which colour?"="blue, red", "Size?"="Unanswered". You can now continue with the user\'s answers in mind.',
    });
    assert.deepEqual(questionReply(input, { how: 'allow', updatedInput: { answers: { 'Which colour?': { bad: 1 } } } }).answers, [[], []]);
  });

  it('a skipped card reads as in Claude', () => {
    assert.deepEqual(questionReply(CARD, { how: 'allow', updatedInput: { ...CARD, answers: {} } }),
      { answers: [[]], text: 'The user did not answer the questions.' });
  });

  it('says what Claude says when there is no answer', () => {
    assert.deepEqual(questionReply(CARD, { how: 'timeout' }), { message: 'Permission request timed out' });
    assert.deepEqual(questionReply(CARD, { how: 'reject' }), { message: 'User denied tool use' });
    for (const how of ['cancel', 'offline'] as const) {
      assert.match(questionReply(CARD, { how }).message ?? '', /cancelled by the runtime \(not by the user\)/u);
    }
  });
});

describe('S12: the plugin channel', () => {
  const HELLO = { type: 'hello', nonce: 'n', pluginDigest: 'd', protocol: 'p' };
  const calls = (args: Row) => opencode2ParityAdapter.toClaudeCalls({ tool: 'question', args }, { cwd: '/w', home: '/h' } as any) as Row[];
  function setup() {
    const asked: Row[] = [];
    const broker = createParityBroker({ kill: () => {}, onIncident: () => {}, helloPolicy: { nonce: 'n', pluginDigest: 'd', protocol: 'p' },
      engine: { decideTool: async ({ tool, args }: Row) => ({ decision: 'allow', claude: tool === 'question' ? calls(args)[0] : { tool_name: 'Bash', tool_input: {} } }) },
      askQuestion: async (question: Row) => { asked.push(question); return { answers: [['blue']], text: 'answered' }; } } as any);
    const pre = (callID: string, tool = 'question', extra: Row = {}) => broker.receive({ type: 'pre', id: callID, sessionID: 's', callID, tool, args: ARGS, ...extra });
    const question = (callID: string) => broker.receive({ type: 'question', id: 'x', sessionID: 's', callID }) as Promise<Row>;
    return { broker, asked, pre, question };
  }

  it('maps the question to Claude\'s card and refuses a malformed one', () => {
    assert.deepEqual(calls(ARGS), [{ tool_name: 'AskUserQuestion', tool_input: CARD, cls: 'free' }]);
    for (const questions of [[], ['x'], [{ question: '', options: [] }], [{ question: 'q', header: 'h', options: 'no' }]]) {
      assert.throws(() => calls({ questions }), /question/u);
    }
  });

  it('asks once for a recorded allowed question call only', async () => {
    const { broker, asked, pre, question } = setup();
    assert.equal(typeof (await question('c0')).message, 'string', 'before the hello');
    await broker.receive(HELLO);
    assert.equal(typeof (await question('c1')).message, 'string', 'no recorded call');
    await pre('c2', 'shell');
    assert.equal(typeof (await question('c2')).message, 'string', 'another tool');
    await pre('c3');
    assert.deepEqual(await question('c3'), { id: 'x', answers: [['blue']], text: 'answered' });
    assert.equal(typeof (await question('c3')).message, 'string', 'the same call twice');
    assert.deepEqual(asked, [{ callId: 'c3', sessionID: 's', input: CARD }]);
  });

  /** The real engine over one settings file, and what the broker asked for one question call. */
  async function decideWith(settings: Row, agent?: Row) {
    const root = fs.mkdtempSync('/var/tmp/parity-question-');
    try {
      const dirs = { home: path.join(root, 'home'), claude: path.join(root, 'claude'), cwd: path.join(root, 'work'), managed: path.join(root, 'managed') };
      for (const dir of [dirs.home, path.join(dirs.claude, '.claude'), dirs.cwd, dirs.managed]) fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dirs.claude, '.claude', 'settings.json'), JSON.stringify(settings));
      const engine = createClaudeParityEngine({ permissionMode: 'default', cwd: dirs.cwd, home: dirs.home, userId: 7, sessionId: 's', transcriptPath: '/dev/null',
        adapter: opencode2ParityAdapter, managedSettingsDir: dirs.managed,
        claudeEnv: () => ({ HOME: dirs.claude, CLAUDE_CONFIG_DIR: path.join(dirs.claude, '.claude'), PATH: '/usr/bin:/bin' }) } as any);
      const cards: string[] = [];
      const broker = createParityBroker({ engine, kill: () => {}, onIncident: () => {}, helloPolicy: { nonce: 'n', pluginDigest: 'd', protocol: 'p' },
        askMember: async () => { cards.push('permission'); return 'reject'; },
        askQuestion: async () => { cards.push('question'); return { answers: [['blue']], text: 'answered' }; } } as any);
      await broker.receive(HELLO);
      const pre = await broker.receive({ type: 'pre', id: 'p', sessionID: 's', callID: 'c', tool: 'question', args: ARGS, agent }) as Row;
      const reply = await broker.receive({ type: 'question', id: 'q', sessionID: 's', callID: 'c' }) as Row;
      return { decision: pre.decision, reason: pre.reason, cards, answered: Array.isArray(reply.answers) };
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
  const hook = (decision: string) => ({ hooks: { PreToolUse: [{ matcher: 'AskUserQuestion', hooks: [{ type: 'command',
    command: `echo '${JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: decision, permissionDecisionReason: 'hook' } })}'` }] }] } });

  for (const [name, settings] of [['a rule', { permissions: { ask: ['AskUserQuestion'] } }], ['a hook', hook('ask')]] as const) {
    it(`${name} that asks: the question card is the ask`, async () => {
      assert.deepEqual(await decideWith(settings), { decision: 'allow', reason: undefined, cards: ['question'], answered: true });
    });
    it(`${name} that asks for a subagent's question: refused, no card`, async () => {
      const refused = await decideWith(settings, { id: 's', type: 'general' });
      assert.deepEqual([refused.decision, refused.cards, refused.answered], ['deny', [], false]);
      assert.match(refused.reason, /subagent/u);
    });
  }

  for (const [name, settings] of [['a rule', { permissions: { deny: ['AskUserQuestion'], ask: ['AskUserQuestion'] } }], ['a hook', hook('deny')]] as const) {
    it(`${name} that denies still wins`, async () => {
      const denied = await decideWith(settings);
      assert.deepEqual([denied.decision, denied.cards, denied.answered], ['deny', [], false]);
    });
  }

  it('a subagent cannot ask the member, as in Claude', async () => {
    const { broker, asked, pre, question } = setup();
    await broker.receive(HELLO);
    await pre('c4', 'question', { agent: { id: 's', type: 'general' } });
    assert.match((await question('c4')).message, /subagent/u);
    assert.equal(asked.length, 0);
  });
});
