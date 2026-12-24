/**
 * T-2128 release blocker — a member's CODEX_HOME gets nassaj's guard hooks from the
 * server's own nassaj-core on every launch (materializeCodexHomeHooks), before the
 * strict trust check (codex-hook-trust.js) runs. Measured on this host: every member
 * home carried only the old service-gate hook, which that check refuses.
 *
 * Proves: an old home is upgraded and its launch is trusted; a member's own hooks
 * survive; a hooks.json that is a symlink is refused; the write is idempotent; the
 * operator home stays with sync-harness-homes. qa round 1: a FIFO, a directory or a
 * huge hooks.json is refused at once (H1); a dist that is not exactly the pinned
 * guard set and matchers refuses (H2); a broken member file refuses with a member
 * message (M4); writes and merges fail closed with the typed refusal (L).
 */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';

import { codexCoreGuardsMissing } from './codex-core-guard-status.js';
import { materializeCodexHomeHooks } from './codex-home-hooks.js';
import { CODEX_HOOK_TRUST_CODE, codexGuardCommand, ensureCodexHomeHookTrust, NASSAJ_CODEX_HOOK_MATCHERS } from './codex-hook-trust.js';

const roots: string[] = [];
after(() => { for (const root of roots) fs.rmSync(root, { recursive: true, force: true }); });
const tmp = (prefix: string) => { const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix))); roots.push(dir); return dir; };

const PASSTHROUGH = ['NASSAJ_LIVE_ROOT_GUARD', 'NASSAJ_LIVE_ROOT', 'PM2_HOME', 'NASSAJ_TMPFS_GUARD',
  'NASSAJ_TMPFS_GUARD_ENFORCE', 'NASSAJ_ZERO_RULE_ENFORCE', 'NASSAJ_RUNNER_SESSION'];
/** nassaj-core's Codex wrapper, as codex-hook-trust.test.ts pins it against the real dist. */
const wrapper = (core: string, engine: string, tag: string) => {
  const keep = PASSTHROUGH.map((name) => `\${${name}+"${name}=$${name}"}`).join(' ');
  return `PATH=/usr/bin:/bin; f=${core}/hooks/${engine}.js; l=${core}/hooks/lib; n=/usr/bin/node; `
    + `[ -r "$f" ] && [ -r "$l/harness-hook.js" ] && [ -r "$l/harness-normalise.js" ] && [ -x "$n" ] || `
    + `{ echo "${engine}: engine $f, its libs in $l or $n missing; shell call blocked fail-closed" >&2; exit 2; }; `
    + `timeout 8 env -i HOME="$HOME" PATH=/usr/bin:/bin ${keep} "$n" "$f" --harness codex; r=$?; `
    + `[ $r = 0 ] && exit 0; [ $r = 2 ] || echo "${engine}: engine failed (exit $r); blocked fail-closed" >&2; exit 2 # ${tag}`;
};
const ENGINES: Array<[string, string, string]> = [
  ['service-gate', 'nassaj-service-gate', 'Bash'],
  ['live-root-guard', 'nassaj-service-gate:live-root', 'Bash|apply_patch'],
  ['tmpfs-guard', 'nassaj-service-gate:tmpfs', 'Bash'],
  ['zero-rule-guard', 'nassaj-service-gate:zero-rule', 'Bash|apply_patch'],
  ['config-protection', 'nassaj-service-gate:config-protection', 'Bash|apply_patch'],
  ['key-path-guard', 'nassaj-service-gate:key-path', 'Bash|apply_patch|view_image|read_mcp_resource'],
  ['harness-catalog-guard', 'nassaj-service-gate:catalog', '.*'],
];

/** A throwaway nassaj-core whose tracked dist/codex/hooks.json declares `engines` (token form). */
function makeCore(engines = ENGINES): string {
  const core = tmp('t2128-core-');
  fs.mkdirSync(path.join(core, 'dist', 'codex'), { recursive: true });
  const PreToolUse = engines.map(([engine, tag, matcher]) => ({
    matcher, hooks: [{ type: 'command', command: wrapper('@NASSAJ_CORE@', engine, tag), timeout: 10 }],
  }));
  fs.writeFileSync(path.join(core, 'dist', 'codex', 'hooks.json'), `${JSON.stringify({ hooks: { PreToolUse } }, null, 2)}\n`);
  return core;
}
const CORE = makeCore();

/** Runs materializeCodexHomeHooks in a child with a short timeout: a stall fails, never hangs. */
function materializeInChild(codexHome: string, home: string): { result: string; ms: number } {
  const module = path.join(path.dirname(fileURLToPath(import.meta.url)), 'codex-home-hooks.js');
  const code = `import { materializeCodexHomeHooks } from ${JSON.stringify(module)};
    try { materializeCodexHomeHooks(${JSON.stringify(codexHome)}, { home: ${JSON.stringify(home)}, coreRoot: ${JSON.stringify(CORE)} });
      console.log('ok'); } catch (error) { console.log(error.code ?? 'unknown'); }`;
  const started = Date.now();
  const run = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code],
    { encoding: 'utf8', timeout: 5_000, killSignal: 'SIGKILL' });
  return { result: run.signal ? `killed:${run.signal}` : run.stdout.trim().split('\n').at(-1) ?? '', ms: Date.now() - started };
}

/** The hook every member home carried before T-2128 (the old service-gate form, tag only). */
const OLD_GATE = `PATH=/usr/bin:/bin; f=${CORE}/hooks/service-gate.js; n=/usr/bin/node; [ -r "$f" ] && [ -x "$n" ] `
  + '|| { echo blocked >&2; exit 2; }; exec "$n" "$f" --harness codex # nassaj-service-gate';
const FOREIGN = { matcher: 'Bash', hooks: [{ type: 'command', command: 'echo member-own-hook # my-audit' }] };
/** A nassaj tag this server does not own (`:secret-redact` is owned since T-1801 M7). */
const OTHER_NASSAJ = { matcher: 'Bash', hooks: [{ type: 'command', command: 'echo later # nassaj-service-gate:future-hook' }] };

/** A member layout: <users>/<id>/.codex, plus an operator ~/.codex that is a different dir. */
function memberHome(hooks?: unknown): { codexHome: string; home: string } {
  const root = tmp('t2128-member-');
  const home = path.join(root, 'operator');
  const codexHome = path.join(root, 'users', '7', '.codex');
  fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
  fs.mkdirSync(codexHome, { recursive: true });
  if (hooks !== undefined) fs.writeFileSync(path.join(codexHome, 'hooks.json'), JSON.stringify(hooks), { mode: 0o600 });
  return { codexHome, home };
}
const readHooks = (codexHome: string) => JSON.parse(fs.readFileSync(path.join(codexHome, 'hooks.json'), 'utf8'));
const commands = (doc: { hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>> }) =>
  Object.values(doc.hooks).flat().flatMap((group) => group.hooks.map((hook) => hook.command));

/** A fake `codex app-server`: lists every hooks.json handler, trusted when config.toml trusts its key+hash. */
function fakeCli(codexHome: string) {
  const spawnImpl = () => {
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kill: () => true });
    child.stdin.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString().split('\n').filter(Boolean)) {
        const message = JSON.parse(line);
        if (message.id === 1) child.stdout.write(`${JSON.stringify({ id: 1, result: {} })}\n`);
        if (message.id !== 2) continue;
        const configFile = path.join(codexHome, 'config.toml');
        const config = fs.existsSync(configFile) ? fs.readFileSync(configFile, 'utf8') : '';
        const hooks = commands(readHooks(codexHome)).map((command, index) => {
          const key = `${path.join(codexHome, 'hooks.json')}:pre_tool_use:${index}:0`;
          const hash = `sha256:${index.toString(16).padStart(64, '0')}`;
          const trusted = config.includes(`[hooks.state.${JSON.stringify(key)}]\ntrusted_hash = "${hash}"`);
          return { key, command, currentHash: hash, trustStatus: trusted ? 'trusted' : 'untrusted', source: 'user',
            sourcePath: path.join(codexHome, 'hooks.json') };
        });
        child.stdout.write(`${JSON.stringify({ id: 2, result: { data: [{ hooks }] } })}\n`);
      }
    });
    return child;
  };
  return spawnImpl as never;
}
const launch = (codexHome: string) => ensureCodexHomeHookTrust({
  codexBin: '/bin/codex', codexHome, cwd: codexHome, spawnImpl: fakeCli(codexHome), coreRoot: CORE,
});
const isTrustRefusal = (error: { code?: string }) => error.code === CODEX_HOOK_TRUST_CODE;

test('control: an old member home (only the old service-gate hook) is refused by the trust check', async () => {
  const { codexHome } = memberHome({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: OLD_GATE }] }] } });
  await assert.rejects(launch(codexHome), isTrustRefusal);
});

test('an old member home is upgraded to every guard of the server\'s core, and its launch is trusted', async () => {
  const { codexHome, home } = memberHome({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: OLD_GATE }] }] } });
  const result = materializeCodexHomeHooks(codexHome, { home, coreRoot: CORE });
  assert.deepEqual({ ok: result.ok, written: result.written }, { ok: true, written: true });
  const got = commands(readHooks(codexHome));
  assert.deepEqual(got, ENGINES.map(([engine]) => codexGuardCommand(CORE, engine, { strict: true })), 'the old gate is replaced, not kept');
  const entries = await launch(codexHome);
  assert.equal(entries.length, ENGINES.length);
});

test('a fresh member home with no hooks.json gets one (mode 0600) and launches', async () => {
  const { codexHome, home } = memberHome();
  assert.equal(materializeCodexHomeHooks(codexHome, { home, coreRoot: CORE }).written, true);
  assert.equal(fs.statSync(path.join(codexHome, 'hooks.json')).mode & 0o777, 0o600);
  assert.equal((await launch(codexHome)).length, ENGINES.length);
});

test('a member\'s own hooks (and a nassaj tag this server does not own) survive, in place', async () => {
  const { codexHome, home } = memberHome({ hooks: {
    PreToolUse: [FOREIGN, { matcher: 'Bash', hooks: [{ type: 'command', command: OLD_GATE }] }, OTHER_NASSAJ],
    Stop: [{ hooks: [{ type: 'command', command: 'echo bye' }] }],
  }, member: { keep: true } });
  materializeCodexHomeHooks(codexHome, { home, coreRoot: CORE });
  const doc = readHooks(codexHome);
  assert.deepEqual(doc.member, { keep: true }, 'other keys are kept');
  assert.deepEqual(doc.hooks.Stop, [{ hooks: [{ type: 'command', command: 'echo bye' }] }]);
  assert.deepEqual(doc.hooks.PreToolUse[0], FOREIGN, 'a foreign group before ours keeps its slot');
  assert.deepEqual(doc.hooks.PreToolUse.at(-1), OTHER_NASSAJ, 'an unowned nassaj tag is not ours to remove');
  assert.equal(doc.hooks.PreToolUse.length, ENGINES.length + 2);
  assert.ok(!commands(doc).includes(OLD_GATE));
});

test('idempotent: a second launch writes nothing', () => {
  const { codexHome, home } = memberHome();
  materializeCodexHomeHooks(codexHome, { home, coreRoot: CORE });
  const before = fs.statSync(path.join(codexHome, 'hooks.json'));
  const again = materializeCodexHomeHooks(codexHome, { home, coreRoot: CORE });
  assert.deepEqual({ ok: again.ok, written: again.written }, { ok: true, written: false });
  const now = fs.statSync(path.join(codexHome, 'hooks.json'));
  assert.equal(now.ino, before.ino);
  assert.equal(now.mtimeMs, before.mtimeMs);
});

test('a hooks.json that is a symlink out of the home is refused, and its target is untouched', () => {
  const { codexHome, home } = memberHome();
  const outside = path.join(tmp('t2128-outside-'), 'victim.json');
  fs.writeFileSync(outside, '{"hooks":{}}\n');
  fs.symlinkSync(outside, path.join(codexHome, 'hooks.json'));
  assert.throws(() => materializeCodexHomeHooks(codexHome, { home, coreRoot: CORE }), isTrustRefusal);
  assert.equal(fs.readFileSync(outside, 'utf8'), '{"hooks":{}}\n');
  fs.rmSync(path.join(codexHome, 'hooks.json'));
  fs.symlinkSync(path.join(codexHome, 'missing.json'), path.join(codexHome, 'hooks.json'));
  assert.throws(() => materializeCodexHomeHooks(codexHome, { home, coreRoot: CORE }), isTrustRefusal, 'a dangling link too');
});

const memberRefusal = (error: { code?: string; message: string }) => error.code === CODEX_HOOK_TRUST_CODE
  && error.message.includes('your Codex hooks.json') && /delete it|fix it/u.test(error.message)
  && !error.message.includes('sync-harness-homes');

test('qa M4: a hooks.json the member broke refuses with a member message, and is left as it is', () => {
  const { codexHome, home } = memberHome();
  for (const body of ['{ not json', '[1, 2]', 'null', '"text"']) {
    fs.writeFileSync(path.join(codexHome, 'hooks.json'), body);
    assert.throws(() => materializeCodexHomeHooks(codexHome, { home, coreRoot: CORE }), memberRefusal, body);
    assert.equal(fs.readFileSync(path.join(codexHome, 'hooks.json'), 'utf8'), body);
  }
});

test('qa M4/L: an unmergeable hooks.json (hooks not an object, or an event not a list) refuses for the member', () => {
  const { codexHome, home } = memberHome();
  for (const doc of [{ hooks: [] }, { hooks: null }, { hooks: 'x' }, { hooks: { PreToolUse: { matcher: 'Bash' } } }]) {
    fs.writeFileSync(path.join(codexHome, 'hooks.json'), JSON.stringify(doc));
    assert.throws(() => materializeCodexHomeHooks(codexHome, { home, coreRoot: CORE }), memberRefusal, JSON.stringify(doc));
  }
});

test('qa L: prototype-named member events are plain keys, never a prototype write', () => {
  const { codexHome, home } = memberHome();
  const body = '{"hooks":{"__proto__":[{"hooks":[]}],"constructor":[{"hooks":[]}],"toString":"keep"}}';
  fs.writeFileSync(path.join(codexHome, 'hooks.json'), body);
  materializeCodexHomeHooks(codexHome, { home, coreRoot: CORE });
  const doc = readHooks(codexHome);
  assert.deepEqual(Object.keys(doc.hooks).sort(), ['PreToolUse', '__proto__', 'constructor', 'toString']);
  assert.equal(doc.hooks.toString, 'keep');
  assert.equal(Object.getPrototypeOf(doc.hooks), Object.prototype);
  assert.equal(doc.hooks.PreToolUse.length, ENGINES.length);
});

test('qa L: a symlink inside the home is refused too; nothing is written through it', () => {
  const { codexHome, home } = memberHome();
  const inside = path.join(codexHome, 'real-hooks.json');
  fs.writeFileSync(inside, '{"hooks":{}}\n');
  fs.symlinkSync(inside, path.join(codexHome, 'hooks.json'));
  assert.throws(() => materializeCodexHomeHooks(codexHome, { home, coreRoot: CORE }), (error: { code?: string; message: string }) => (
    error.code === CODEX_HOOK_TRUST_CODE && error.message.includes('symlink')));
  assert.equal(fs.readFileSync(inside, 'utf8'), '{"hooks":{}}\n');
  assert.ok(fs.lstatSync(path.join(codexHome, 'hooks.json')).isSymbolicLink());
});

test('qa H1: a FIFO, a directory or a file over 1 MiB named hooks.json is refused at once', () => {
  const fifoHome = memberHome();
  execFileSync('mkfifo', [path.join(fifoHome.codexHome, 'hooks.json')]);
  const fifo = materializeInChild(fifoHome.codexHome, fifoHome.home);
  assert.equal(fifo.result, CODEX_HOOK_TRUST_CODE);
  assert.ok(fifo.ms < 4_000, `took ${fifo.ms} ms`);
  const dirHome = memberHome();
  fs.mkdirSync(path.join(dirHome.codexHome, 'hooks.json'));
  assert.throws(() => materializeCodexHomeHooks(dirHome.codexHome, { home: dirHome.home, coreRoot: CORE }), memberRefusal);
  const bigHome = memberHome();
  fs.writeFileSync(path.join(bigHome.codexHome, 'hooks.json'), `{"pad":"${'x'.repeat(1024 * 1024)}"}`);
  const big = materializeInChild(bigHome.codexHome, bigHome.home);
  assert.equal(big.result, CODEX_HOOK_TRUST_CODE);
  assert.ok(big.ms < 4_000, `took ${big.ms} ms`);
});

test('qa L: a write that fails carries the typed refusal', () => {
  const { codexHome, home } = memberHome();
  fs.chmodSync(codexHome, 0o500);
  try {
    assert.throws(() => materializeCodexHomeHooks(codexHome, { home, coreRoot: CORE }), { code: CODEX_HOOK_TRUST_CODE });
  } finally { fs.chmodSync(codexHome, 0o700); }
});

test('the operator home is skipped (sync-harness-homes owns it)', () => {
  const { home } = memberHome();
  const result = materializeCodexHomeHooks(path.join(home, '.codex'), { home, coreRoot: CORE });
  assert.deepEqual({ ok: result.ok, reason: result.reason, written: result.written }, { ok: true, reason: 'operator_home', written: false });
  assert.equal(fs.existsSync(path.join(home, '.codex', 'hooks.json')), false);
});

test('a core with no Codex dist writes nothing; a dist this server does not recognise refuses and writes nothing', () => {
  const { codexHome, home } = memberHome();
  const bare = tmp('t2128-bare-core-');
  assert.equal(materializeCodexHomeHooks(codexHome, { home, coreRoot: bare }).written, false);
  assert.equal(materializeCodexHomeHooks(codexHome, { home, coreRoot: null }).written, false);
  fs.mkdirSync(path.join(bare, 'dist', 'codex'), { recursive: true });
  fs.writeFileSync(path.join(bare, 'dist', 'codex', 'hooks.json'), JSON.stringify({ hooks: { PreToolUse: [FOREIGN] } }));
  assert.throws(() => materializeCodexHomeHooks(codexHome, { home, coreRoot: bare }), { code: CODEX_HOOK_TRUST_CODE });
  assert.equal(fs.existsSync(path.join(codexHome, 'hooks.json')), false);
});

test('qa H2: the server pins the engine set and matchers this test core declares', () => {
  assert.deepEqual(NASSAJ_CODEX_HOOK_MATCHERS, Object.fromEntries(ENGINES.map(([engine, , matcher]) => [engine, matcher])));
});

const launchWith = (codexHome: string, core: string) => ensureCodexHomeHookTrust({
  codexBin: '/bin/codex', codexHome, cwd: codexHome, spawnImpl: fakeCli(codexHome), coreRoot: core,
});
const ALL_ENGINES = ENGINES.map(([engine]) => engine);
/** The 5 guards of nassaj-core 2c53fed, written by hand (same bytes as that release). */
const RELEASED_FIVE = ENGINES.filter(([engine]) => !['key-path-guard', 'harness-catalog-guard'].includes(engine))
  .map(([e, tag, m]): [string, string, string] => [e, tag, e === 'config-protection' ? 'apply_patch' : m]);
const RELEASED_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '__fixtures__', 'codex-released-dists');
/**
 * A core carrying a dist/codex/hooks.json nassaj-core released, byte for byte (qa round 2 M).
 * `harnessLib` adds hooks/lib/harness-hook.js, which every core since 918344f has.
 */
function releasedCore(fixture: string | null, { harnessLib = true } = {}): string {
  const core = tmp('t2128-released-core-');
  if (harnessLib) {
    fs.mkdirSync(path.join(core, 'hooks', 'lib'), { recursive: true });
    fs.writeFileSync(path.join(core, 'hooks', 'lib', 'harness-hook.js'), '');
  }
  if (fixture) {
    fs.mkdirSync(path.join(core, 'dist', 'codex'), { recursive: true });
    fs.copyFileSync(path.join(RELEASED_DIR, fixture), path.join(core, 'dist', 'codex', 'hooks.json'));
  }
  return core;
}
/** The commands of a released dist, rendered for `core`. */
const releasedCommands = (fixture: string, core: string) => commands(JSON.parse(
  fs.readFileSync(path.join(RELEASED_DIR, fixture), 'utf8').replaceAll('@NASSAJ_CORE@', core)));

test('B-2114: today\'s dist and the blocking one that follows it leave the same bytes in a member home', async () => {
  for (const fixture of ['owner-patch-m7.json', 'blocking-b2114.json']) {
    const core = releasedCore(fixture);
    const { codexHome, home } = memberHome();
    assert.equal(materializeCodexHomeHooks(codexHome, { home, coreRoot: core }).written, true, fixture);
    assert.equal(fs.readFileSync(path.join(codexHome, 'hooks.json'), 'utf8'),
      fs.readFileSync(path.join(RELEASED_DIR, 'blocking-b2114.json'), 'utf8').replaceAll('@NASSAJ_CORE@', core), fixture);
    assert.deepEqual(codexCoreGuardsMissing(core), [], fixture);
    await launchWith(codexHome, core);
  }
});

test('fleet lag: the released 5-of-7 core (2c53fed) installs those 5, launches, and reports the rest as missing', async () => {
  const core = releasedCore('core-2c53fed.json');
  const { codexHome, home } = memberHome({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: OLD_GATE }] }] } });
  assert.equal(materializeCodexHomeHooks(codexHome, { home, coreRoot: core }).written, true);
  assert.deepEqual(commands(readHooks(codexHome)), RELEASED_FIVE.map(([engine]) => codexGuardCommand(core, engine, { strict: true })), 'only what the core has');
  assert.equal((await launchWith(codexHome, core)).length, 5, 'the launch is allowed');
  assert.deepEqual(codexCoreGuardsMissing(core).sort(), ['config-protection', 'harness-catalog-guard', 'key-path-guard']);
});

test('qa round 2 M: a core that predates the Codex dist (no harness-hook.js) launches with every guard missing', async () => {
  const core = releasedCore(null, { harnessLib: false });
  const { codexHome, home } = memberHome();
  assert.equal(materializeCodexHomeHooks(codexHome, { home, coreRoot: core }).written, false);
  assert.deepEqual(await launchWith(codexHome, core), []);
  assert.deepEqual(codexCoreGuardsMissing(core).sort(), [...ALL_ENGINES].sort());
});

test('qa round 2 M: a dist deleted from a core that has the harness libs, or a hand-made subset, is not a known release', async () => {
  const fourOfSeven = RELEASED_FIVE.filter(([engine]) => engine !== 'tmpfs-guard');
  assert.equal(materializeCodexHomeHooks(memberHome().codexHome, { home: memberHome().home, coreRoot: makeCore(RELEASED_FIVE) }).ok, true,
    'control: written exactly as nassaj-core 2c53fed did, the 5-guard subset is that release');
  for (const [label, core] of [['deleted', releasedCore(null)], ['subset', makeCore(fourOfSeven)]] as const) {
    const { codexHome, home } = memberHome();
    const unknown = (error: { code?: string; message: string }) => error.code === CODEX_HOOK_TRUST_CODE
      && /not a known (nassaj-core )?release/u.test(error.message);
    assert.throws(() => materializeCodexHomeHooks(codexHome, { home, coreRoot: core }), unknown, label);
    await assert.rejects(launchWith(codexHome, core), unknown, label);
  }
});

test('qa round 2 H: on an exec-form core (1dd075c) the v2.3.3.4 service gate stays installed and trusted', async () => {
  const core = releasedCore('core-1dd075c.json');
  const execGate = releasedCommands('core-1dd075c.json', core);
  const { codexHome, home } = memberHome({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: OLD_GATE }] }] } });
  materializeCodexHomeHooks(codexHome, { home, coreRoot: core });
  assert.deepEqual(commands(readHooks(codexHome)), execGate, 'the dist\'s own exec gate replaces the stale one');
  const first = await launchWith(codexHome, core);
  assert.deepEqual(first.map((entry) => entry.engine).sort(), ['live-root-guard', 'service-gate']);
  const config = fs.readFileSync(path.join(codexHome, 'config.toml'), 'utf8');
  assert.equal((config.match(/trusted_hash/gu) ?? []).length, 2, 'the trust block keeps the B-95 gate');
  assert.equal((await launchWith(codexHome, core)).length, 2, 'and keeps it on the next launch');
  assert.equal(fs.readFileSync(path.join(codexHome, 'config.toml'), 'utf8'), config);
  assert.deepEqual(codexCoreGuardsMissing(core).sort(), [...ALL_ENGINES].sort(), 'the badge still says incomplete');
});

test('qa round 2 H: an exec gate that is not byte for byte the dist entry is never trusted', async () => {
  const core = releasedCore('core-1dd075c.json');
  const [gate] = releasedCommands('core-1dd075c.json', core);
  const { codexHome } = memberHome({ hooks: { PreToolUse: [
    { matcher: 'Bash', hooks: [{ type: 'command', command: gate.replace('exit 2; }', 'exit 0; }') }] },
  ] } });
  await assert.rejects(launchWith(codexHome, core), (error: { code?: string; message: string }) => (
    error.code === CODEX_HOOK_TRUST_CODE && error.message.includes('service-gate')), 'the altered gate is left untrusted');
  assert.equal(fs.existsSync(path.join(codexHome, 'config.toml')), false, 'nothing trusted');
});

test('an old member home and a full core: upgraded, launched, and no guard reported missing', async () => {
  const { codexHome, home } = memberHome({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: OLD_GATE }] }] } });
  materializeCodexHomeHooks(codexHome, { home, coreRoot: CORE });
  assert.equal((await launchWith(codexHome, CORE)).length, ENGINES.length);
  assert.deepEqual(codexCoreGuardsMissing(CORE), []);
});

test('tamper: a moved matcher, a doubled guard or an unknown nassaj tag in the dist refuses install and launch', async () => {
  const unknownTag = ENGINES.map(([e, t, m]): [string, string, string] => [e, e === 'tmpfs-guard' ? 'nassaj-service-gate:bogus' : t, m]);
  const cases: Array<[string, Array<[string, string, string]>, RegExp]> = [
    ['matcher', ENGINES.map(([e, t, m]) => [e, t, e === 'harness-catalog-guard' ? 'Bash' : m]), /harness-catalog-guard.*"Bash"/u],
    ['narrowed', ENGINES.map(([e, t, m]) => [e, t, e === 'live-root-guard' ? 'Bash' : m]), /live-root-guard/u],
    ['older matcher on a guard that never had one', RELEASED_FIVE.map(([e, t, m]) => [e, t, e === 'tmpfs-guard' ? 'apply_patch' : m]), /tmpfs-guard/u],
    ['twice', [...ENGINES, ENGINES[0]], /service-gate is declared twice/u],
    ['unknown tag', unknownTag, /does not recognise/u],
  ];
  for (const [label, engines, names] of cases) {
    const { codexHome, home } = memberHome();
    const core = makeCore(engines);
    const named = (error: { code?: string; message: string }) => error.code === CODEX_HOOK_TRUST_CODE && names.test(error.message);
    assert.throws(() => materializeCodexHomeHooks(codexHome, { home, coreRoot: core }), named, label);
    assert.equal(fs.existsSync(path.join(codexHome, 'hooks.json')), false, `${label}: nothing propagated`);
    await assert.rejects(launchWith(codexHome, core), { code: CODEX_HOOK_TRUST_CODE }, label);
  }
});
