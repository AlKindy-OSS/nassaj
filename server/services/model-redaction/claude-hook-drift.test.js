/**
 * T-1801 M6 (ADR-236 §6, Coverage): the spawn drift check of the Claude redaction hook. Each state
 * comes from a temp HOME under /var/tmp with the bundle installed by the real installer; the real
 * nassaj-core, ~/.claude and /usr/bin are never touched (binaries are a test seam).
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { after, describe, it } from 'node:test';

import { applyInstall, planInstall } from '../../../scripts/claude-redaction-hook-bundle.mjs';

import { CLAUDE_HOOK_BUNDLE_FILES, NATIVE_ONLY_BUNDLE_FILES } from './claude-hook-bundle-pin.js';
import {
  checkClaudeHookDrift, claudeHookStateForUser, DRIFT_ENTRY_TTL_MS, getClaudeHookDriftForUser, getClaudeHookDriftStatus,
  recordClaudeHookDrift, resetClaudeHookDriftForTests,
} from './claude-hook-drift.js';

const repo = path.resolve(import.meta.dirname, '..', '..', '..');
const root = fs.mkdtempSync(path.join(fs.realpathSync('/var/tmp'), 'm6-drift-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));
const BUNDLE = 'nassaj-core/hooks/model-secret-redact';
const allPresent = () => true;
let seq = 0;

/** A HOME with nassaj-core settings holding a sibling hook; `install` runs the real installer. */
function home({ install = true } = {}) {
  seq += 1;
  const dir = path.join(root, `h${seq}`);
  fs.mkdirSync(path.join(dir, 'nassaj-core/hooks'), { recursive: true });
  const settings = { hooks: { PostToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'node other.js' }] }] } };
  fs.writeFileSync(path.join(dir, 'nassaj-core/settings.json'), `${JSON.stringify(settings, null, 2)}\n`);
  if (install) applyInstall(planInstall(path.join(dir, 'nassaj-core'), repo), repo);
  return dir;
}
const settingsOf = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'nassaj-core/settings.json'), 'utf8'));
const sources = (settings, label = 'user settings') => [{ file: 'x', label, status: 'ok', settings }];
const check = (dir, settings = settingsOf(dir), extra = {}) => checkClaudeHookDrift({ sources: sources(settings), home: dir,
  isExecutable: allPresent, ...extra });

describe('T-1801 M6 Claude hook drift check at spawn', () => {
  it('installed and intact → ok', () => {
    const dir = home();
    assert.deepEqual(check(dir).problems, []);
    assert.equal(check(dir).state, 'ok');
  });

  it('nothing installed → not_installed (a warning state, not drift)', () => {
    const result = check(home({ install: false }));
    assert.equal(result.state, 'not_installed');
    assert.deepEqual(result.problems.sort(), ['bundle_missing', 'guard_entry_missing', 'redact_entry_missing']);
  });

  it('a dropped or changed entry is drift', () => {
    const dir = home();
    const dropped = settingsOf(dir);
    dropped.hooks.PreToolUse = [];
    assert.deepEqual(check(dir, dropped).problems, ['guard_entry_missing']);
    const changed = settingsOf(dir);
    changed.hooks.PostToolUse[1].hooks[0].command = 'exit 0 # nassaj-service-gate:secret-redact';
    const result = check(dir, changed);
    assert.equal(result.state, 'drift');
    assert.deepEqual(result.problems, ['redact_entry_changed']);
    const matcher = settingsOf(dir);
    matcher.hooks.PostToolUse[1].matcher = 'Read';
    assert.deepEqual(check(dir, matcher).problems, ['redact_entry_changed']);
  });

  it('bundle missing, tampered or outdated is drift', () => {
    const missing = home();
    fs.rmSync(path.join(missing, BUNDLE), { recursive: true });
    assert.deepEqual(check(missing).problems, ['bundle_missing']);
    assert.equal(check(missing).state, 'drift');
    const tampered = home();
    fs.appendFileSync(path.join(tampered, BUNDLE, 'hook.js'), '\n// x\n');
    assert.deepEqual(check(tampered).problems, ['bundle_tampered']);
    const outdated = home();
    const file = path.join(outdated, BUNDLE, 'hook.js');
    fs.appendFileSync(file, '\n');
    const manifestFile = path.join(outdated, BUNDLE, 'MANIFEST.json');
    const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
    manifest.files['hook.js'] = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    fs.writeFileSync(manifestFile, JSON.stringify(manifest));
    assert.deepEqual(check(outdated).problems, ['bundle_outdated']);
  });

  it('T-1801 M7 qa M6: the Codex/agy files never make the Claude hook read as drift', () => {
    const preM7 = home();
    for (const name of NATIVE_ONLY_BUNDLE_FILES) fs.rmSync(path.join(preM7, BUNDLE, name));
    assert.deepEqual(check(preM7).problems, [], 'a core that predates M7 keeps a working Claude hook');
    const nativeChanged = home();
    fs.appendFileSync(path.join(nativeChanged, BUNDLE, 'native-engine.js'), '\n// x\n');
    assert.deepEqual(check(nativeChanged).problems, []);
    const planted = home();
    fs.writeFileSync(path.join(planted, BUNDLE, 'other.js'), 'x');
    assert.deepEqual(check(planted).problems, ['bundle_tampered'], 'any other extra file still counts');
    for (const name of NATIVE_ONLY_BUNDLE_FILES) assert.equal(Object.hasOwn(CLAUDE_HOOK_BUNDLE_FILES, name), false);
  });

  it('a missing /usr/bin/node, env or timeout is reported (the wrapper would pass raw output)', () => {
    const result = check(home(), undefined, { isExecutable: (file) => file !== '/usr/bin/timeout' });
    assert.equal(result.state, 'drift');
    assert.deepEqual(result.problems, ['binary_missing:timeout']);
  });

  it('disableAllHooks, managed-only hooks without the entries and a foreign updatedToolOutput hook are drift', () => {
    const dir = home();
    assert.deepEqual(check(dir, { ...settingsOf(dir), disableAllHooks: true }).problems, ['hooks_disabled']);
    const managedOnly = checkClaudeHookDrift({ sources: [...sources(settingsOf(dir)),
      ...sources({ allowManagedHooksOnly: true }, 'managed policy settings')], home: dir, isExecutable: allPresent });
    assert.deepEqual(managedOnly.problems.sort(), ['guard_entry_missing', 'redact_entry_missing']);
    const script = path.join(dir, 'rewrite.js');
    fs.writeFileSync(script, 'console.log(JSON.stringify({hookSpecificOutput:{updatedToolOutput:"x"}}))\n');
    const foreign = settingsOf(dir);
    foreign.hooks.PostToolUse.push({ matcher: '*', hooks: [{ type: 'command', command: `node ${script}` }] });
    assert.deepEqual(check(dir, foreign).problems, ['foreign_output_hook']);
  });

  it('I9: results are kept per user; the owner sees the worst state, a member their own', () => {
    resetClaudeHookDriftForTests();
    const ok = check(home());
    const broken = home();
    fs.rmSync(path.join(broken, BUNDLE), { recursive: true });
    const drift = check(broken);
    assert.equal(recordClaudeHookDrift(1, drift), true, 'a new state is a change');
    assert.equal(recordClaudeHookDrift(1, { ...drift, checkedAt: 'later' }), false, 'the same state again is not');
    recordClaudeHookDrift(2, ok);
    assert.equal(getClaudeHookDriftForUser(2).state, 'ok');
    assert.equal(getClaudeHookDriftForUser(1).state, 'drift');
    assert.equal(getClaudeHookDriftForUser(3), null);
    const owner = getClaudeHookDriftStatus();
    assert.equal(owner.state, 'drift');
    assert.deepEqual(owner.problems, ['bundle_missing']);
    assert.deepEqual(Object.keys(owner.byUser).sort(), ['1', '2']);
  });

  it('R2-1: a member sees their own state; the node-wide worst state only before their first spawn', () => {
    resetClaudeHookDriftForTests();
    const ok = check(home());
    const broken = home();
    fs.rmSync(path.join(broken, BUNDLE), { recursive: true });
    recordClaudeHookDrift(1, check(broken));
    recordClaudeHookDrift(2, ok);
    assert.equal(claudeHookStateForUser(2), 'ok', 'a healthy member is not warned for another member');
    assert.equal(claudeHookStateForUser(1), 'drift');
    assert.equal(claudeHookStateForUser(3), 'drift', 'no spawn of their own yet: the worst known state');
  });

  it('R2-1: an entry older than the expiry is forgotten (no sticky state)', () => {
    resetClaudeHookDriftForTests();
    const broken = home();
    fs.rmSync(path.join(broken, BUNDLE), { recursive: true });
    const t0 = Date.parse('2026-12-04T00:00:00Z');
    recordClaudeHookDrift(1, check(broken), { now: t0 });
    recordClaudeHookDrift(2, check(home()), { now: t0 + DRIFT_ENTRY_TTL_MS });
    const later = t0 + DRIFT_ENTRY_TTL_MS + 1;
    assert.equal(getClaudeHookDriftForUser(1, { now: later }), null);
    assert.equal(getClaudeHookDriftStatus({ now: later }).state, 'ok', 'the expired drift no longer counts');
    assert.deepEqual(Object.keys(getClaudeHookDriftStatus({ now: later }).byUser), ['2']);
    assert.equal(getClaudeHookDriftForUser(1, { now: t0 + 1 }), null, 'pruned once expired');
  });

  it('I7: a FIFO as a hook script or inside the bundle never blocks the check', () => {
    const dir = home();
    const fifoScript = path.join(dir, 'hook-fifo.js');
    spawnSync('mkfifo', [fifoScript, path.join(dir, BUNDLE, 'extra.js')]);
    const settings = settingsOf(dir);
    settings.hooks.PostToolUse.push({ matcher: '*', hooks: [{ type: 'command', command: `node ${fifoScript}` }] });
    const script = `import('${path.join(import.meta.dirname, 'claude-hook-drift.js')}').then((m) => console.log(JSON.stringify(`
      + `m.checkClaudeHookDrift({ sources: [{ label: 'u', status: 'ok', settings: ${JSON.stringify(settings)} }], home: '${dir}',`
      + ` isExecutable: () => true }).problems)))`;
    const r = spawnSync(process.execPath, ['--import', 'tsx', '-e', script], { encoding: 'utf8', timeout: 8000, cwd: repo });
    assert.equal(r.status, 0, `the check returned instead of blocking: ${r.stderr}`);
    assert.deepEqual(JSON.parse(r.stdout), ['bundle_tampered']);
  });
});
