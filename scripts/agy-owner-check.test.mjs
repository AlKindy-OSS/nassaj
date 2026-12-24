/**
 * ADR-275 S7 (T-2261), in the owner's words: «أمر واحد يجهّز حساب التجربة ويفحص ويخبرني بالنتيجة».
 * The real script with a stand-in for agy's sign-in and for the check itself.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

import { ownerCheck, removeTestHome } from './agy-owner-check.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-owner-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
const script = (name, body) => {
  const file = path.join(dir, name);
  fs.writeFileSync(file, body, { mode: 0o755 });
  return file;
};
const log = path.join(dir, 'log');
const lines = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : []);
const agy = script('agy', `#!/bin/sh
echo "$* HOME=$HOME KEY=$GEMINI_API_KEY UPDATE=$AGY_CLI_DISABLE_AUTO_UPDATE FILE=$AGY_CLI_FORCE_FILE_TOKEN_STORAGE" >> '${log}'
T="$HOME/.gemini/antigravity-cli"
case "$*" in
  "login --status") [ -s "$T/antigravity-oauth-token" ];;
  "login --no-browser") [ -e '${dir}/refuse' ] && exit 1; mkdir -p "$T"; echo secret-token > "$T/antigravity-oauth-token";;
  acp*) echo "$$ $PPID $AGY_CLI_DISABLE_AUTO_UPDATE $AGY_CLI_FORCE_FILE_TOKEN_STORAGE" > '${dir}/pids'; exec sleep 60;;
esac
`);
const check = (name, code) => script(name, `
import fs from 'node:fs';
fs.appendFileSync(${JSON.stringify(log)}, 'check HOME=' + process.env.AGY_ACP_LIVE_HOME + ' ' + process.argv.slice(2) + '\\n');
fs.writeFileSync(process.env.AGY_ACP_LIVE_REPORT, '{}');
console.error('agy noise');
console.log('verdict\\nالنتيجة ${code}');
process.exit(${code});
`);
const passing = check('pass.mjs', 0);
const failing = check('fail.mjs', 1);

/** One run; resolves with what the owner saw. */
async function run({ root, checkScript = passing, remove = false }) {
  fs.rmSync(log, { force: true });
  let seen = '';
  const code = await ownerCheck({ root, agy, checkScript, print: (text) => { seen += `${text}\n`; }, askRemove: async () => remove });
  return { code, seen, log: lines() };
}

test('first run: private home, one sign-in, the check, the verdict last, no secret shown', async () => {
  const root = path.join(dir, 'one');
  process.env.GEMINI_API_KEY = 'must-not-leak';
  const first = await run({ root, checkScript: failing });
  delete process.env.GEMINI_API_KEY;
  assert.deepEqual([first.code, first.log], [1, [
    `login --no-browser HOME=${root}/home KEY= UPDATE=true FILE=true`, `login --status HOME=${root}/home KEY= UPDATE=true FILE=true`, `check HOME=${root}/home --i-am-using-a-test-account`]]);
  assert.equal(fs.statSync(root).mode & 0o777, 0o700);
  assert.match(first.seen, /النتيجة 1\s*$/u, 'the Arabic verdict is the last line');
  assert.doesNotMatch(first.seen, /secret-token|agy noise/u);
  assert.match(fs.readFileSync(path.join(root, 'last-run.log'), 'utf8'), /agy noise/u);
});

test('run again: no second sign-in; a leftover card and lock of a killed run do not stop it', async () => {
  const root = path.join(dir, 'one');
  const plugin = path.join(root, 'home', '.gemini', 'config', 'plugins', 'nassaj');
  fs.mkdirSync(plugin, { recursive: true });
  fs.writeFileSync(path.join(root, 'running'), '1');
  const again = await run({ root });
  assert.deepEqual([again.code, again.log.map((line) => line.split(' HOME')[0])], [0, ['login --status', 'check']]);
  assert.deepEqual([fs.existsSync(plugin), fs.existsSync(path.join(root, 'running')), fs.existsSync(root)], [false, false, true]);
});

test('the test account goes when he says so, and only after a passed check', async () => {
  const root = path.join(dir, 'two');
  assert.equal((await run({ root, checkScript: failing, remove: true })).code, 1);
  assert.equal(fs.existsSync(root), true, 'a failed check keeps the account for the next try');
  const passed = await run({ root, remove: true });
  assert.deepEqual([passed.code, fs.existsSync(root)], [0, false]);
  assert.match(passed.seen, /النتيجة 0\s*$/u);
});

test('a sign-in that did not finish runs no check', async () => {
  fs.writeFileSync(path.join(dir, 'refuse'), '');
  const stopped = await run({ root: path.join(dir, 'three') });
  fs.rmSync(path.join(dir, 'refuse'));
  assert.equal(stopped.code, 1);
  assert.ok(stopped.log.every((line) => !line.startsWith('check')));
  assert.match(stopped.seen, /[\u0600-\u06ff]\s*$/u);
});

test('a second run at the same time, a link and a folder of somebody else are refused', async () => {
  const root = path.join(dir, 'four');
  fs.mkdirSync(root, { mode: 0o700 });
  fs.writeFileSync(path.join(root, 'running'), String(process.pid));
  assert.equal((await run({ root })).code, 1);
  assert.throws(() => removeTestHome(root));
  const victim = path.join(dir, 'victim');
  fs.mkdirSync(victim);
  fs.symlinkSync(victim, path.join(dir, 'link'));
  assert.equal((await run({ root: path.join(dir, 'link') })).code, 1);
  assert.throws(() => removeTestHome(path.join(dir, 'link')));
  assert.deepEqual(fs.readdirSync(victim), []);
});

test('a link in place of the home, or inside it, is refused and its target stays whole', async () => {
  for (const [name, link] of [['five', 'home'], ['six', 'home/.gemini'], ['seven', 'home/.gemini/config/plugins']]) {
    const root = path.join(dir, name);
    const target = path.join(dir, `${name}-target`);
    const at = path.join(root, link);
    // Wherever the link points in from, the plugin is where the run would look for it.
    const plugin = path.join(target, path.relative(at, path.join(root, 'home', '.gemini', 'config', 'plugins', 'nassaj')));
    fs.mkdirSync(plugin, { recursive: true });
    fs.mkdirSync(path.dirname(at), { recursive: true });
    fs.symlinkSync(target, at);
    const refused = await run({ root });
    assert.deepEqual([refused.code, refused.log, fs.existsSync(plugin), fs.existsSync(path.join(root, 'running'))], [1, [], true, false], link);
    assert.match(refused.seen, /[\u0600-\u06ff]/u);
  }
});

test('a check that crashes, or cannot start, still ends in plain Arabic', async () => {
  const crash = script('crash.mjs', "console.log('الخطوة الأولى من ثلاث\\nhalf a verdict'); throw new Error('boom');");
  const silent = script('silent.mjs', 'process.exit(0);');
  for (const checkScript of [crash, silent, path.join(dir, 'missing.mjs')]) {
    const broken = await run({ root: path.join(dir, 'eight'), checkScript, remove: true });
    assert.equal(broken.code, 1, checkScript);
    assert.match(broken.seen, /لم يكتمل الفحص، فلا تشغّله\n.*[\u0600-\u06ff]\s*$/u);
    assert.equal(fs.existsSync(path.join(dir, 'eight')), true);
  }
});

const isAlive = (pid) => { try { return !/\) Z /u.test(fs.readFileSync(`/proc/${pid}/stat`, 'utf8')); } catch { return false; } };
const until = async (condition, what) => {
  for (let i = 0; i < 100; i += 1) { if (condition()) return; await new Promise((resolve) => { setTimeout(resolve, 100); }); }
  assert.fail(what);
};
const workFolders = () => fs.readdirSync('/var/tmp').filter((name) => name.startsWith('agy-acp-live-'));

for (const signal of ['SIGTERM', 'SIGKILL']) {
  test(`${signal} to the script alone ends the real check and its agy, and leaves no work folder`, async () => {
    const root = path.join(dir, signal);
    const pids = path.join(dir, 'pids');
    fs.rmSync(pids, { force: true });
    const before = workFolders();
    const runner = script('agy-owner-check-runner.mjs', `
import { ownerCheck } from ${JSON.stringify(new URL('./agy-owner-check.mjs', import.meta.url).href)};
await ownerCheck({ root: ${JSON.stringify(root)}, agy: ${JSON.stringify(agy)}, checkScript: ${JSON.stringify(new URL('./agy-acp-live-check.mjs', import.meta.url).pathname)},
  print: console.log, askRemove: async () => false });
`);
    const owner = spawn(process.execPath, [runner], { stdio: 'ignore' });
    try {
      await until(() => fs.existsSync(pids) && fs.readFileSync(pids, 'utf8').includes('\n'), 'the check started agy');
      const [agyPid, checkPid, ...env] = fs.readFileSync(pids, 'utf8').trim().split(' ');
      assert.deepEqual(env, ['true', 'true']);
      owner.kill(signal);
      await until(() => !isAlive(agyPid) && !isAlive(checkPid) && !isAlive(owner.pid), 'all three ended');
      assert.deepEqual(workFolders().filter((name) => !before.includes(name)), []);
    } finally {
      owner.kill('SIGKILL');
      for (const pid of fs.existsSync(pids) ? fs.readFileSync(pids, 'utf8').split(' ').slice(0, 2) : []) if (isAlive(pid)) process.kill(Number(pid), 'SIGKILL');
    }
  });
}

test('--help names --remove, and removing what is not there is fine', async () => {
  const child = spawn(process.execPath, [new URL('./agy-owner-check.mjs', import.meta.url).pathname, '--help'], { stdio: ['ignore', 'pipe', 'inherit'] });
  let out = '';
  child.stdout.on('data', (chunk) => { out += chunk; });
  assert.equal(await new Promise((resolve) => { child.once('close', resolve); }), 0);
  assert.match(out, /--remove/u);
  removeTestHome(path.join(dir, 'never-made'));
});
