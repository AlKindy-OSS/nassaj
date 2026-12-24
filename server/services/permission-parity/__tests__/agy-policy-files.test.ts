/** ADR-275 S7 (T-2261): the files of a guarded agy run, and its hooks when something is broken. */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

import { AGY_ASK_EVERYTHING, agyCliHome, agyHooksFolder, agyPolicySettings, createAgyPolicyFolder, sweepAgyPolicyFolders } from '../agy-policy-files.js';
import { startAgyRunGuard } from '../agy-run-guard.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-files-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));
const homeWith = (name: string, settings?: string) => {
  const home = path.join(root, name);
  fs.mkdirSync(agyCliHome(home), { recursive: true });
  if (settings !== undefined) fs.writeFileSync(path.join(agyCliHome(home), 'settings.json'), settings);
  return home;
};
const folderIn = (home: string) => fs.readdirSync(agyCliHome(home)).filter((name) => /^nassaj-policy-\d/u.test(name)).sort();
type Decision = { decision: 'allow' | 'deny'; reason?: string };

/** Runs one hook of a guard's folder as agy does; resolves with its parsed answer. */
async function runHook(env: Record<string, string>, script: 'ask' | 'guard', payload: string) {
  const child = spawn('/bin/sh', [path.join(env.NASSAJ_AGY_POLICY_DIR, script)], { stdio: ['pipe', 'pipe', 'ignore'] });
  let out = '';
  child.stdout.on('data', (chunk) => { out += chunk; });
  child.stdin.on('error', () => {});
  child.stdin.end(payload);
  const [code] = await once(child, 'close');
  return { code, ...JSON.parse(out) as { decision: string; reason?: string } };
}
const payload = (id: string, args: object = { CommandLine: 'ls' }) => JSON.stringify({ hookEventName: 'PreToolUse', conversationId: 'c',
  rootConversationId: 'c', cwd: '/', toolCall: { id, name: 'run_command', args } });

test('the settings keep the member\'s model, trusted folders and deny rules, and ask about everything else', () => {
  const member = { model: 'm', trustedWorkspaces: ['/a'], toolPermission: 'always-proceed', approvalMode: 'x', sandbox: true,
    permissions: { allow: ['command(*)'], deny: ['command(rm)', 5], ask: ['mcp(a)'] } };
  assert.deepEqual(agyPolicySettings(member), { model: 'm', trustedWorkspaces: ['/a'], toolPermission: 'request-review',
    permissions: { allow: [], deny: ['command(rm)'], ask: [...AGY_ASK_EVERYTHING] } });
});

test('the folder is private and gone after the run; the member\'s settings are not touched', () => {
  const home = homeWith('a', '{"model":"m"}');
  const folder = createAgyPolicyFolder({ home, socketPath: '/none', innerMs: 1, askTimeoutSec: 2 });
  const [name] = folderIn(home);
  assert.equal(fs.statSync(path.join(agyCliHome(home), name)).mode & 0o777, 0o700);
  assert.deepEqual(folder.args.slice(0, 2), ['--cli_dir_name', name]);
  const hooks = Object.keys(JSON.parse(fs.readFileSync(path.join(folder.args[3], '.agents', 'hooks.json'), 'utf8')));
  const others = ['a', '~zzz', 'خطاف', '\u{10FFFF}z'];
  assert.deepEqual([...hooks, ...others].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b))), [hooks[0], ...others, hooks[1]],
    'in agy\'s byte order ours run first and last');
  folder.remove();
  assert.deepEqual([folderIn(home), fs.readFileSync(path.join(agyCliHome(home), 'settings.json'), 'utf8')], [[], '{"model":"m"}']);
});

test('agy settings that cannot be read stop the launch and leave nothing', () => {
  for (const [name, text] of [['b1', '{broken'], ['b2', '[]']]) {
    const home = homeWith(name, text);
    assert.throws(() => createAgyPolicyFolder({ home, socketPath: '/none', innerMs: 1, askTimeoutSec: 2 }));
    assert.deepEqual(folderIn(home), []);
  }
});

test('only our folders whose server is gone are swept', () => {
  const home = homeWith('c');
  const gone = spawnSync('true').pid;
  const cliHome = agyCliHome(home);
  const keep = [`nassaj-policy-${process.pid}-00000000`, 'nassaj-policy-mine', `x-nassaj-policy-${gone}-00000000`, 'brain'];
  for (const name of [...keep, `nassaj-policy-${gone}-00000000`]) fs.mkdirSync(path.join(cliHome, name));
  fs.symlinkSync(path.join(cliHome, 'brain'), path.join(cliHome, `nassaj-policy-${gone}-11111111`));
  sweepAgyPolicyFolders(cliHome);
  assert.deepEqual(fs.readdirSync(cliHome).sort(), [...keep, `nassaj-policy-${gone}-11111111`].sort());
});

test('an allowed call passes both hooks once; a changed, repeated or undecided one does not', async () => {
  const guard = await startAgyRunGuard({ home: homeWith('d'), times: { innerMs: 5000, outerSec: 10 }, decide: async (call: any): Promise<Decision> => (
    call.tool_input.args.CommandLine === 'ls' ? { decision: 'allow' } : { decision: 'deny', reason: 'say "no"\n' }) });
  try {
    const options = [{ kind: 'allow_once', optionId: 'yes' }, { kind: 'reject_once', optionId: 'no' }];
    const answer = (toolCallId: string, args: object, name = 'run_command') => (guard.answer({ toolCall: { toolCallId, name, args }, options }) as any).outcome.optionId;
    assert.equal(guard.observe({ toolCallId: '1', status: 'completed' }), false);
    assert.equal((await runHook(guard.env, 'guard', payload('1'))).decision, 'deny', 'nothing was decided yet');
    assert.deepEqual(await runHook(guard.env, 'ask', payload('1')), { code: 0, decision: 'auto_approve' });
    assert.equal((await runHook(guard.env, 'guard', payload('1', { CommandLine: 'ls -a' }))).decision, 'deny', 'another payload');
    assert.equal((await runHook(guard.env, 'guard', payload('1'))).decision, 'auto_approve');
    assert.equal((await runHook(guard.env, 'guard', payload('1'))).decision, 'deny', 'a mark works once');
    assert.deepEqual([answer('1', { CommandLine: 'ls' }), answer('1', { CommandLine: 'rm' }), answer('1', { CommandLine: 'ls' }, 'write_file'), answer('2', { CommandLine: 'ls' })],
      ['yes', 'no', 'no', 'no']);
    assert.equal(guard.observe({ toolCallId: '1', status: 'completed' }), true);
    assert.deepEqual(await runHook(guard.env, 'ask', payload('1', { CommandLine: 'rm' })), { code: 0, decision: 'deny', reason: 'say "no"\n' });
    assert.equal(answer('1', { CommandLine: 'ls' }), 'no', 'a later denial of the same id takes the allow back');
    await runHook(guard.env, 'ask', JSON.stringify({ ...JSON.parse(payload('9')), conversationId: 'kid' }));
    assert.deepEqual([answer('9', { CommandLine: 'ls' }), answer('kid:9', { CommandLine: 'ls' })], ['no', 'yes']);
  } finally { guard.close(); }
});

test('no server, a hung server and a client that cannot start are denials in agy\'s own format', async () => {
  const guard = await startAgyRunGuard({ home: homeWith('e'), times: { innerMs: 300, outerSec: 10 }, decide: () => new Promise<Decision>(() => {}) });
  assert.equal((await runHook(guard.env, 'ask', payload('1'))).decision, 'deny');
  guard.close();
  const orphan = createAgyPolicyFolder({ home: homeWith('f'), socketPath: '/nowhere/s', innerMs: 2000, askTimeoutSec: 5 });
  assert.equal((await runHook(orphan.env, 'ask', payload('1'))).decision, 'deny');
  const file = path.join(orphan.env.NASSAJ_AGY_POLICY_DIR, 'ask');
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replaceAll(process.execPath, '/bin/false'));
  assert.deepEqual(await runHook(orphan.env, 'ask', payload('1')), { code: 0, decision: 'deny', reason: 'Nassaj: the permission check failed; the call was denied.' });
  orphan.remove();
});

/** The commands of every hook in the member's hooks folder for `event`, in agy's order. */
function installedCommands(home: string, event = 'PreToolUse'): string[] {
  const hooks = JSON.parse(fs.readFileSync(path.join(agyHooksFolder(home), '.agents', 'hooks.json'), 'utf8'));
  return Object.values<any>(hooks).flatMap((named) => named[event] ?? []).flatMap((group: any) => group.hooks ?? [group]).map((hook: any) => hook.command);
}
/** Runs an installed command as an agy process with `env` does. */
const runInstalled = (command: string, env: Record<string, string>, input = payload('1')) => (
  JSON.parse(spawnSync('/bin/sh', ['-c', command], { env: { PATH: '/usr/bin:/bin', ...env }, input, encoding: 'utf8' }).stdout));

test('B-2165: every run has the same hooks folder; each agy process gets the answers of its own run', () => {
  const home = homeWith('g');
  const input = { home, socketPath: '/none', innerMs: 1, askTimeoutSec: 2, events: ['Stop'] };
  const say = (word: string) => (_name: string, _script: string) => `echo '{"decision":"deny","reason":"${word}"}'\n`;
  const first = createAgyPolicyFolder({ ...input, wrapScript: say('first') });
  const before = installedCommands(home);
  const second = createAgyPolicyFolder({ ...input, events: [], wrapScript: say('second') });
  assert.deepEqual([first.args[3], second.args[3]], [agyHooksFolder(home), agyHooksFolder(home)]);
  assert.deepEqual(installedCommands(home), before, 'a second launch changes no command');
  for (const command of before) {
    assert.deepEqual([first, second].map((run) => runInstalled(command, run.env).reason), ['first', 'second']);
    assert.deepEqual(runInstalled(command, {}), {}, 'the member\'s own agy: no decision');
    for (const dir of ['/nowhere', home]) assert.equal(runInstalled(command, { NASSAJ_AGY_POLICY_DIR: dir }).decision, 'deny', dir);
  }
  const asks = (event: string, env: Record<string, string>) => {
    const script = path.join(env.NASSAJ_AGY_POLICY_DIR ?? '/nowhere', event);
    if (fs.existsSync(script)) fs.writeFileSync(script, `echo '{"asked":true}'`);
    return runInstalled(installedCommands(home, event)[0], env);
  };
  assert.deepEqual([asks('Stop', first.env), asks('PostToolUse', first.env), asks('Stop', second.env), asks('Stop', {})], [{ asked: true }, {}, {}, {}],
    'an event the run does not need goes on without asking it');
  assert.equal(before.some((command) => command.includes('/nassaj-policy-')), false, 'no path of a run is written there');
  first.remove();
  assert.deepEqual(before.map((command) => runInstalled(command, first.env).decision), ['deny', 'deny'], 'a run that is over allows nothing');
  assert.deepEqual(before.map((command) => runInstalled(command, second.env).reason), ['second', 'second'], 'the other run keeps its checks');
  second.remove();
  assert.deepEqual([folderIn(home), installedCommands(home)], [[], before], 'the hooks folder stays: another server may have a run that needs it');
});

test('B-2165: the hooks folder is written anew at each launch, whatever stands in its place', () => {
  const home = homeWith('h');
  const elsewhere = path.join(root, 'elsewhere');
  fs.mkdirSync(path.join(elsewhere, '.agents'), { recursive: true });
  const names = () => Object.keys(JSON.parse(fs.readFileSync(path.join(agyHooksFolder(home), '.agents', 'hooks.json'), 'utf8')));
  fs.mkdirSync(path.join(agyHooksFolder(home), '.agents'), { recursive: true });
  fs.writeFileSync(path.join(agyHooksFolder(home), '.agents', 'hooks.json'), '{"old":{}}');
  const first = createAgyPolicyFolder({ home, socketPath: '/none', innerMs: 1, askTimeoutSec: 2 });
  const known = names();
  assert.equal(known.length, 2);
  const second = createAgyPolicyFolder({ home, socketPath: '/none', innerMs: 1, askTimeoutSec: 2 });
  assert.equal(names().some((name) => known.includes(name)), false, 'the names cannot be known ahead');
  first.remove();
  second.remove();
  fs.rmSync(agyHooksFolder(home), { recursive: true });
  fs.symlinkSync(elsewhere, agyHooksFolder(home));
  const third = createAgyPolicyFolder({ home, socketPath: '/none', innerMs: 1, askTimeoutSec: 2 });
  assert.deepEqual([fs.lstatSync(agyHooksFolder(home)).isDirectory(), fs.statSync(agyHooksFolder(home)).mode & 0o777], [true, 0o700]);
  assert.deepEqual(fs.readdirSync(path.join(elsewhere, '.agents')), [], 'a link is not followed');
  third.remove();
});
