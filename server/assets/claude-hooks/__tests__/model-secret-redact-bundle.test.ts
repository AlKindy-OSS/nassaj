/**
 * T-1801 M4 (ADR-236 §3c, §4 K5): the hook bundle stays in step with the canonical detector,
 * installs into a nassaj-core tree as planned, and its settings wrapper fails closed.
 * Every nassaj-core here is a temp copy under /var/tmp; the real one is never touched.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  BUNDLE_REL, CORE_BUNDLE_REL, LIB_SOURCES, applyInstall, applyUninstall, checkBundle, coreMatchesHome, planInstall,
  planUninstall, refuseDirtyCore, withoutTagged,
} from '../../../../scripts/claude-redaction-hook-bundle.mjs';
import { SECRET_REDACT_HOOK_TAG } from '../../../services/permission-parity/claude-hook-runner.js';
import { CLAUDE_HOOK_LIB_DIGEST } from '../../../services/model-redaction/claude-hook-lib-digest.js';
import { computeLibDigest } from '../model-secret-redact/lib-digest.js';
import { verifyManifest } from '../model-secret-redact/verify-manifest.js';
import {
  buildHostSetDocument, ensureHostKey, writeHostSet, writeProvisionedMarker,
} from '../model-secret-redact/lib/services/model-redaction/host-fingerprint-set.js';
import { withheldText } from '../model-secret-redact/claude-shapes.js';
import { markerText } from '../../../services/model-redaction/marker-text.js';
import { CORE_BUNDLE_DIR_WORD, renderEntry } from '../../../services/model-redaction/redaction-entries.js';

type Row = Record<string, any>;
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const bundle = path.join(repo, BUNDLE_REL);
const root = fs.mkdtempSync(path.join(fs.realpathSync('/var/tmp'), 'm4-bundle-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));
/** T-2147: the entries as the maintainer install renders them for nassaj-core (`$HOME/nassaj-core/…`). */
const entry = renderEntry(JSON.parse(fs.readFileSync(path.join(bundle, 'settings-entry.json'), 'utf8')), CORE_BUNDLE_DIR_WORD);
let seq = 0;

/** A fake nassaj-core with a settings.json that already holds other PostToolUse hooks. */
function fakeCore() {
  seq += 1;
  const core = path.join(root, `home${seq}`, 'nassaj-core');
  fs.mkdirSync(path.join(core, 'hooks'), { recursive: true });
  const settings = { hooks: { PostToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'node other.js' }] }] } };
  fs.writeFileSync(path.join(core, 'settings.json'), `${JSON.stringify(settings, null, 2)}\n`);
  return core;
}

/** Seeds nassaj-core's settings.json with tagged entries (what a pre-U10-3 install left there). */
function seedTaggedPair(core: string, entries: Row[]) {
  const file = path.join(core, 'settings.json');
  const settings = JSON.parse(fs.readFileSync(file, 'utf8'));
  for (const e of entries) (settings.hooks[e.event] ??= []).push({ matcher: e.matcher, hooks: [e.hook] });
  fs.writeFileSync(file, `${JSON.stringify(settings, null, 2)}\n`);
}

/** Every file under `dir` with its sha256 (to prove a dry run writes nothing). */
function treeDigest(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (rel: string) => {
    for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
      const name = path.join(rel, e.name);
      if (e.isDirectory()) walk(name);
      else out[name] = crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, name))).digest('hex');
    }
  };
  walk('');
  return out;
}

describe('T-1801 M4 bundle parity (§3c)', () => {
  it('each library copy is byte-identical to its nassaj-dev source, and --check is clean', () => {
    for (const [copy, source] of LIB_SOURCES) {
      assert.ok(fs.readFileSync(path.join(bundle, copy)).equals(fs.readFileSync(path.join(repo, source))), `${copy} ≠ ${source}`);
    }
    assert.deepEqual(checkBundle(repo), []);
    assert.deepEqual(verifyManifest(bundle), []);
  });

  it('the server pins the digest the bundle computes', () => {
    assert.equal(CLAUDE_HOOK_LIB_DIGEST, computeLibDigest(bundle));
    assert.match(CLAUDE_HOOK_LIB_DIGEST, /^[0-9a-f]{64}$/);
  });

  it('a changed source or copy is reported as drift', () => {
    const fake = path.join(root, 'repo');
    fs.cpSync(path.join(repo, 'server', 'services'), path.join(fake, 'server', 'services'), { recursive: true,
      filter: (src) => !src.includes('node_modules') });
    fs.cpSync(bundle, path.join(fake, BUNDLE_REL), { recursive: true });
    fs.cpSync(path.join(repo, 'server/assets/claude-hooks/__tests__/fixtures'), path.join(fake, 'server/assets/claude-hooks/__tests__/fixtures'), { recursive: true });
    assert.deepEqual(checkBundle(fake), []);
    const [copy, source] = LIB_SOURCES[1];
    fs.appendFileSync(path.join(fake, source), '\n// drift\n');
    assert.ok(checkBundle(fake).some((line: string) => line.includes(copy)));
    fs.copyFileSync(path.join(repo, source), path.join(fake, source));
    fs.appendFileSync(path.join(fake, BUNDLE_REL, copy), ' ');
    const problems = checkBundle(fake);
    assert.ok(problems.some((line: string) => line.includes(copy)));
    assert.ok(problems.some((line: string) => line.includes('MANIFEST')));
  });

  it('the settings entry carries the R5 tag, a 10 s Claude timeout and the replaceable-tool matcher', () => {
    assert.equal(entry.event, 'PostToolUse');
    assert.equal(entry.matcher, 'Bash|Read|WebFetch|Agent|Task|Grep|Glob|mcp__.*|ReadMcpResourceTool');
    assert.match(entry.hook.command, /"\$t" -s KILL 3 "\$e" -i HOME="\$HOME" PATH=\/usr\/bin:\/bin "\$n" "\$d\/fallback.js"/, 'fallback is bounded too');
    assert.equal(entry.hook.timeout, 10);
    assert.ok(entry.hook.command.trimEnd().endsWith(SECRET_REDACT_HOOK_TAG));
    assert.match(entry.hook.command, /-s KILL 4 /);
    assert.match(entry.hook.command, /"\$e" -i HOME=/);
  });
});

describe('T-1801 M4 install into nassaj-core (dry run by default)', () => {
  it('the plan writes nothing; apply installs the bundle only; a second plan is all "same"', () => {
    const core = fakeCore();
    const before = treeDigest(core);
    const plan = planInstall(core, repo);
    assert.deepEqual(treeDigest(core), before, 'planning writes nothing');
    assert.ok(plan.files.every((f: Row) => f.action === 'create'));
    assert.equal('settings' in plan, false, 'ADR-236 U10-3: install plans no settings.json change');
    applyInstall(plan, repo);
    assert.deepEqual(verifyManifest(path.join(core, CORE_BUNDLE_REL)), []);
    const after = treeDigest(core);
    assert.equal(after['settings.json'], before['settings.json'], 'settings.json byte-identical');
    assert.ok(Object.keys(after).every((rel) => rel === 'settings.json' || rel.startsWith(`${CORE_BUNDLE_REL}/`)));
    const again = planInstall(core, repo);
    assert.ok(again.files.every((f: Row) => f.action === 'same'));
  });

  it('U10-3: install never adds or rewrites tagged settings entries; a stale extra file is removed', () => {
    const core = fakeCore();
    seedTaggedPair(core, [{ ...entry, hook: { ...entry.hook, command: `old ${SECRET_REDACT_HOOK_TAG}` } }]);
    const file = path.join(core, 'settings.json');
    const seeded = fs.readFileSync(file);
    fs.mkdirSync(path.join(core, CORE_BUNDLE_REL), { recursive: true });
    fs.writeFileSync(path.join(core, CORE_BUNDLE_REL, 'stale.js'), '');
    const plan = planInstall(core, repo);
    assert.deepEqual(plan.extra, ['stale.js']);
    applyInstall(plan, repo);
    assert.ok(fs.readFileSync(file).equals(seeded), 'settings.json untouched');
    assert.ok(!fs.existsSync(path.join(core, CORE_BUNDLE_REL, 'stale.js')));
    assert.deepEqual(verifyManifest(path.join(core, CORE_BUNDLE_REL)), []);
    const fresh = fakeCore();
    applyInstall(planInstall(fresh, repo), repo);
    assert.ok(!fs.readFileSync(path.join(fresh, 'settings.json'), 'utf8').includes(SECRET_REDACT_HOOK_TAG));
  });

  it('install replaces an existing bundle through a temp dir and leaves no temp files', () => {
    const core = fakeCore();
    applyInstall(planInstall(core, repo), repo);
    fs.appendFileSync(path.join(core, CORE_BUNDLE_REL, 'hook.js'), '\n// old\n');
    applyInstall(planInstall(core, repo), repo);
    assert.deepEqual(verifyManifest(path.join(core, CORE_BUNDLE_REL)), []);
    assert.deepEqual(fs.readdirSync(path.join(core, 'hooks')).sort(), ['model-secret-redact']);
    assert.deepEqual(fs.readdirSync(core).sort(), ['hooks', 'settings.json']);
  });

  it('install refuses a bundle that drifted from its sources (checkBundle before copy)', () => {
    const fake = path.join(root, 'repo-drift');
    fs.cpSync(path.join(repo, 'server', 'services'), path.join(fake, 'server', 'services'), { recursive: true });
    fs.cpSync(bundle, path.join(fake, BUNDLE_REL), { recursive: true });
    fs.cpSync(path.join(repo, 'server/assets/claude-hooks/__tests__/fixtures'), path.join(fake, 'server/assets/claude-hooks/__tests__/fixtures'), { recursive: true });
    fs.appendFileSync(path.join(fake, BUNDLE_REL, LIB_SOURCES[0][0]), ' ');
    const core = fakeCore();
    assert.throws(() => applyInstall(planInstall(core, fake), fake), /drift/);
    assert.ok(!fs.existsSync(path.join(core, CORE_BUNDLE_REL)));
  });

  it('a sibling hook keeps its group and matcher when the tagged entry is dropped', () => {
    const settings = { hooks: { PostToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'node other.js' },
      { type: 'command', command: `old ${SECRET_REDACT_HOOK_TAG}` }] }] } };
    assert.deepEqual(withoutTagged(settings).hooks.PostToolUse,
      [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'node other.js' }] }]);
  });

  it('uninstall: dry run writes nothing; apply removes the dir and only the tagged entry', () => {
    const core = fakeCore();
    applyInstall(planInstall(core, repo), repo);
    seedTaggedPair(core, [entry]);
    const before = treeDigest(core);
    const plan = planUninstall(core);
    assert.deepEqual(treeDigest(core), before);
    assert.equal(plan.removeDir, true);
    assert.equal(plan.settings.action, 'remove');
    applyUninstall(plan);
    assert.ok(!fs.existsSync(path.join(core, CORE_BUNDLE_REL)));
    const settings = JSON.parse(fs.readFileSync(path.join(core, 'settings.json'), 'utf8'));
    assert.deepEqual(settings.hooks.PostToolUse, [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'node other.js' }] }]);
    assert.deepEqual(fs.readdirSync(core).sort(), ['hooks', 'settings.json'], 'no temp file left');
    const again = planUninstall(core);
    assert.equal(again.removeDir, false);
    assert.equal(again.settings.action, 'same');
  });

  it('--core must be the nassaj-core the wrapper runs ($HOME/nassaj-core, links resolved)', () => {
    const home = path.join(root, 'core-home');
    fs.mkdirSync(path.join(home, 'nassaj-core'), { recursive: true });
    fs.symlinkSync(path.join(home, 'nassaj-core'), path.join(root, 'core-link'));
    assert.equal(coreMatchesHome(path.join(home, 'nassaj-core'), home), true);
    assert.equal(coreMatchesHome(path.join(root, 'core-link'), home), true);
    assert.equal(coreMatchesHome(path.join(root, 'repo'), home), false);
  });

  it('T-2147: the maintainer install keeps nassaj-core\'s $HOME/nassaj-core wrapper word', () => {
    assert.ok(entry.hook.command.startsWith('PATH=/usr/bin:/bin; d="$HOME/nassaj-core/hooks/model-secret-redact"; n='));
    assert.ok(!entry.hook.command.includes('@BUNDLE_DIR@'));
  });

  it('--install --apply refuses only when the bundle paths are dirty, not other nassaj-core files', () => {
    const core = fakeCore();
    const git = (...args: string[]) => spawnSync('git', ['-C', core, ...args], { encoding: 'utf8',
      env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } });
    git('init', '-q');
    git('add', '-A');
    git('commit', '-qm', 'core');
    assert.doesNotThrow(() => refuseDirtyCore(core));
    fs.writeFileSync(path.join(core, 'settings.json'), '{}\n');
    fs.writeFileSync(path.join(core, 'notes.md'), 'other session\n');
    assert.doesNotThrow(() => refuseDirtyCore(core), 'dirt outside the bundle dir belongs to others');
    fs.mkdirSync(path.join(core, CORE_BUNDLE_REL), { recursive: true });
    fs.writeFileSync(path.join(core, CORE_BUNDLE_REL, 'hook.js'), '// untracked\n');
    assert.throws(() => refuseDirtyCore(core), /uncommitted changes under hooks\/model-secret-redact/);
    git('add', CORE_BUNDLE_REL);
    git('commit', '-qm', 'bundle');
    assert.doesNotThrow(() => refuseDirtyCore(core));
    fs.appendFileSync(path.join(core, CORE_BUNDLE_REL, 'hook.js'), '// edit\n');
    assert.throws(() => refuseDirtyCore(core), /uncommitted changes/);
  });

  it('verify-manifest flags a tampered installed file', () => {
    const core = fakeCore();
    applyInstall(planInstall(core, repo), repo);
    fs.appendFileSync(path.join(core, CORE_BUNDLE_REL, 'claude-shapes.js'), '\n');
    assert.deepEqual(verifyManifest(path.join(core, CORE_BUNDLE_REL)), ['file drift: claude-shapes.js']);
  });
});

describe('T-1801 M4 settings wrapper (K5): spawned as Claude spawns it', () => {
  const token = `ghp_${'a1B2c3D4e5'.repeat(4)}`;
  const payload = JSON.stringify({ hook_event_name: 'PostToolUse', session_id: 's', tool_name: 'Bash', tool_input: { command: 'cat .env' },
    tool_response: { stdout: `GITHUB_TOKEN=${token}\n`, stderr: '', interrupted: false, isImage: false, noOutputExpected: false } });

  /** A temp HOME with the bundle installed; `mutate` rewrites hook.js; `provisioned` writes a set. */
  function home(opts: { mutate?: (s: string) => string, provisioned?: boolean } = {}) {
    const core = fakeCore();
    applyInstall(planInstall(core, repo), repo);
    const hookFile = path.join(core, CORE_BUNDLE_REL, 'hook.js');
    if (opts.mutate) fs.writeFileSync(hookFile, opts.mutate(fs.readFileSync(hookFile, 'utf8')));
    const homeDir = path.dirname(core);
    if (opts.provisioned !== false) {
      const dir = path.join(homeDir, '.config', 'nassaj', 'redaction');
      writeHostSet(dir, buildHostSetDocument({ key: ensureHostKey(dir), values: [] }));
      writeProvisionedMarker(dir);
    }
    return homeDir;
  }
  const run = (homeDir: string, env: Row = {}, shell = 'bash') => spawnSync(shell, ['-c', entry.hook.command],
    { input: payload, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: homeDir, ...env }, timeout: 15000 });
  const replaced = (stdout: string) => (stdout ? JSON.parse(stdout).hookSpecificOutput.updatedToolOutput.stdout : null);

  it('healthy engine: exit 0 and the redacted JSON without the token (bash and sh)', () => {
    const homeDir = home();
    for (const shell of ['bash', 'sh']) {
      const r = run(homeDir, {}, shell);
      assert.equal(r.status, 0, r.stderr);
      assert.equal(replaced(r.stdout), `GITHUB_TOKEN=${markerText('github-token', 1)}\n`);
    }
  });

  it('engine load error, runtime crash or exit 0 without the token → fallback WITHHELD (engine_failed)', () => {
    for (const mutate of [(s: string) => `${s}\n}}} (`, () => 'throw new Error("x")', () => 'process.exit(0)']) {
      const r = run(home({ mutate }));
      assert.equal(r.status, 0);
      assert.equal(replaced(r.stdout), withheldText('engine_failed', 0));
    }
  });

  it('engine hang → hard kill at 4 s → fallback WITHHELD (deadline), well under Claude\'s 10 s', () => {
    const started = Date.now();
    const r = run(home({ mutate: () => 'for (;;) {}' }));
    assert.equal(replaced(r.stdout), withheldText('deadline', 0));
    assert.ok(Date.now() - started < 8000);
  });

  it('engine broken on an unprovisioned node → raw passes (R1)', () => {
    const r = run(home({ mutate: () => 'throw new Error("x")', provisioned: false }));
    assert.equal(r.status, 0);
    assert.equal(r.stdout, '');
  });

  it('NODE_OPTIONS injection cannot fake the allow token (env -i)', () => {
    const inject = path.join(root, 'inject.cjs');
    fs.writeFileSync(inject, 'process.stdout.write("nassaj-model-redact:ok:v1"); process.exit(0);\n');
    const r = run(home(), { NODE_OPTIONS: `--require ${inject}` });
    assert.equal(replaced(r.stdout), `GITHUB_TOKEN=${markerText('github-token', 1)}\n`);
  });

  it('bundle missing entirely → exit 0 with a stderr line (declared gap: hook not installed)', () => {
    const r = run(path.join(root, 'no-such-home'));
    assert.equal(r.status, 0);
    assert.equal(r.stdout, '');
    assert.match(r.stderr, /engine and fallback failed/);
  });
});

describe('T-1801 M6 PreToolUse write guard entry (install, uninstall, K5 wrapper)', () => {
  const guardEntry = renderEntry(JSON.parse(fs.readFileSync(path.join(bundle, 'write-guard-entry.json'), 'utf8')), CORE_BUNDLE_DIR_WORD);
  const MARK = `${markerText('github-token', 1)}`;

  it('the entry is a tagged PreToolUse hook on the write tools and Bash, 10 s timeout', () => {
    assert.equal(guardEntry.event, 'PreToolUse');
    assert.equal(guardEntry.matcher, 'Edit|Write|MultiEdit|NotebookEdit|Bash|Monitor');
    assert.equal(guardEntry.hook.timeout, 10);
    assert.ok(guardEntry.hook.command.trimEnd().endsWith(SECRET_REDACT_HOOK_TAG));
    assert.match(guardEntry.hook.command, /-s KILL 4 "\$e" -i HOME=/);
  });

  it('install adds no entry (U10-3); uninstall removes a seeded pair and keeps siblings', () => {
    const core = fakeCore();
    const file = path.join(core, 'settings.json');
    const seeded = JSON.parse(fs.readFileSync(file, 'utf8'));
    seeded.hooks.PreToolUse = [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'node guard.js' }] }];
    fs.writeFileSync(file, `${JSON.stringify(seeded, null, 2)}\n`);
    const seededText = fs.readFileSync(file, 'utf8');
    applyInstall(planInstall(core, repo), repo);
    assert.equal(fs.readFileSync(file, 'utf8'), seededText);
    seedTaggedPair(core, [entry, guardEntry]);
    applyUninstall(planUninstall(core));
    const removed = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepEqual(removed.hooks.PreToolUse, seeded.hooks.PreToolUse);
    assert.deepEqual(removed.hooks.PostToolUse, seeded.hooks.PostToolUse);
  });

  /** A temp HOME with the bundle installed; `mutate` rewrites pre-hook.js; `missing` removes the bundle. */
  function guardHome(opts: { mutate?: (s: string) => string, missing?: boolean } = {}) {
    const core = fakeCore();
    applyInstall(planInstall(core, repo), repo);
    const hookFile = path.join(core, CORE_BUNDLE_REL, 'pre-hook.js');
    if (opts.mutate) fs.writeFileSync(hookFile, opts.mutate(fs.readFileSync(hookFile, 'utf8')));
    if (opts.missing) fs.rmSync(path.join(core, CORE_BUNDLE_REL), { recursive: true });
    fs.mkdirSync(path.join(path.dirname(core), '.config', 'nassaj', 'redaction'), { recursive: true });
    return path.dirname(core);
  }
  const call = (homeDir: string, tool_name: string, tool_input: Row, env: Row = {}, cwd = homeDir) => spawnSync('bash', ['-c', guardEntry.hook.command], {
    input: JSON.stringify({ hook_event_name: 'PreToolUse', session_id: 's', cwd, tool_name, tool_input }),
    encoding: 'utf8', env: { PATH: process.env.PATH, HOME: homeDir, ...env }, timeout: 15000 });

  it('B-2332: the installed pre-hook permits PNG cleanup in a fresh directory and still protects its deployment', () => {
    const homeDir = guardHome();
    const cwd = fs.mkdtempSync(path.join(homeDir, 'exports-'));
    fs.writeFileSync(path.join(cwd, 'report.png'), '');
    const input = { command: 'rm *.png' };
    const cleanup = call(homeDir, 'Bash', input, {}, cwd);
    assert.equal(cleanup.status, 0, cleanup.stderr);
    assert.equal(call(homeDir, 'Bash', input, {}, path.join(homeDir, '.config/nassaj/redaction')).status, 2);
    fs.symlinkSync(path.join(homeDir, 'nassaj-core/settings.json'), path.join(cwd, '.hidden.png'));
    assert.equal(call(homeDir, 'Bash', input, {}, cwd).status, 2);
  });

  it('healthy guard: a marker write exits 2 with the reason and logs an event; a normal write exits 0', () => {
    const homeDir = guardHome();
    const denied = call(homeDir, 'Write', { file_path: '.env', content: `T=${MARK}` });
    assert.equal(denied.status, 2);
    assert.match(denied.stderr, /model-redaction guard/);
    const events = fs.readFileSync(path.join(homeDir, '.config/nassaj/redaction/hook-events.jsonl'), 'utf8');
    assert.match(events, /"event":"redaction_write_denied".*"code":"marker_write"/);
    assert.ok(!events.includes(MARK), 'the content is never logged');
    assert.equal(call(homeDir, 'Write', { file_path: 'a.txt', content: 'hello' }).status, 0);
    assert.equal(call(homeDir, 'Bash', { command: 'rm ~/.config/nassaj/redaction/host.fp' }).status, 2);
  });

  it('bundle missing or engine broken: a marker or guarded path fails closed, the rest passes', () => {
    for (const homeDir of [guardHome({ missing: true }), guardHome({ mutate: () => 'throw new Error("x")' }),
      guardHome({ mutate: () => 'process.exit(0)' })]) {
      const denied = call(homeDir, 'Bash', { command: `echo T=${MARK} > .env` });
      assert.equal(denied.status, 2);
      assert.match(denied.stderr, /fail-closed/);
      assert.equal(call(homeDir, 'Bash', { command: 'rm -f ~/.config/nassaj/redaction/provisioned' }).status, 2);
      assert.equal(call(homeDir, 'Bash', { command: 'ls' }).status, 0);
    }
  });

  it('NODE_OPTIONS injection cannot fake the allow token (env -i)', () => {
    const inject = path.join(root, 'inject-guard.cjs');
    fs.writeFileSync(inject, 'process.stdout.write("nassaj-model-write-guard:allow:v1"); process.exit(0);\n');
    const r = call(guardHome(), 'Write', { file_path: '.env', content: `T=${MARK}` }, { NODE_OPTIONS: `--require ${inject}` });
    assert.equal(r.status, 2);
  });
});
