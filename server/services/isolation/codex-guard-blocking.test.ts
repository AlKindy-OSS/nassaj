/**
 * ADR-275 S6a (T-2261), nassaj-core's own guards in a member's Codex home:
 *   - «إذا تعطّل الحارس في Codex يُمنع الأمر ولا يُنفَّذ»: every guard is installed with
 *     `onFailure: "block"` and enough time, and a home without them is refused;
 *   - «حدّثت Codex وبقي الحارس يعمل»: another binary at the same path has its trust read again;
 *   - a server before this one and one after it accept the same home, in both orders;
 *   - the server accepts today's nassaj-core wrapper and the stricter one that follows it.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test, { after } from 'node:test';

import { materializeCodexHomeHooks } from './codex-home-hooks.js';
import {
  CODEX_HOOK_TRUST_CODE, codexGuardCommand, ensureCodexHomeHookTrust, isNassajCodexHookCommand, NASSAJ_CODEX_HOOK_MATCHERS,
  readCompleteCodexHookTrust,
} from './codex-hook-trust.js';

const roots: string[] = [];
after(() => { for (const root of roots) fs.rmSync(root, { recursive: true, force: true }); });
const tmp = () => { const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 's6-guards-'))); roots.push(dir); return dir; };

type Handler = { type: string; command: string; timeout?: number; onFailure?: string };
type Doc = { hooks: Record<string, Array<{ matcher: string; hooks: Handler[] }>> };
const ENGINES = Object.entries(NASSAJ_CODEX_HOOK_MATCHERS as Record<string, string>);

/** A throwaway nassaj-core declaring every guard with today's wrapper or the stricter one. */
function makeCore(strict = false): string {
  const core = tmp();
  fs.mkdirSync(path.join(core, 'dist', 'codex'), { recursive: true });
  const PreToolUse = ENGINES.map(([engine, matcher]) => ({ matcher, hooks: [{ type: 'command',
    command: codexGuardCommand('@NASSAJ_CORE@', engine, { strict }), ...(strict ? { timeout: 15, onFailure: 'block' } : { timeout: 10 }) }] }));
  fs.writeFileSync(path.join(core, 'dist', 'codex', 'hooks.json'), JSON.stringify({ hooks: { PreToolUse } }));
  return core;
}
const CORE = makeCore();

const readDoc = (codexHome: string) => JSON.parse(fs.readFileSync(path.join(codexHome, 'hooks.json'), 'utf8')) as Doc;
const guardsOf = (doc: Doc) => doc.hooks.PreToolUse.flatMap((group) => group.hooks).filter((hook) => /# nassaj-/u.test(hook.command));

/** A Codex whose hash of a hook covers the whole handler, as the real one's does, and the build. */
function fakeCodex(codexHome: string, build = 'one') {
  const runs = { count: 0 };
  const spawnImpl = () => {
    runs.count += 1;
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kill: () => true });
    child.stdin.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString().split('\n').filter(Boolean)) {
        const { id } = JSON.parse(line);
        if (id === 1) child.stdout.write('{"id":1,"result":{}}\n');
        if (id !== 2) continue;
        const file = path.join(codexHome, 'config.toml');
        const config = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
        const hooks = readDoc(codexHome).hooks.PreToolUse.flatMap((group, at) => group.hooks.map((hook, inner) => {
          const key = `${path.join(codexHome, 'hooks.json')}:pre_tool_use:${at}:${inner}`;
          const hash = `sha256:${crypto.createHash('sha256').update(JSON.stringify([build, group.matcher, hook])).digest('hex')}`;
          return { key, command: hook.command, currentHash: hash, source: 'user', sourcePath: path.join(codexHome, 'hooks.json'),
            trustStatus: config.includes(`[hooks.state.${JSON.stringify(key)}]\ntrusted_hash = "${hash}"`) ? 'trusted' : 'untrusted' };
        }));
        child.stdout.write(`${JSON.stringify({ id: 2, result: { data: [{ hooks }] } })}\n`);
      }
    });
    return child;
  };
  return { runs, spawnImpl: spawnImpl as never };
}

function member(hooks?: object) {
  const codexHome = path.join(tmp(), '.codex');
  fs.mkdirSync(codexHome);
  if (hooks) fs.writeFileSync(path.join(codexHome, 'hooks.json'), JSON.stringify({ hooks }));
  return codexHome;
}
const install = (codexHome: string, coreRoot = CORE) => materializeCodexHomeHooks(codexHome, { home: '/nonexistent', coreRoot });
const trust = (codexHome: string, { cli = fakeCodex(codexHome), codexDigest = 'sha256:one', coreRoot = CORE, requireBlocking = true } = {}) => (
  ensureCodexHomeHookTrust({ codexBin: '/bin/codex', codexDigest, codexHome, cwd: codexHome, coreRoot, requireBlocking, spawnImpl: cli.spawnImpl }));
const refused = (text: RegExp) => (error: { code?: string; message: string }) => error.code === CODEX_HOOK_TRUST_CODE && text.test(error.message);

test('every guard is installed to block when it fails, with more time than its own limit; a member hook is left alone', async () => {
  const own = { matcher: 'Bash', hooks: [{ type: 'command', command: 'echo mine # my-audit', timeout: 3 }] };
  const codexHome = member({ PreToolUse: [own] });
  install(codexHome);
  const doc = readDoc(codexHome);
  assert.equal(guardsOf(doc).length, ENGINES.length);
  for (const guard of guardsOf(doc)) assert.deepEqual([guard.onFailure, guard.timeout], ['block', 15]);
  assert.deepEqual(doc.hooks.PreToolUse[0], own);
  assert.equal((await trust(codexHome)).length, ENGINES.length);
});

for (const [name, change] of Object.entries<(hook: Handler) => void>({
  'does not block on failure': (hook) => { delete hook.onFailure; },
  'continues on failure': (hook) => { hook.onFailure = 'continue'; },
  'has too little time': (hook) => { hook.timeout = 1; },
  'has no time limit of ours': (hook) => { delete hook.timeout; },
  'lets plain text through': (hook) => { hook.command = codexGuardCommand(CORE, 'live-root-guard'); },
})) {
  test(`a guard that ${name} refuses the chat`, async () => {
    const codexHome = member();
    install(codexHome);
    const doc = readDoc(codexHome);
    change(guardsOf(doc)[1]);
    fs.writeFileSync(path.join(codexHome, 'hooks.json'), JSON.stringify(doc));
    await assert.rejects(trust(codexHome), refused(/live-root-guard.*would not stop a call when it fails/u));
  });
}

test('a home this server does not install (the operator\'s) is not refused for it', async () => {
  const codexHome = member(JSON.parse(fs.readFileSync(path.join(CORE, 'dist/codex/hooks.json'), 'utf8').replaceAll('@NASSAJ_CORE@', CORE)).hooks);
  await assert.rejects(trust(codexHome), refused(/would not stop a call when it fails/u));
  assert.equal((await trust(codexHome, { requireBlocking: false })).length, ENGINES.length);
});

test('«حدّثت Codex وبقي الحارس يعمل»: a new build at the same path has its trust read again', async () => {
  const codexHome = member();
  install(codexHome);
  const before = await trust(codexHome);
  const updated = fakeCodex(codexHome, 'two');
  const now = await trust(codexHome, { cli: updated, codexDigest: 'sha256:two' });
  assert.notEqual(now[0].hash, before[0].hash);
  assert.ok(fs.readFileSync(path.join(codexHome, 'config.toml'), 'utf8').includes(now[0].hash));
});

test('trust Codex no longer gives is refused even when nothing was rewritten, and is read again next time', async () => {
  const codexHome = member();
  install(codexHome);
  await trust(codexHome);
  const changed = fakeCodex(codexHome, 'two');
  fs.appendFileSync(path.join(codexHome, 'config.toml'), '\n# a member note\n');
  await assert.rejects(trust(codexHome, { cli: changed }), refused(/did not accept the trust/u));
  assert.equal((await trust(codexHome, { cli: changed })).length, ENGINES.length);
});

test('an unchanged home and build is confirmed once, not on every message', async () => {
  const codexHome = member();
  install(codexHome);
  const cli = fakeCodex(codexHome);
  await trust(codexHome, { cli });
  const { count } = cli.runs;
  await trust(codexHome, { cli });
  assert.equal(cli.runs.count, count);
});

test('trust already in the home is confirmed once by a new server process, and a refusal there counts', async () => {
  const codexHome = member();
  install(codexHome);
  await trust(codexHome);
  const config = fs.readFileSync(path.join(codexHome, 'config.toml'), 'utf8');
  // The module holds what its process confirmed, so a second copy of it is a restarted server.
  const restarted = await import(`./codex-hook-trust.js?restart=${Date.now()}`) as { ensureCodexHomeHookTrust: typeof ensureCodexHomeHookTrust };
  const cli = fakeCodex(codexHome);
  const again = () => restarted.ensureCodexHomeHookTrust({ codexBin: '/bin/codex', codexDigest: 'sha256:one', codexHome, cwd: codexHome,
    coreRoot: CORE, requireBlocking: true, spawnImpl: cli.spawnImpl });
  await again();
  assert.equal(cli.runs.count, 2, 'one listing and one confirmation');
  await again();
  assert.equal(cli.runs.count, 2, 'nothing more until something changes');
  assert.equal(fs.readFileSync(path.join(codexHome, 'config.toml'), 'utf8'), config);
});

/** `cli` whose first `count` runs give no answer: they exit, or stay silent until killed. */
function mute(cli: ReturnType<typeof fakeCodex>, count: number, how: 'exit' | 'hang' = 'exit') {
  const runs = { count: 0, killed: 0 };
  const spawnImpl = (...args: unknown[]) => {
    runs.count += 1;
    if (runs.count > count) return (cli.spawnImpl as (...a: unknown[]) => unknown)(...args);
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kill: () => { runs.killed += 1; return true; } });
    if (how === 'exit') setImmediate(() => child.emit('exit', 1));
    return child;
  };
  return { runs, spawnImpl: spawnImpl as never };
}
const settled = async () => { for (let i = 0; i < 20; i += 1) await new Promise((resolve) => { setImmediate(resolve); }); };

test('B-2114: a Codex that gave no answer about its hooks is asked once more, and the chat starts', async () => {
  const codexHome = member();
  install(codexHome);
  const cli = mute(fakeCodex(codexHome), 1);
  assert.equal((await trust(codexHome, { cli })).length, ENGINES.length);
  assert.equal(cli.runs.count, 3, 'no answer, the listing, the confirmation');
});

test('B-2114: two tries of 15 s and 10 s, then a plain "send again"; the next message works', async (context) => {
  const codexHome = member();
  install(codexHome);
  fs.writeFileSync(path.join(codexHome, 'config.toml'), 'model = "x"\n');
  const cli = mute(fakeCodex(codexHome), 2, 'hang');
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const failed = trust(codexHome, { cli }).then(() => null, (error: Error & { code?: string }) => error);
  await settled();
  context.mock.timers.tick(15_000);
  await settled();
  assert.equal(cli.runs.count, 2);
  context.mock.timers.tick(10_000);
  const error = await failed;
  context.mock.timers.reset();
  assert.equal(error?.code, CODEX_HOOK_TRUST_CODE);
  assert.match(error?.message ?? '', /^لم يستجب Codex.*أرسل رسالتك مرة أخرى.* \/ Codex did not respond.*Send your message again\.$/su);
  assert.doesNotMatch(error?.message ?? '', /hooks|\.json|\.toml/u);
  assert.deepEqual([cli.runs.count, cli.runs.killed], [2, 2]);
  assert.equal(fs.readFileSync(path.join(codexHome, 'config.toml'), 'utf8'), 'model = "x"\n');
  assert.equal((await trust(codexHome, { cli })).length, ENGINES.length);
});

test('B-2114: no answer to the confirmation leaves the config as it was, and is not remembered', async () => {
  const codexHome = member();
  install(codexHome);
  const real = fakeCodex(codexHome);
  const cli = { runs: real.runs, spawnImpl: ((...args: unknown[]) => {
    const silent = real.runs.count >= 1 && !answering;
    return (silent ? mute(real, 1).spawnImpl as never as (...a: unknown[]) => unknown : real.spawnImpl as never as (...a: unknown[]) => unknown)(...args);
  }) as never };
  let answering = false;
  await assert.rejects(trust(codexHome, { cli }), refused(/Send your message again/u));
  assert.equal(fs.existsSync(path.join(codexHome, 'config.toml')), false);
  answering = true;
  assert.equal((await trust(codexHome, { cli })).length, ENGINES.length);
});

test('B-2114: an answer that the hooks are not trusted is final: not asked again, not accepted', async () => {
  const codexHome = member();
  install(codexHome);
  await trust(codexHome);
  const changed = fakeCodex(codexHome, 'two');
  fs.appendFileSync(path.join(codexHome, 'config.toml'), '\n# a member note\n');
  await assert.rejects(trust(codexHome, { cli: changed }), refused(/did not accept the trust/u));
  assert.equal(changed.runs.count, 1);
});

test('B-2114: two first messages at once share each listing', async () => {
  const codexHome = member();
  install(codexHome);
  const cli = fakeCodex(codexHome);
  const both = await Promise.all([trust(codexHome, { cli }), trust(codexHome, { cli })]);
  assert.deepEqual(both.map((entries) => entries.length), [ENGINES.length, ENGINES.length]);
  assert.equal(cli.runs.count, 2, 'one listing and one confirmation for both');
});

const configOf = (codexHome: string) => fs.readFileSync(path.join(codexHome, 'config.toml'), 'utf8');
const stoppable = (codexHome: string, cli: ReturnType<typeof mute>) => {
  const stop = new AbortController();
  const outcome = ensureCodexHomeHookTrust({ codexBin: '/bin/codex', codexDigest: 'sha256:one', codexHome, cwd: codexHome, coreRoot: CORE,
    requireBlocking: true, spawnImpl: cli.spawnImpl, signal: stop.signal }).then((entries) => entries.length, (error: Error) => error.name);
  return { stop: () => stop.abort(), outcome };
};

for (const during of [1, 2]) {
  test(`B-2114: Stop during try ${during} ends that Codex at once and asks no more; the next message works`, async (context) => {
    const codexHome = member();
    install(codexHome);
    const cli = mute(fakeCodex(codexHome), during, 'hang');
    context.mock.timers.enable({ apis: ['setTimeout'] });
    const chat = stoppable(codexHome, cli);
    await settled();
    if (during === 2) { context.mock.timers.tick(15_000); await settled(); }
    assert.equal(cli.runs.count, during);
    chat.stop();
    assert.equal(await chat.outcome, 'AbortError');
    context.mock.timers.tick(60_000);
    await settled();
    context.mock.timers.reset();
    assert.deepEqual([cli.runs.count, cli.runs.killed], [during, during]);
    assert.equal((await trust(codexHome, { cli })).length, ENGINES.length);
  });
}

test('B-2114: Stop of one chat leaves the listing to the chat that shares it; the last Stop ends it', async () => {
  const codexHome = member();
  install(codexHome);
  const cli = mute(fakeCodex(codexHome), 1, 'hang');
  const [first, second] = [stoppable(codexHome, cli), stoppable(codexHome, cli)];
  await settled();
  first.stop();
  assert.equal(await first.outcome, 'AbortError');
  assert.deepEqual([cli.runs.count, cli.runs.killed], [1, 0]);
  const third = stoppable(codexHome, cli);
  second.stop();
  assert.equal(await second.outcome, 'AbortError');
  assert.deepEqual([cli.runs.count, cli.runs.killed], [1, 0], 'the third chat joined it');
  third.stop();
  assert.equal(await third.outcome, 'AbortError');
  assert.equal(cli.runs.killed, 1);
});

test('B-2114: Stop during the confirmation takes the unconfirmed trust back only when no other chat waits for it', async () => {
  const codexHome = member();
  install(codexHome);
  fs.writeFileSync(path.join(codexHome, 'config.toml'), 'model = "x"\n');
  const real = fakeCodex(codexHome);
  let answered = 0;
  const silent = mute(real, 100, 'hang');
  const cli = { runs: silent.runs, spawnImpl: ((...args: unknown[]) => {
    answered += 1;
    return ((answered === 1 ? real : silent).spawnImpl as never as (...a: unknown[]) => unknown)(...args);
  }) as never };
  const [first, second] = [stoppable(codexHome, cli), stoppable(codexHome, cli)];
  await settled();
  assert.equal(silent.runs.count, 1, 'both wait for one confirmation');
  const written = configOf(codexHome);
  assert.match(written, /nassaj hook trust/u);
  first.stop();
  assert.equal(await first.outcome, 'AbortError');
  assert.equal(configOf(codexHome), written, 'the other chat still needs it');
  second.stop();
  assert.equal(await second.outcome, 'AbortError');
  assert.equal(configOf(codexHome), 'model = "x"\n');
});

test('B-2114: a trust cache planted in the home is not believed, by a local run either', async () => {
  const codexHome = member();
  install(codexHome);
  const local = () => readCompleteCodexHookTrust({ codexBin: '/bin/codex', codexDigest: 'sha256:one', codexHome, cwd: codexHome, coreRoot: CORE,
    requireBlocking: true, spawnImpl: fakeCodex(codexHome).spawnImpl });
  const real = await local();
  const cacheFile = path.join(codexHome, '.nassaj-hook-trust.json');
  const cache = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
  for (const entry of cache.entries) entry.hash = `sha256:${'0'.repeat(64)}`;
  fs.writeFileSync(cacheFile, JSON.stringify(cache));
  assert.deepEqual(await local(), real);
});

test('new, then the release before it, then new again: every launch is trusted', async () => {
  const codexHome = member();
  install(codexHome);
  await trust(codexHome);
  // The earlier server writes the dist entries as they are; it knows neither field nor check.
  const older = JSON.parse(fs.readFileSync(path.join(CORE, 'dist/codex/hooks.json'), 'utf8').replaceAll('@NASSAJ_CORE@', CORE));
  fs.writeFileSync(path.join(codexHome, 'hooks.json'), JSON.stringify(older));
  assert.equal((await trust(codexHome, { requireBlocking: false })).length, ENGINES.length);
  install(codexHome);
  assert.equal((await trust(codexHome)).length, ENGINES.length);
});

test('today\'s core and the stricter core that follows it are both installed and trusted', async () => {
  const strictCore = makeCore(true);
  const codexHome = member();
  for (const core of [CORE, strictCore, CORE]) {
    install(codexHome, core);
    assert.equal((await trust(codexHome, { coreRoot: core })).length, ENGINES.length);
  }
  const strict = codexGuardCommand(CORE, 'tmpfs-guard', { strict: true });
  assert.equal(isNassajCodexHookCommand(strict), true);
  assert.equal(isNassajCodexHookCommand(strict.replace('exit 2 #', 'exit 0 #')), false);
});

for (const [name, body, status, reason] of [
  ['allows with no output', 'process.exit(0)', 0, null],
  ['passes a decision on', 'console.log(JSON.stringify({hookSpecificOutput:{permissionDecision:"deny"}}))', 0, null],
  ['plain text is not an answer', 'console.log("hello")', 2, /unreadable answer/u],
  ['its own denial and reason', 'console.error("why");process.exit(2)', 2, /^why$/mu],
  ['a crash', 'process.exit(1)', 2, /engine failed \(exit 1\)/u],
  ['an empty engine', '', 2, /missing or empty; shell call blocked/u],
  ['deaf to the stop signal', "process.on('SIGTERM', () => {}); setTimeout(() => {}, 60000);", 2, /engine failed \(exit 137\)/u],
] as Array<[string, string, number, RegExp | null]>) {
  test(`the stricter wrapper: ${name}`, () => {
    const core = tmp();
    fs.mkdirSync(path.join(core, 'hooks', 'lib'), { recursive: true });
    for (const lib of ['harness-hook.js', 'harness-normalise.js']) fs.writeFileSync(path.join(core, 'hooks', 'lib', lib), '');
    fs.writeFileSync(path.join(core, 'hooks', 'tmpfs-guard.js'), body);
    for (const shell of ['/bin/sh', '/bin/bash']) {
      const run = spawnSync(shell, ['-c', codexGuardCommand(core, 'tmpfs-guard', { strict: true })], { encoding: 'utf8', input: '{}' });
      assert.equal(run.status, status, run.stderr);
      if (reason) assert.match(run.stderr, reason); else assert.equal(run.stderr, '');
      assert.equal(run.stdout.trim().startsWith('{'), name === 'passes a decision on');
    }
  });
}
