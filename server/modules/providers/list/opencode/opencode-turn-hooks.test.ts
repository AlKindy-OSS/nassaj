/**
 * ADR-275 S13b (T-2261): the member's Claude turn hooks over an OpenCode turn, on both
 * generations: a fake `opencode` executable (plugin hello on fd 3, prompt on stdin, JSON events
 * on stdout) under the real launch code and real hook processes.
 */
// B-1349: FIRST import — HOME becomes a /var/tmp sandbox before anything reads it.
import '@/shared/__tests__/sandbox-home.js';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after, describe, it } from 'node:test';

import { collectClaudeHooks, createClaudeHookRunner } from '@/services/permission-parity/claude-hook-runner.js';
import { claudeTranscriptMirrorPath } from '@/services/permission-parity/claude-transcript-mirror.js';
import { argumentHash } from '@/services/permission-parity/parity-broker.js';
import { resolveParityPermission } from '@/services/permission-parity/parity-permissions.js';

import { stripHookContext, isHookContinuation } from '../../../../../shared/hookContext.js';

import { OPENCODE2_PLUGIN_HOOKS } from './adapter/gen2/hello.js';
import { OPENCODE_GEN2_LAUNCH } from './adapter/gen2/launch.js';

type Row = Record<string, any>;
const scratch = fs.mkdtempSync(path.join(fs.realpathSync('/var/tmp'), 'oc-turn-hooks-'));
after(() => fs.rmSync(scratch, { recursive: true, force: true }));

const QUESTIONS = { questions: [{ question: 'Which colour?', header: 'Colour', multiSelect: false, options: [{ label: 'blue', description: 'calm' }] }] };

const KID = { description: 'sub', prompt: 'x', subagent_type: 'general' };

/**
 * `run` logs its argv and prompt; a prompt with EXIT-3 fails, one with HANG waits. On gen 2, ASK asks
 * the member and waits for the answer (`serve`'s plugin carries it), LEAVE exits while the question is open.
 * TOOL runs one tool through the plugin, prints its result and then asks the model again (`again`).
 */
const FAKE = `#!${process.execPath}
const net = require('net'), fs = require('fs'), http = require('http');
let channel;
const emit = (event) => process.stdout.write(JSON.stringify({ sessionID: 'ses_1', ...event }) + '\\n');
const KID = { tool: 'task', args: ${JSON.stringify(KID)}, hash: '${argumentHash(KID)}' };
const TOOL = { sessionID: 'ses_1', callID: 't1', ...(fs.existsSync('kid') ? KID : { tool: 'bash', args: { command: 'ls' }, hash: '${argumentHash({ command: 'ls' })}' }) };
const OUT = fs.existsSync('kid') ? fs.readFileSync('kid', 'utf8') : 'out';
const THROWN = fs.existsSync('thrown');
const runTool = (socket, done) => {
  let buffer = '';
  socket.on('data', (chunk) => {
    buffer += chunk;
    for (let at = buffer.indexOf('\\n'); at >= 0; at = buffer.indexOf('\\n')) {
      const frame = JSON.parse(buffer.slice(0, at));
      buffer = buffer.slice(at + 1);
      if (frame.id === 'tool') { fs.writeFileSync('decided', frame.decision); if (frame.decision === 'allow' && THROWN) done(); else if (frame.decision === 'allow') socket.write(JSON.stringify({ type: 'post', id: 'post', ...TOOL, output: OUT, ...(fs.existsSync('exit') ? { exit: 3 } : {}) }) + '\\n'); }
      if (frame.id === 'post') done();
    }
  });
  socket.write(JSON.stringify({ type: 'pre', id: 'tool', ...TOOL }) + '\\n');
};
const afterTool = () => {
  const { args, ...part } = TOOL;
  emit({ type: 'tool_use', part: { ...part, id: 't1', state: { input: args, ...(THROWN ? { status: 'error', error: 'it threw' } : { status: 'completed', output: OUT }) } } });
  setTimeout(() => { fs.writeFileSync('again', ''); emit({ type: 'text', part: { text: 'done' } }); process.exit(0); }, 600);
};
const hello = (extra) => {
  const socket = new net.Socket({ fd: 3, readable: true, writable: true });
  socket.on('error', () => {});
  socket.once('data', (chunk) => {
    const frame = JSON.parse(String(chunk).split('\\n')[0]);
    socket.write(JSON.stringify({ type: 'hello', id: 'h', nonce: frame.nonce, pluginDigest: 'digest-1', protocol: frame.protocol, ...extra }) + '\\n');
  });
  return socket;
};
if (process.argv[2] === 'serve') {
  const server = http.createServer((_, res) => res.end('{}'));
  const ask = setInterval(() => {
    if (!fs.existsSync('ask')) return;
    clearInterval(ask);
    const call = { sessionID: 'ses_1', callID: 'c1' };
    const send = (frame) => channel.write(JSON.stringify(frame) + '\\n');
    channel.on('data', (chunk) => {
      const frame = JSON.parse(String(chunk).trim());
      if (frame.id === 'pre') { send({ type: 'question', id: 'question', ...call }); fs.writeFileSync('asked', ''); }
      else { fs.writeFileSync('answered.tmp', JSON.stringify(frame)); fs.renameSync('answered.tmp', 'answered'); }
    });
    send({ type: 'pre', id: 'pre', ...call, tool: 'question', args: ${JSON.stringify(QUESTIONS)}, hash: '${argumentHash(QUESTIONS)}' });
  }, 10);
  const tool = setInterval(() => {
    if (!fs.existsSync('tool')) return;
    clearInterval(tool);
    runTool(channel, () => fs.writeFileSync('tool-done', ''));
  }, 10);
  server.listen(0, '127.0.0.1', () => process.stdout.write('server listening on http://127.0.0.1:' + server.address().port + '\\n'));
  channel = hello({ directory: process.cwd(), projectID: 'p', hooks: ${JSON.stringify(OPENCODE2_PLUGIN_HOOKS)} });
} else {
  if (!process.argv.includes('--server')) channel = hello({});
  let prompt = '';
  process.stdin.on('data', (d) => { prompt += d; }).on('end', () => {
    fs.appendFileSync('runs', JSON.stringify({ argv: process.argv.slice(2), prompt, pid: process.pid }) + '\\n');
    if (prompt.includes('EXIT-3')) process.exit(3);
    const waits = prompt.includes('ASK') ? 'answered' : prompt.includes('LEAVE') ? 'asked' : null;
    if (waits) {
      emit({ type: 'step_start' });
      fs.writeFileSync('ask', '');
      setInterval(() => { if (fs.existsSync(waits)) process.exit(0); }, 10);
      return;
    }
    if (prompt.includes('TOOL')) {
      if (channel) return runTool(channel, afterTool);
      fs.writeFileSync('tool', '');
      const poll = setInterval(() => { if (fs.existsSync('tool-done')) { clearInterval(poll); afterTool(); } }, 10);
      return;
    }
    emit({ type: 'text', part: { text: 'reply to ' + prompt.slice(0, 5) } });
    if (!prompt.includes('HANG')) process.exit(0);
    setInterval(() => {}, 1000);
  });
}
`;
const binary = path.join(scratch, 'opencode');
fs.writeFileSync(binary, FAKE, { mode: 0o755 });

const until = async (ready: () => boolean, what: string) => {
  for (let i = 0; i < 400; i += 1) { if (ready()) return; await new Promise((resolve) => setTimeout(resolve, 25)); }
  assert.fail(`timed out waiting for ${what}`);
};
const EVENTS = ['SessionStart', 'UserPromptSubmit', 'Stop', 'StopFailure', 'SessionEnd'];
const blockOnce = `if grep -q '"stop_hook_active":true' in-Stop; then exit 0; fi; echo '{"decision":"block","reason":"run-the-tests"}'`;

type Options = { hooks?: Record<string, string>; prompt?: string; sessionId?: string | null; files?: string[]; kid?: string; ends?: 'exit' | 'thrown'; isRevoked?: () => boolean };

function start(launch: typeof OPENCODE_GEN2_LAUNCH, { hooks = {}, prompt = 'hello', sessionId = null, files = [], kid, ends, isRevoked }: Options = {}) {
  const cwd = fs.mkdtempSync(path.join(scratch, 'ws-'));
  if (kid) fs.writeFileSync(path.join(cwd, 'kid'), kid);
  if (ends) fs.writeFileSync(path.join(cwd, ends), '');
  const env = { HOME: cwd, PATH: '/usr/bin:/bin' };
  const settings = { hooks: Object.fromEntries([...new Set([...EVENTS, ...Object.keys(hooks)])].map((event) => [event, [{ hooks: [{ type: 'command',
    command: `tee -a events > in-${event}; echo >> events; ${hooks[event] ?? 'exit 0'}` }] }]])) };
  const prepared = launch.prepareParityTurn({ mirrorHome: cwd, sessionId, cwd, createEngine: (session) => {
    const runner = createClaudeHookRunner({ hooks: collectClaudeHooks([{ label: 'user settings', status: 'ok', settings }] as never, env),
      env, cwd, ...session, permissionMode: 'default' });
    const bash = { tool_name: 'Bash', tool_input: { command: 'ls' }, tool_use_id: 't1' };
    return { decideTool: async ({ tool }: Row) => (tool === 'bash' ? { ...await runner.preToolUse(bash), decision: 'allow', claude: bash } : tool === 'task' ? { decision: 'allow', claude: { tool_name: 'Task', tool_input: KID } } : tool === 'question' ? { decision: 'allow', claude: { tool_name: 'AskUserQuestion', tool_input: QUESTIONS } } : { decision: 'deny' }), userPromptSubmit: runner.userPromptSubmit, setSession: runner.setSession, hooks: runner } as never;
  } });
  const frames: Row[] = [];
  const { process: child, parityTurn } = launch.spawnTurn({ spawn: spawn as never, binary, cwd, env, prepared,
    args: launch.buildRunArgs({ sessionId, model: 'm/x', permissionArgs: [], filePaths: files }),
    turn: { pluginDigest: 'digest-1', prompt, userText: prompt, userId: null, writer: { send: (frame) => frames.push(frame as Row) }, isRevoked } });
  let line = '';
  const pids: Array<number | null> = [];
  child.stdout.on('data', (data) => {
    line += data;
    const lines = line.split('\n');
    line = lines.pop() ?? '';
    for (const text of lines) parityTurn.onStdoutEvent(JSON.parse(text));
  });
  child.stderr.on('data', (data) => process.stderr.write(data));
  child.on('turn-pid', (pid) => pids.push(pid));
  let closes = 0;
  const closed = new Promise<number | null>((resolve) => { child.on('close', (code) => { closes += 1; resolve(code); }); });
  const read = (name: string): Row[] => (fs.existsSync(path.join(cwd, name)) ? fs.readFileSync(path.join(cwd, name), 'utf8') : '')
    .split('\n').filter(Boolean).map((text) => JSON.parse(text));
  const finish = async () => {
    const code = await closed;
    const outcome = await parityTurn.released;
    const violation = await parityTurn.finish(code);
    await until(() => read('events').at(-1)?.hook_event_name === 'SessionEnd', 'SessionEnd');
    return { code, outcome, violation, closes, events: read('events'), runs: read('runs'), names: read('events').map((event) => event.hook_event_name) };
  };
  return { cwd, frames, parityTurn, pids, read, finish, child };
}

for (const [generation, launch] of [['gen 2', OPENCODE_GEN2_LAUNCH]] as const) {
  describe(`ADR-275 S13b, OpenCode ${generation}`, () => {
    it('SessionStart reaches the model, and the member never sees it as his words', async () => {
      const turn = start(launch, { hooks: { SessionStart: 'echo rules-of-the-house', UserPromptSubmit: 'echo note' } });
      const { code, runs, events, names } = await turn.finish();
      assert.equal(code, 0);
      assert.deepEqual(names, ['SessionStart', 'UserPromptSubmit', 'Stop', 'SessionEnd']);
      assert.match(runs[0].prompt, /^hello\n\n[\s\S]*SessionStart:startup hook success: rules-of-the-house\n\nnote/);
      assert.equal(stripHookContext(runs[0].prompt), 'hello');
      assert.equal(events[0].source, 'startup');
      assert.deepEqual([events[2].session_id, events[3].session_id], ['ses_1', 'ses_1']);
      assert.equal(events[2].last_assistant_message, 'reply to hello');
      assert.match(fs.readFileSync(claudeTranscriptMirrorPath(turn.cwd, 'ses_1'), 'utf8'), /reply to hello/);
    });

    it('a Stop hook sends the model back in the same turn: one close, same chat, no attachment twice', async () => {
      const turn = start(launch, { hooks: { Stop: blockOnce }, files: ['/x.png'] });
      const { code, closes, runs, names } = await turn.finish();
      assert.deepEqual([code, closes, runs.length], [0, 1, 2]);
      assert.deepEqual(names, ['SessionStart', 'UserPromptSubmit', 'Stop', 'Stop', 'SessionEnd']);
      assert.ok(isHookContinuation(runs[1].prompt) && runs[1].prompt.includes('Stop hook feedback:\nrun-the-tests'));
      assert.equal(runs[1].argv[runs[1].argv.indexOf('--session') + 1], 'ses_1');
      assert.equal(runs[1].argv[runs[1].argv.indexOf('--model') + 1], 'm/x');
      assert.deepEqual([runs[0].argv.includes('--file'), runs[1].argv.includes('--file')], [true, false]);
      assert.deepEqual(turn.frames.map((frame) => frame.kind), ['stream_end', 'status']);
      assert.match(turn.frames[1].text, /run-the-tests/);
      assert.equal(turn.pids[0], null, 'no pid stands for the turn while the hook runs');
      assert.ok(Number.isInteger(turn.pids[1]));
    });

    it('a Stop hook that always blocks is let go after 8 continuations', async () => {
      const { runs, code } = await start(launch, { hooks: { Stop: 'echo again >&2; exit 2' } }).finish();
      assert.deepEqual([code, runs.length], [0, 9]);
    });

    it('SubagentStop: runs with what the sub-agent said; it cannot be held here, which the member reads once when a hook asks for it', async () => {
      const ended = '<task id="ses_kid" state="completed">\n<task_result>\nKID SAID\nMORE\n</task_result>\n</task>';
      const asks = `echo '{"decision":"block","reason":"KID-MORE"}'`;
      for (const [then, told] of [['exit 0', 0], [`echo '{"continue":false,"stopReason":"x"}'`, 0], [asks, 1]] as const) {
        const { frames, finish } = start(launch, { prompt: 'TOOL', kid: ended, hooks: { SubagentStop: then, PostToolUse: 'exit 0' } });
        const { code, events, names } = await finish();
        assert.equal(code, 0);
        assert.deepEqual(names, ['SessionStart', 'UserPromptSubmit', 'SubagentStop', 'PostToolUse', 'Stop', 'SessionEnd']);
        const { agent_id, agent_type, last_assistant_message, stop_hook_active } = events[2];
        assert.deepEqual([agent_id, agent_type, last_assistant_message, stop_hook_active], ['ses_kid', 'general-purpose', 'KID SAID\nMORE', false]);
        const lines = frames.filter((frame) => frame.kind === 'status').map((frame) => frame.text);
        assert.equal(lines.length, told, then);
        if (told) assert.match(lines[0], /SubagentStop.*OpenCode.* \/ .*SubagentStop.*OpenCode/u);
      }
    });

    it('SubagentStop: a sub-agent left in the background ends unseen, so the hook does not run and the member reads that', async () => {
      const kid = 'The subagent is working in the background (sessionID: ses_kid).';
      const { frames, finish } = start(launch, { prompt: 'TOOL', kid, hooks: { SubagentStop: 'exit 0' } });
      assert.ok(!(await finish()).names.includes('SubagentStop'));
      assert.deepEqual(frames.filter((frame) => frame.kind === 'status').map((frame) => /background/u.test(frame.text)), [true]);
      const without = start(launch, { prompt: 'TOOL', kid });
      await without.finish();
      assert.deepEqual(without.frames.filter((frame) => frame.kind === 'status'), []);
    });

    it('PostToolUseFailure: for a command that exits non-zero and for a tool that threw, in place of PostToolUse', async () => {
      for (const [ends, error] of [['exit', 'Exit code 3\nout'], ['thrown', 'it threw']] as const) {
        const { finish } = start(launch, { prompt: 'TOOL', ends, hooks: { PostToolUse: 'exit 0', PostToolUseFailure: 'exit 0' } });
        const { code, events, names } = await finish();
        assert.equal(code, 0);
        assert.deepEqual(names, ['SessionStart', 'UserPromptSubmit', 'PostToolUseFailure', 'Stop', 'SessionEnd'], ends);
        assert.deepEqual([events[2].tool_name, events[2].error], ['Bash', error]);
      }
    });

    describe('a slow PostToolUseFailure hook of a tool that threw', () => {
      const PostToolUseFailure = 'sleep 2; touch failure-done';
      const has = (turn: { cwd: string }, name: string) => fs.existsSync(path.join(turn.cwd, name));

      it('finishes before the Stop hook, though the model went on', async () => {
        const turn = start(launch, { prompt: 'TOOL', ends: 'thrown', hooks: { PostToolUseFailure, Stop: 'test -e failure-done && touch in-order' } });
        const { code, names } = await turn.finish();
        assert.deepEqual([code, names], [0, ['SessionStart', 'UserPromptSubmit', 'PostToolUseFailure', 'Stop', 'SessionEnd']]);
        assert.ok(has(turn, 'in-order'));
      });

      it('does not hold back a PreToolUse `continue: false`: the turn ends at once, the hook still finishes', async () => {
        const turn = start(launch, { prompt: 'TOOL', ends: 'thrown', hooks: { PostToolUseFailure, PreToolUse: `echo '{"continue":false,"stopReason":"enough"}'` } });
        const { code, names, violation } = await turn.finish();
        assert.deepEqual([code, violation, names], [0, null, ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUseFailure', 'SessionEnd']]);
        assert.deepEqual([has(turn, 'again'), has(turn, 'failure-done')], [false, true]);
      });

      for (const PreToolUse of ['exit 0', `echo '{"continue":false,"stopReason":"enough"}'`]) {
        it(`is killed at once by the member's Stop (PreToolUse: ${PreToolUse.slice(0, 6)})`, async () => {
          const turn = start(launch, { prompt: 'TOOL', ends: 'thrown', hooks: { PreToolUse, PostToolUseFailure: 'touch failing; sleep 20; touch failure-done' } });
          await until(() => has(turn, 'failing'), 'the failure hook');
          await new Promise((resolve) => setTimeout(resolve, 900)); // the run is over; only the hook holds the turn
          const at = Date.now();
          turn.parityTurn.stop();
          const { closes, names } = await turn.finish();
          assert.ok(Date.now() - at < 5000);
          assert.deepEqual([closes, has(turn, 'failure-done')], [1, false]);
          assert.deepEqual(names.slice(-2), ['PostToolUseFailure', 'SessionEnd']);
        });
      }
    });

    for (const event of ['PreToolUse', 'PostToolUse']) {
      it(`a ${event} hook that says stop: the tool ran, then the turn ends as finished, with no further request and no Stop hook`, async () => {
        const turn = start(launch, { prompt: 'TOOL', hooks: { [event]: `echo '{"continue":false,"stopReason":"enough-for-today"}'` } });
        const { code, closes, names, violation, outcome } = await turn.finish();
        assert.deepEqual([code, closes, violation, outcome.ok], [0, 1, null, true]);
        assert.deepEqual(names, ['SessionStart', 'UserPromptSubmit', event, 'SessionEnd']);
        await new Promise((resolve) => setTimeout(resolve, 700));
        assert.equal(fs.existsSync(path.join(turn.cwd, 'again')), false);
        assert.deepEqual(turn.frames.map((frame) => [frame.kind, frame.text]), [['stream_end', undefined], ['status', 'enough-for-today']]);
        assert.match(fs.readFileSync(claudeTranscriptMirrorPath(turn.cwd, 'ses_1'), 'utf8'), /"out"/, 'the result is kept');
      });
    }

    it('a stop kills the hook that runs with its children, before the message is sent', async () => {
      const turn = start(launch, { hooks: { UserPromptSubmit: 'sleep 30 & echo $! > kid.tmp; mv kid.tmp kid; wait' } });
      await until(() => fs.existsSync(path.join(turn.cwd, 'kid')), 'the hook');
      turn.parityTurn.stop();
      const { outcome, names } = await turn.finish();
      assert.deepEqual([outcome.ok, (outcome as Row).code, turn.read('runs').length], [false, 'opencode_turn_stopped', 0]);
      assert.deepEqual(names, ['SessionStart', 'UserPromptSubmit', 'SessionEnd']);
      assert.throws(() => process.kill(Number(fs.readFileSync(path.join(turn.cwd, 'kid'), 'utf8')), 0), 'the hook is still running');
    });

    it('stopping during the Stop hook: at once, no further run, SessionEnd only', async () => {
      const turn = start(launch, { hooks: { Stop: 'touch stopping; sleep 20; echo again >&2; exit 2' } });
      await until(() => fs.existsSync(path.join(turn.cwd, 'stopping')), 'the Stop hook');
      const at = Date.now();
      turn.parityTurn.stop();
      const { closes, runs, names } = await turn.finish();
      assert.ok(Date.now() - at < 6000);
      await new Promise((resolve) => setTimeout(resolve, 300));
      assert.deepEqual([closes, runs.length, turn.read('runs').length], [1, 1, 1]);
      assert.deepEqual(names, ['SessionStart', 'UserPromptSubmit', 'Stop', 'SessionEnd']);
    });

    it('stopping the second run ends the turn', async () => {
      const turn = start(launch, { hooks: { Stop: 'echo HANG >&2; exit 2' } });
      await until(() => turn.read('runs').length === 2, 'the second run');
      turn.parityTurn.stop();
      const { closes, names, violation } = await turn.finish();
      assert.deepEqual([closes, violation, turn.read('runs').length], [1, null, 2]);
      assert.deepEqual(names, ['SessionStart', 'UserPromptSubmit', 'Stop', 'SessionEnd']);
    });

    it('a run fence revoked during the Stop hook: no further run', async () => {
      const turn = start(launch, { hooks: { Stop: 'echo again >&2; exit 2' }, isRevoked: () => fs.existsSync(path.join(turn.cwd, 'in-Stop')) });
      assert.equal((await turn.finish()).runs.length, 1);
    });

    it('a failed run: StopFailure, then SessionEnd; Nassaj\'s own stop reason reaches it', async () => {
      const { names, events } = await start(launch, { prompt: 'EXIT-3', sessionId: 'ses_1' }).finish();
      assert.deepEqual(names, ['SessionStart', 'UserPromptSubmit', 'StopFailure', 'SessionEnd']);
      assert.equal(events[0].source, 'resume');
      const turn = start(launch, { prompt: 'HANG' });
      await until(() => turn.read('runs').length === 1, 'the run');
      turn.parityTurn.stop('context is full');
      const ended = await turn.finish();
      assert.equal(ended.events.find((event) => event.hook_event_name === 'StopFailure')?.last_assistant_message, 'context is full');
    });

    it('a blocked prompt: no run, SessionEnd, and no transcript left under the temporary id', async () => {
      const turn = start(launch, { hooks: { UserPromptSubmit: 'echo no >&2; exit 2' } });
      const { outcome, names, runs } = await turn.finish();
      assert.deepEqual([outcome.ok, runs.length], [false, 0]);
      assert.deepEqual(names, ['SessionStart', 'UserPromptSubmit', 'SessionEnd']);
      const mirrors = path.join(turn.cwd, '.nassaj', 'claude-transcripts');
      await until(() => fs.readdirSync(mirrors).length === 0, 'the temporary transcript to go');
    });

    it('stopping during a slow SessionStart hook does not wait for it', async () => {
      const turn = start(launch, { hooks: { SessionStart: 'touch starting; sleep 20' } });
      await until(() => fs.existsSync(path.join(turn.cwd, 'starting')), 'the SessionStart hook');
      const at = Date.now();
      turn.parityTurn.stop();
      const { runs } = await turn.finish();
      assert.ok(Date.now() - at < 6000);
      assert.equal(runs.length, 0);
    });
  });
}

describe('ADR-275 S12 with S13b, OpenCode gen 2: a question and a Stop hook in one turn', () => {
  const once = (reason: string) => `if grep -q '"stop_hook_active":true' in-Stop; then exit 0; fi; echo ${reason} >&2; exit 2`;
  const cards = (turn: ReturnType<typeof start>) => turn.frames.filter((frame) => frame.kind === 'permission_request');

  it('the run a Stop hook starts can still ask the member; an open question holds every further run back', async () => {
    const asks = start(OPENCODE_GEN2_LAUNCH, { hooks: { Stop: once('ASK') } });
    await until(() => cards(asks).length === 1, 'the question of the second run');
    assert.equal(cards(asks)[0].toolName, 'AskUserQuestion');
    assert.equal(asks.read('runs').length, 2);
    resolveParityPermission(cards(asks)[0].requestId, { allow: true, updatedInput: { ...QUESTIONS, answers: { 'Which colour?': 'blue' } } });
    const { code, closes, names, violation } = await asks.finish();
    assert.deepEqual([code, closes, violation, asks.read('runs').length], [0, 1, null, 2]);
    assert.deepEqual(names, ['SessionStart', 'UserPromptSubmit', 'Stop', 'Stop', 'SessionEnd']);
    assert.match(fs.readFileSync(path.join(asks.cwd, 'answered'), 'utf8'), /blue/);

    // The member stops the turn instead of answering.
    const stopped = start(OPENCODE_GEN2_LAUNCH, { hooks: { Stop: once('ASK') } });
    await until(() => cards(stopped).length === 1, 'the question of the second run');
    stopped.parityTurn.stop();
    assert.deepEqual((await stopped.finish()).names, ['SessionStart', 'UserPromptSubmit', 'Stop', 'SessionEnd']);
    assert.equal(stopped.read('runs').length, 2);
    assert.equal(stopped.frames.filter((frame) => frame.kind === 'permission_cancelled').length, 1);

    // OpenCode exits with its question still open: Claude never runs Stop hooks there.
    const left = start(OPENCODE_GEN2_LAUNCH, { prompt: 'LEAVE', hooks: { Stop: 'echo again >&2; exit 2' } });
    assert.deepEqual((await left.finish()).names, ['SessionStart', 'UserPromptSubmit', 'SessionEnd']);
    assert.equal(left.read('runs').length, 1);
    assert.equal(left.frames.filter((frame) => frame.kind === 'permission_cancelled').length, 1);
  });
});
