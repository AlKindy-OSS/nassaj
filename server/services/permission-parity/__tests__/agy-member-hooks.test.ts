/**
 * ADR-275 S13 (T-2261): the member's Claude hooks behind agy's own, without agy: the hook commands of
 * a run are started as agy starts them, with the payloads agy 1.6.1 was measured to send.
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, mock } from 'node:test';

import {
  agyStep, cutStep, toJsonl,
} from '../../../modules/providers/list/antigravity/__tests__/agy-transcript-fixture.js';
import { openAgyRunPolicy } from '../../../modules/providers/list/antigravity/agy-run-policy.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hooks-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));
let sequence = 0;
const say = (value: object) => `echo '${JSON.stringify(value)}'`;
const note = (event: string, additionalContext: string) => say({ hookSpecificOutput: { hookEventName: event, additionalContext } });

type Setup = { native?: object; outcome?: 'pass' | 'fail'; resumed?: boolean };
/** One guarded run in bypass mode; `scripts`: Claude event → what the member's hook does after noting that it ran. */
async function start(scripts: Record<string, string>, { native, outcome = 'pass', resumed = false }: Setup = {}) {
  const dir = path.join(root, `run-${sequence += 1}`);
  const [home, claudeHome, log] = [path.join(dir, 'home'), path.join(dir, 'claude'), path.join(dir, 'log')];
  const command = (event: string) => `cat >> '${log}'; echo >> '${log}'; ${scripts[event]}`;
  fs.mkdirSync(path.join(claudeHome, '.claude'), { recursive: true });
  fs.mkdirSync(path.join(home, '.gemini', 'config'), { recursive: true });
  if (native) fs.writeFileSync(path.join(home, '.gemini', 'config', 'hooks.json'), JSON.stringify(native).replaceAll('SAME', JSON.stringify(command('Stop')).slice(1, -1)));
  const hooks = Object.fromEntries(Object.keys(scripts).map((event) => [event, [{ hooks: [{ type: 'command', command: command(event) }] }]]));
  fs.writeFileSync(path.join(claudeHome, '.claude', 'settings.json'), JSON.stringify({ hooks }));
  const sent: any[] = [];
  const notices: string[] = [];
  let cancelled = 0;
  const policy = await openAgyRunPolicy({ userId: 7, cwd: dir, env: { HOME: home }, command: '/agy', binaryId: 'id', resumed, notice: (text: string) => notices.push(text),
    writer: { userId: 7, send: (frame: any) => sent.push(frame) }, request: { permissionMode: 'bypassPermissions' } }, {
    managedSettingsDir: path.join(dir, 'none'), probe: async () => ({ outcome }),
    claudeEnv: () => ({ HOME: claudeHome, CLAUDE_CONFIG_DIR: path.join(claudeHome, '.claude'), PATH: '/usr/bin:/bin' }) });
  after(() => policy?.dispose());
  const file = policy ? path.join(policy.args[3], '.agents', 'hooks.json') : null;
  const answered = policy ? fs.readdirSync(policy.env.NASSAJ_AGY_POLICY_DIR) : [];
  const installed: Record<string, any[]>[] = file ? Object.values(JSON.parse(fs.readFileSync(file, 'utf8'))) : [];
  /** Where agy keeps a conversation's transcript (measured on 1.6.1, also with its own `--cli_dir_name`). */
  const transcriptOf = (conversation: string) => path.join(home, '.gemini', 'antigravity-cli', 'brain', conversation, '.system_generated', 'logs', 'transcript.jsonl');
  const reply = (content: string) => `${JSON.stringify({ type: 'PLANNER_RESPONSE', content })}\n`;
  for (const [conversation, text] of [['c', 'last words'], ['other', 'OTHER-SECRET']]) {
    fs.mkdirSync(path.dirname(transcriptOf(conversation)), { recursive: true });
    fs.writeFileSync(transcriptOf(conversation), reply('old') + reply(text));
  }
  /** What agy's hooks for `event` answer: `conversation` 'c' is the chat, any other a sub-agent. */
  async function fire(event: string, extra: object = {}, conversation = 'c') {
    const payload = JSON.stringify({ hookEventName: event, conversationId: conversation, rootConversationId: 'c', cwd: dir, transcriptPath: transcriptOf(conversation), artifactDirectoryPath: dir, ...extra });
    let answer: any = null;
    for (const entry of installed.flatMap((named) => named[event] ?? []).flatMap((group) => group.hooks ?? [group])) {
      const child = spawn('/bin/sh', ['-c', entry.command], { env: { ...process.env, ...policy?.env }, stdio: ['pipe', 'pipe', 'ignore'] });
      let out = '';
      child.stdout.on('data', (chunk) => { out += chunk; });
      child.stdin.end(payload);
      await once(child, 'close');
      answer = JSON.parse(out);
    }
    return answer;
  }
  const runs = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : []);
  return { dir, transcriptOf, reply, policy, fire, runs, sent, notices, installed: Object.keys(installed[0] ?? {}).filter((event) => event === 'PreToolUse' || answered.includes(event)).sort(), cancelled: () => cancelled,
    lines: () => sent.filter((frame) => frame.kind === 'status').map((frame) => frame.text),
    open: () => policy!.open({ conversationId: 'c', prompt: 'hi', cancel: () => { cancelled += 1; } }) };
}
const call = (id: string, name = 'run_command', args: object = { CommandLine: 'ls', WaitMsBeforeAsync: 1, toolSummary: 'x' }) => ({ toolCall: { id, name, args } });
const DONE = { terminationReason: 'NO_TOOL_CALL', fullyIdle: true };

test('only the agy hooks the member\'s Claude hooks need are answered; none without hooks', async () => {
  assert.deepEqual((await start({ PreToolUse: 'true' })).installed, ['PostInvocation', 'PostToolUse', 'PreToolUse']);
  assert.deepEqual((await start({ Stop: 'true' })).installed, ['PreToolUse', 'Stop']);
  assert.deepEqual((await start({ SessionEnd: 'true' })).installed, ['PreToolUse']);
  assert.equal((await start({})).policy, null);
});

test('where the check failed, hooks that can hold a chat back refuse it by name; for the others the member is told', async () => {
  for (const event of ['UserPromptSubmit', 'Stop', 'SubagentStop', 'PostToolUse']) {
    await assert.rejects(start({ [event]: 'true', SessionEnd: 'true' }, { outcome: 'fail' }),
      (error: any) => error.code === 'agy_policy_update_required' && error.message.includes(event) && !error.message.includes('SessionEnd'), event);
  }
  const run = await start({ SessionStart: 'true', SessionEnd: 'true' }, { outcome: 'fail' });
  assert.equal(run.policy, null);
  assert.equal(run.notices.length, 1);
  assert.match(run.notices[0], /SessionStart, SessionEnd.* \/ .*SessionStart, SessionEnd/u);
  assert.deepEqual((await start({ SessionEnd: 'true' })).notices, []);
});

test('what the hooks say goes to the conversation it belongs to, once', async () => {
  const run = await start({ SessionStart: note('SessionStart', 'S-NOTE'), PostToolUse: note('PostToolUse', 'T-NOTE'), PostToolUseFailure: 'echo wrong >&2; exit 2' }, { resumed: true });
  assert.deepEqual(await run.open(), { blocked: false, reason: undefined });
  assert.equal(run.runs()[0].source, 'resume');
  const first = await run.fire('PreInvocation');
  assert.match(first.injectSteps[0].ephemeralMessage, /S-NOTE/u);
  assert.deepEqual(await run.fire('PreInvocation'), {});
  assert.deepEqual(await run.fire('PreToolUse', call('1'), 'kid'), { decision: 'auto_approve' });
  assert.deepEqual(await run.fire('PostToolUse', { ...call('1'), result: 'Command exited with code 0.\nout', error: '' }, 'kid'), {});
  assert.deepEqual(await run.fire('PreInvocation'), {}, 'a sub-agent\'s note is not the chat\'s');
  assert.match((await run.fire('PreInvocation', {}, 'kid')).injectSteps[0].ephemeralMessage, /T-NOTE/u);
  await run.fire('PreToolUse', call('2'));
  await run.fire('PostToolUse', { ...call('2'), result: 'Command exited with code 3.\n', error: '' });
  assert.match((await run.fire('PreInvocation')).injectSteps[0].ephemeralMessage, /wrong/u);
  assert.deepEqual(run.runs().map((one) => [one.hook_event_name, one.agent_id]), [['SessionStart', undefined], ['PostToolUse', 'kid'], ['PostToolUseFailure', undefined]]);
  await run.fire('PostToolUse', { ...call('never-allowed'), result: 'x', error: '' });
  assert.equal(run.runs().length, 3, 'a call that was not allowed runs no hook');
});

test('continue:false ends the chat\'s turn as finished, and a sub-agent alone', async () => {
  const run = await start({ PostToolUse: say({ continue: false, stopReason: 'ENOUGH' }), Stop: 'true', SubagentStop: 'true' });
  await run.open();
  await run.fire('PreToolUse', call('1'), 'kid');
  await run.fire('PostToolUse', { ...call('1'), result: 'x', error: '' }, 'kid');
  assert.deepEqual([await run.fire('PostInvocation'), await run.fire('PostInvocation', {}, 'kid')], [{}, { terminationBehavior: 'terminate' }]);
  assert.deepEqual([run.policy!.endedByHook(), run.cancelled(), run.lines()], [false, 0, []]);
  await run.fire('PreToolUse', call('2'));
  await run.fire('PostToolUse', { ...call('2'), result: 'x', error: '' });
  assert.deepEqual(await run.fire('PostInvocation'), { terminationBehavior: 'terminate' });
  assert.deepEqual([run.policy!.endedByHook(), run.cancelled(), run.lines()], [true, 1, ['ENOUGH']]);
  assert.deepEqual(await run.fire('Stop', DONE), {});
  assert.ok(run.runs().every((one) => one.hook_event_name === 'PostToolUse'), 'no Stop hook after it');
});

test('Stop and SubagentStop send their own agent back, 8 times each; nobody after the turn is over', async () => {
  const run = await start({ Stop: 'echo again >&2; exit 2', SubagentStop: 'echo kid-again >&2; exit 2' });
  await run.open();
  for (let i = 0; i < 8; i += 1) assert.match((await run.fire('Stop', DONE)).reason, /Stop hook feedback:\nagain/u);
  assert.deepEqual(await run.fire('Stop', DONE), {});
  assert.match((await run.fire('Stop', DONE, 'kid')).reason, /kid-again/u);
  assert.deepEqual([run.runs()[0].last_assistant_message, run.runs()[0].stop_hook_active, run.runs()[1].stop_hook_active], ['last words', false, true]);
  assert.ok(!run.lines().join().includes('kid-again'), 'a sub-agent\'s hook text is not shown in the chat');
  const before = run.runs().length;
  run.policy!.end();
  assert.deepEqual([await run.fire('Stop', DONE, 'kid2'), run.runs().length], [{}, before]);
});

test('a failed turn runs StopFailure, then SessionEnd', async () => {
  const run = await start({ Stop: 'true', StopFailure: 'true', SessionEnd: 'true' });
  await run.open();
  assert.deepEqual(await run.fire('Stop', { terminationReason: 'ERROR', error: 'Error 400' }), {});
  run.policy!.finish(null);
  for (let i = 0; i < 100 && run.runs().length < 2; i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(run.runs().map((one) => [one.hook_event_name, one.last_assistant_message]), [['StopFailure', 'Error 400'], ['SessionEnd', undefined]]);
});

test('a hook that is also in agy\'s own files still runs here, since agy does not obey its answer', async () => {
  const run = await start({ Stop: 'echo again >&2; exit 2' }, { native: { mine: { Stop: [{ command: 'SAME' }] } } });
  await run.open();
  assert.match((await run.fire('Stop', DONE)).reason, /again/u);
});

test('a Stop hook gets the reply only from this conversation\'s own transcript, never through a link or another path', async () => {
  const run = await start({ Stop: 'true' });
  await run.open();
  const [own, other, outside] = [run.transcriptOf('c'), run.transcriptOf('other'), path.join(run.dir, 'outside.jsonl')];
  fs.writeFileSync(outside, run.reply('OUTSIDE-SECRET'));
  const heard = async (extra: object = {}) => { await run.fire('Stop', { ...DONE, ...extra }); return run.runs().at(-1).last_assistant_message; };
  assert.equal(await heard(), 'last words');
  assert.equal(await heard({ transcriptPath: outside }), '', 'a path outside agy\'s conversations');
  assert.equal(await heard({ transcriptPath: other }), '', 'another conversation');
  assert.equal(await heard({ transcriptPath: outside, conversationId: '..', rootConversationId: '..' }), '', 'a conversation id that leaves the folder');
  assert.equal(await heard({ transcriptPath: undefined }), '', 'no path');
  fs.rmSync(own);
  fs.symlinkSync(other, own);
  assert.equal(await heard(), '', 'a symlink to another conversation');
  fs.rmSync(own);
  fs.linkSync(other, own);
  assert.equal(await heard(), '', 'a hard link to another conversation');
});

test('a FIFO in place of the transcript does not hold the turn', { timeout: 20_000 }, async () => {
  const run = await start({ Stop: 'true' });
  await run.open();
  const own = run.transcriptOf('c');
  fs.rmSync(own);
  execFileSync('mkfifo', [own]);
  // Lets a reader that waits on the FIFO go, so a failure here cannot hang the file.
  const release = setTimeout(() => fs.closeSync(fs.openSync(own, fs.constants.O_RDWR | fs.constants.O_NONBLOCK)), 5000);
  const started = Date.now();
  await run.fire('Stop', DONE);
  clearTimeout(release);
  assert.ok(Date.now() - started < 4000, 'the hook answered without waiting for a writer');
  assert.equal(run.runs().at(-1).last_assistant_message, '');
});

/** The Stop hook's `last_assistant_message` for a payload, and the lines the server logged about it. */
async function hear(run: Awaited<ReturnType<typeof start>>, extra: object = {}, conversation = 'c') {
  const warn = mock.method(console, 'warn', () => {});
  try {
    await run.fire('Stop', { ...DONE, ...extra }, conversation);
    return { text: run.runs().at(-1).last_assistant_message, logged: warn.mock.calls.map((one) => one.arguments) };
  } finally { warn.mock.restore(); }
}
const REFUSED = '[Antigravity] hook transcript refused';
const kidId = (n: number) => `21500000-0000-4000-8000-${String(n).padStart(12, '0')}`;
/** Records `kid` under `parent` as agy does (measured on 1.6.3), with a reply of its own. */
function spawnKid(run: Awaited<ReturnType<typeof start>>, parent: string, kid: string) {
  const record = path.join(path.dirname(path.dirname(run.transcriptOf(parent))), 'subagents', `${kid}.json`);
  fs.mkdirSync(path.dirname(record), { recursive: true });
  fs.writeFileSync(record, JSON.stringify({ conversationId: kid }));
  fs.mkdirSync(path.dirname(run.transcriptOf(kid)), { recursive: true });
  fs.writeFileSync(run.transcriptOf(kid), run.reply(`words of ${kid}`));
}

test('a refused transcript is logged once with its reason alone; the hook still runs', async () => {
  const run = await start({ Stop: 'true' });
  await run.open();
  const own = run.transcriptOf('c');
  assert.deepEqual(await hear(run), { text: 'last words', logged: [] });
  const outside = path.join(run.dir, 'transcript.jsonl');
  fs.writeFileSync(outside, run.reply('OUTSIDE-SECRET'));
  const refusal = (reason: string) => ({ text: '', logged: [[REFUSED, { reason }]] });
  assert.deepEqual(await hear(run, { transcriptPath: outside }), refusal('outside_tree'));
  assert.deepEqual(await hear(run, { transcriptPath: run.transcriptOf('other') }), refusal('outside_tree'));
  assert.deepEqual(await hear(run, { transcriptPath: undefined }), refusal('name_mismatch'));
  fs.rmSync(own);
  assert.deepEqual(await hear(run), refusal('missing'));
  fs.symlinkSync(run.transcriptOf('other'), own);
  assert.deepEqual(await hear(run), refusal('symlink'));
  assert.equal(run.runs().length, 6, 'every Stop hook ran');
});

test('only agy\'s two transcript files are read', async () => {
  const run = await start({ Stop: 'true' });
  await run.open();
  const logs = path.dirname(run.transcriptOf('c'));
  for (const name of ['transcript_full.jsonl', 'notes.jsonl']) fs.writeFileSync(path.join(logs, name), run.reply(`from ${name}`));
  assert.equal((await hear(run, { transcriptPath: path.join(logs, 'transcript_full.jsonl') })).text, 'from transcript_full.jsonl');
  assert.deepEqual(await hear(run, { transcriptPath: path.join(logs, 'notes.jsonl') }),
    { text: '', logged: [[REFUSED, { reason: 'name_mismatch' }]] });
  const nested = path.join(logs, 'deeper', 'transcript.jsonl');
  fs.mkdirSync(path.dirname(nested));
  fs.writeFileSync(nested, run.reply('from deeper'));
  assert.equal((await hear(run, { transcriptPath: nested })).text, '');
});

test('a payload cannot name a conversation that is not this run\'s', async () => {
  const run = await start({ Stop: 'true', SubagentStop: 'true' });
  await run.open();
  const refused = { text: '', logged: [[REFUSED, { reason: 'not_this_run' }]] };
  assert.deepEqual(await hear(run, {}, 'other'), refused, 'as a sub-agent');
  assert.deepEqual(await hear(run, { rootConversationId: 'other' }, 'other'), refused, 'as the chat itself');
  assert.deepEqual((await hear(run)).text, 'last words', 'the run goes on');
});

test('a sub-agent\'s SubagentStop gets its reply, at any depth and also when an earlier turn started it', async () => {
  const run = await start({ SubagentStop: 'true' }, { resumed: true });
  const [kid, grandchild, stranger] = [kidId(1), kidId(2), kidId(3)];
  spawnKid(run, 'c', kid);
  spawnKid(run, kid, grandchild);
  spawnKid(run, grandchild, kid);
  spawnKid(run, 'other', stranger);
  await run.open();
  assert.deepEqual(await hear(run, {}, kid), { text: `words of ${kid}`, logged: [] });
  assert.deepEqual(await hear(run, {}, grandchild), { text: `words of ${grandchild}`, logged: [] });
  assert.deepEqual(await hear(run, {}, stranger), { text: '', logged: [[REFUSED, { reason: 'not_this_run' }]] });
  spawnKid(run, 'c', '..');
  assert.deepEqual(await hear(run, {}, '..'), { text: '', logged: [[REFUSED, { reason: 'not_this_run' }]] }, 'a record named `...json` names no conversation');
});

test('looking for a sub-agent stops after a few thousand records and says why; the chat itself is not looked for', { timeout: 60_000 }, async () => {
  const run = await start({ Stop: 'true', SubagentStop: 'true' });
  await run.open();
  const [kid, deep] = [kidId(1), kidId(2)];
  spawnKid(run, 'c', kid);
  spawnKid(run, kid, deep);
  assert.equal((await hear(run, {}, deep)).text, `words of ${deep}`);
  const records = path.join(path.dirname(path.dirname(run.transcriptOf(kid))), 'subagents');
  fs.rmSync(path.join(records, `${deep}.json`));
  for (let n = 10; n < 6010; n += 1) fs.writeFileSync(path.join(records, `${kidId(n)}.json`), '');
  assert.deepEqual(await hear(run, {}, deep), { text: '', logged: [[REFUSED, { reason: 'too_many_subagents' }]] });
  assert.deepEqual(await hear(run), { text: 'last words', logged: [] });
});

test('before the run knows its conversation a Stop hook still runs, without a reply, and the log says why', async () => {
  const run = await start({ Stop: 'true' });
  assert.deepEqual(await hear(run), { text: '', logged: [[REFUSED, { reason: 'not_this_run' }]] });
});

test('a reply agy cut in transcript.jsonl reaches the hook whole; without the full file it stays cut', async () => {
  const run = await start({ Stop: 'true' });
  await run.open();
  const full = agyStep(4, 'PLANNER_RESPONSE', { content: `start ${'x'.repeat(5000)} end` });
  const cut = cutStep(full);
  const own = run.transcriptOf('c');
  fs.writeFileSync(own, toJsonl([cut]));
  assert.equal((await hear(run)).text, cut.content);
  fs.writeFileSync(path.join(path.dirname(own), 'transcript_full.jsonl'), toJsonl([full]));
  assert.equal((await hear(run)).text, full.content);
});

test('a refused full file leaves the reply cut and is logged once, with the reason alone', async () => {
  const run = await start({ Stop: 'true' });
  await run.open();
  const cut = cutStep(agyStep(4, 'PLANNER_RESPONSE', { content: `start ${'x'.repeat(5000)} end` }));
  const own = run.transcriptOf('c');
  fs.writeFileSync(own, toJsonl([cut]));
  assert.deepEqual(await hear(run), { text: cut.content, logged: [] }, 'older agy versions write no full file');
  fs.symlinkSync(run.transcriptOf('other'), path.join(path.dirname(own), 'transcript_full.jsonl'));
  assert.deepEqual(await hear(run), { text: cut.content, logged: [['[Antigravity] full transcript refused', { reason: 'symlink' }]] });
  assert.deepEqual(await hear(run), { text: cut.content, logged: [] });
});

test('a brain folder that is a link (shared brain) serves its own conversations, by either path', async () => {
  const run = await start({ Stop: 'true', SubagentStop: 'true' });
  const brains = path.resolve(run.transcriptOf('c'), '../../../..');
  const shared = path.join(run.dir, 'operator-brain');
  spawnKid(run, 'c', kidId(1));
  fs.renameSync(brains, shared);
  fs.symlinkSync(shared, brains);
  await run.open();
  const real = path.join(shared, path.relative(brains, run.transcriptOf('c')));
  assert.deepEqual(await hear(run), { text: 'last words', logged: [] });
  assert.deepEqual(await hear(run, { transcriptPath: real }), { text: 'last words', logged: [] });
  assert.equal((await hear(run, {}, kidId(1))).text, `words of ${kidId(1)}`);
  assert.equal((await hear(run, { transcriptPath: path.join(shared, path.relative(brains, run.transcriptOf('other'))) })).text, '');
});
