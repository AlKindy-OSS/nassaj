/**
 * T-1801 M7: the Codex model secret redaction hook (PostToolUse) in the member-home trust check.
 * nassaj-core ships it in dist/codex/hooks.json as the bundle's native-entries.json command; the
 * server installs and trusts it byte for byte, on PostToolUse and its own matcher only. It is not
 * a required guard: a core without it is not refused (owner decision 3: warn, not refuse); the
 * session badge reports Codex redaction as unenforced there (model-redaction-coverage).
 */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test, { after } from 'node:test';

// eslint-disable-next-line boundaries/no-unknown
import { NATIVE_REDACT_ENTRIES } from '../model-redaction/claude-hook-bundle-pin.js';

import {
  assertHomeHookPlacement, ensureCodexHomeHookTrust, isNassajCodexHookCommand, NASSAJ_CODEX_HOOK_MATCHERS,
  NASSAJ_CODEX_HOOK_TAGS, readCoreDist,
} from './codex-hook-trust.js';
import { materializeCodexHomeHooks } from './codex-home-hooks.js';

const roots: string[] = [];
after(() => { for (const root of roots) fs.rmSync(root, { recursive: true, force: true }); });
const tmp = (prefix: string) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  roots.push(dir);
  return dir;
};
const CORE = tmp('m7-core-');
const PASSTHROUGH = ['NASSAJ_LIVE_ROOT_GUARD', 'NASSAJ_LIVE_ROOT', 'PM2_HOME', 'NASSAJ_TMPFS_GUARD',
  'NASSAJ_TMPFS_GUARD_ENFORCE', 'NASSAJ_ZERO_RULE_ENFORCE', 'NASSAJ_RUNNER_SESSION'];
const TAGS: Record<string, string> = {
  'service-gate': '', 'live-root-guard': ':live-root', 'tmpfs-guard': ':tmpfs', 'zero-rule-guard': ':zero-rule',
  'config-protection': ':config-protection', 'key-path-guard': ':key-path', 'harness-catalog-guard': ':catalog',
};

/** nassaj-core's guard wrapper (the form codex-hook-trust.test.ts proves against the real dist). */
const guard = (engine: string) => {
  const keep = PASSTHROUGH.map((name) => `\${${name}+"${name}=$${name}"}`).join(' ');
  return `PATH=/usr/bin:/bin; f=@NASSAJ_CORE@/hooks/${engine}.js; l=@NASSAJ_CORE@/hooks/lib; n=/usr/bin/node; `
    + `[ -r "$f" ] && [ -r "$l/harness-hook.js" ] && [ -r "$l/harness-normalise.js" ] && [ -x "$n" ] || `
    + `{ echo "${engine}: engine $f, its libs in $l or $n missing; shell call blocked fail-closed" >&2; exit 2; }; `
    + `timeout 8 env -i HOME="$HOME" PATH=/usr/bin:/bin ${keep} "$n" "$f" --harness codex; r=$?; `
    + `[ $r = 0 ] && exit 0; [ $r = 2 ] || echo "${engine}: engine failed (exit $r); blocked fail-closed" >&2; `
    + `exit 2 # nassaj-service-gate${TAGS[engine]}`;
};
const REDACT = NATIVE_REDACT_ENTRIES.codex;
const PRE = Object.entries(NASSAJ_CODEX_HOOK_MATCHERS)
  .map(([engine, matcher]) => ({ matcher, hooks: [{ type: 'command', command: guard(engine) }] }));
const POST = [{ matcher: REDACT.matcher, hooks: [{ type: 'command', command: REDACT.command, timeout: REDACT.timeout }] }];
const render = (value: unknown) => JSON.parse(JSON.stringify(value).replaceAll('@NASSAJ_CORE@', CORE));

function declare(hooks: Record<string, unknown>) {
  fs.mkdirSync(path.join(CORE, 'dist', 'codex'), { recursive: true });
  fs.writeFileSync(path.join(CORE, 'dist', 'codex', 'hooks.json'), JSON.stringify({ hooks }));
}

/** A fake `codex app-server` whose hooks/list returns every handler of every event (keys as the CLI's). */
function fakeCli(codexHome: string) {
  const spawnImpl = () => {
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kill: () => true });
    child.stdin.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString().split('\n').filter(Boolean)) {
        const message = JSON.parse(line);
        if (message.id === 1) child.stdout.write(`${JSON.stringify({ id: 1, result: {} })}\n`);
        if (message.id !== 2) continue;
        const doc = JSON.parse(fs.readFileSync(path.join(codexHome, 'hooks.json'), 'utf8'));
        const hooks = Object.entries(doc.hooks as Record<string, Array<{ hooks: Array<{ command: string }> }>>)
          .flatMap(([event, groups]) => groups.map((group, index) => ({
            key: `${path.join(codexHome, 'hooks.json')}:${event === 'PreToolUse' ? 'pre_tool_use' : 'post_tool_use'}:${index}:0`,
            command: group.hooks[0].command, currentHash: `sha256:${String(index % 10).repeat(64)}`, trustStatus: 'trusted',
            source: 'user', sourcePath: path.join(codexHome, 'hooks.json'),
          })));
        child.stdout.write(`${JSON.stringify({ id: 2, result: { data: [{ hooks }] } })}\n`);
      }
    });
    return child;
  };
  return spawnImpl as never;
}

test('M7: the exact redaction command is nassaj\'s; any change to it is not', () => {
  const rendered = REDACT.command.replaceAll('@NASSAJ_CORE@', CORE);
  assert.equal(isNassajCodexHookCommand(rendered), true);
  for (const forged of [
    rendered.replace('--harness codex', '--harness agy'),
    rendered.replace(`d=${CORE}/`, 'd=relative/'),
    `${rendered}; touch /tmp/x`,
    rendered.replace('timeout', 'nice'),
  ]) assert.equal(isNassajCodexHookCommand(forged), false, forged);
  assert.ok(NASSAJ_CODEX_HOOK_TAGS.includes('nassaj-service-gate:secret-redact'), 'the launch owns the tag in member homes');
});

test('M7: a core that ships the redaction entry installs it on PostToolUse; the guard set stays complete', () => {
  declare({ PreToolUse: PRE, PostToolUse: POST });
  const dist = readCoreDist(CORE);
  assert.deepEqual(dist.missing, []);
  assert.deepEqual(dist.partial, []);
  assert.equal(dist.matchers['model-secret-redact'], REDACT.matcher);
  assert.deepEqual(dist.hooks.PostToolUse, render(POST));
  assert.equal(dist.redact, true);
});

test('M7: a core without it is not refused (optional), and reports redact=false', () => {
  declare({ PreToolUse: PRE });
  const dist = readCoreDist(CORE);
  assert.deepEqual(dist.missing, []);
  assert.equal(dist.redact, false);
  assert.equal(Object.hasOwn(dist.matchers, 'model-secret-redact'), false);
});

const MUTATED = { ...POST[0], hooks: [{ ...POST[0].hooks[0], command: REDACT.command.replace('-s KILL 4', '-s KILL 5') }] };
const WIDENED = { ...POST[0], matcher: '.*' };

test('qa round 1 H3: a redaction entry this server does not know is optional-unknown, never tamper', () => {
  for (const [what, hooks] of [
    ['mutated wrapper', { PreToolUse: PRE, PostToolUse: [MUTATED] }],
    ['widened matcher', { PreToolUse: PRE, PostToolUse: [WIDENED] }],
    ['on PreToolUse', { PreToolUse: [...PRE, { matcher: REDACT.matcher, hooks: POST[0].hooks }] }],
  ] as const) {
    declare(hooks);
    const dist = readCoreDist(CORE);
    assert.deepEqual([dist.missing, dist.partial, dist.redact], [[], [], false], what);
    assert.equal(Object.hasOwn(dist.matchers, 'model-secret-redact'), false, `${what}: not required`);
    assert.equal(JSON.stringify(dist.hooks).includes('secret-redact'), false, `${what}: not installed`);
  }
});

test('qa round 1 H3: with a mutated core entry the launch still runs, without the redaction hook', async () => {
  declare({ PreToolUse: PRE, PostToolUse: [MUTATED] });
  const root = tmp('m7-h3-');
  const codexHome = path.join(root, 'users', '8', '.codex');
  fs.mkdirSync(codexHome, { recursive: true });
  fs.writeFileSync(path.join(codexHome, 'hooks.json'), JSON.stringify({ hooks: render({ PostToolUse: [MUTATED] }) }));
  assert.equal(materializeCodexHomeHooks(codexHome, { home: root, coreRoot: CORE }).ok, true);
  const doc = JSON.parse(fs.readFileSync(path.join(codexHome, 'hooks.json'), 'utf8'));
  assert.equal(JSON.stringify(doc).includes('secret-redact'), false, 'the unknown entry is removed, not installed');
  const entries = await ensureCodexHomeHookTrust({ codexBin: '/bin/codex', codexHome, cwd: codexHome, spawnImpl: fakeCli(codexHome), coreRoot: CORE });
  assert.equal(entries.length, PRE.length);
});

test('a home that moved the exact redaction entry is refused like any moved guard', () => {
  const moved = JSON.stringify({ hooks: render({ PreToolUse: PRE, PostToolUse: [{ ...POST[0], matcher: 'Bash' }] }) });
  assert.throws(() => assertHomeHookPlacement(moved, '/m/hooks.json'), /model-secret-redact runs on PostToolUse matcher "Bash"/u);
});

test('M7: the launch installs and trusts the redaction entry in a member home, next to the member\'s own hooks', async () => {
  declare({ PreToolUse: PRE, PostToolUse: POST });
  const root = tmp('m7-home-');
  const codexHome = path.join(root, 'users', '7', '.codex');
  fs.mkdirSync(codexHome, { recursive: true });
  const own = { matcher: 'Bash', hooks: [{ type: 'command', command: 'echo member-own' }] };
  fs.writeFileSync(path.join(codexHome, 'hooks.json'), JSON.stringify({ hooks: { PostToolUse: [own] } }));
  assert.equal(materializeCodexHomeHooks(codexHome, { home: root, coreRoot: CORE }).ok, true);
  const doc = JSON.parse(fs.readFileSync(path.join(codexHome, 'hooks.json'), 'utf8'));
  assert.deepEqual(doc.hooks.PostToolUse, [own, ...render(POST)]);
  const entries = await ensureCodexHomeHookTrust({ codexBin: '/bin/codex', codexHome, cwd: codexHome, spawnImpl: fakeCli(codexHome), coreRoot: CORE });
  assert.ok(entries.some((entry: { engine?: string | null }) => entry.engine === 'model-secret-redact'));
  assert.equal(entries.length, PRE.length + 1, 'the member hook stays untrusted; every nassaj hook is trusted');
});

test('B-2153: side and terminal launches select only the exact trusted home redactor, never a neighbour', async () => {
  const { readTrustedHomeRedactor } = await import('./codex-hook-trust.js');
  const codexHome = tmp('b2153-home-');
  const config = path.join(codexHome, 'hooks.json');
  const sibling = { matcher: 'Bash', hooks: [{ command: 'exit 0 # nassaj-service-gate:secret-redact' }] };
  const input = { codexBin: 'fake', codexDigest: 'fixture', codexHome, cwd: codexHome, spawnImpl: fakeCli(codexHome) };
  fs.writeFileSync(config, JSON.stringify(render({ hooks: { PostToolUse: [sibling, ...POST] } })));
  const original = fs.readFileSync(config, 'utf8');
  assert.equal((await readTrustedHomeRedactor(input))?.key, `${config}:post_tool_use:1:0`);
  assert.equal(fs.readFileSync(config, 'utf8'), original);
  fs.writeFileSync(config, JSON.stringify({ hooks: { PostToolUse: [sibling] } }));
  assert.equal(await readTrustedHomeRedactor(input), null);
});
