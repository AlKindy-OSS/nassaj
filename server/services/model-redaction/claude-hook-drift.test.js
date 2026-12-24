/**
 * T-1801 M6 (ADR-236 §6, Coverage), T-2147 (Addendum U3): the spawn drift check of the Claude
 * redaction hook. Each state comes from a temp HOME under /var/tmp whose bundle the server deployer
 * (ensureRedactionBundle) put under that HOME's own data root; the real nassaj-core, ~/.claude, the
 * real data dir and /usr/bin are never touched (binaries are a test seam).
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after, describe, it } from 'node:test';

import { CLAUDE_HOOK_ENTRIES } from './claude-hook-bundle-pin.js';
import {
  checkClaudeHookDrift, claudeHookStateForUser, DRIFT_ENTRY_TTL_MS, getClaudeHookDriftForUser, getClaudeHookDriftStatus,
  recordClaudeHookDrift, resetClaudeHookDriftForTests,
} from './claude-hook-drift.js';
import { ensureRedactionBundle } from './redaction-bundle-deploy.js';
import { CORE_BUNDLE_DIR_WORD, renderEntry, withRedactionEntries } from './redaction-entries.js';

const repo = path.resolve(import.meta.dirname, '..', '..', '..');
const SRC = path.join(repo, 'server/assets/claude-hooks/model-secret-redact');
const root = fs.mkdtempSync(path.join(fs.realpathSync('/var/tmp'), 'm6-drift-'));
after(() => {
  spawnSync('chmod', ['-R', 'u+w', root]);
  fs.rmSync(root, { recursive: true, force: true });
});
const allPresent = () => true;
const quiet = { warn() {} };
let seq = 0;

/** A HOME whose settings hold a sibling hook and, when deployed, the server's rendered pair. */
function home({ deploy = true } = {}) {
  seq += 1;
  const dir = path.join(root, `h${seq}`);
  fs.mkdirSync(dir, { recursive: true });
  const redaction = deploy ? ensureRedactionBundle({ root: path.join(dir, 'data', 'model-secret-redact'), sourceDir: SRC, logger: quiet }) : null;
  const base = { PostToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'node other.js' }] }] };
  const settings = { hooks: redaction ? withRedactionEntries(base, redaction.entries) : base };
  fs.writeFileSync(path.join(dir, 'settings.json'), `${JSON.stringify(settings, null, 2)}\n`);
  return { dir, redaction };
}
const settingsOf = (h) => JSON.parse(fs.readFileSync(path.join(h.dir, 'settings.json'), 'utf8'));
const sources = (settings, label = 'user settings') => [{ file: 'x', label, status: 'ok', settings }];
const check = (h, settings = settingsOf(h), extra = {}) => checkClaudeHookDrift({ sources: sources(settings), home: h.dir,
  isExecutable: allPresent, redaction: h.redaction, ...extra });
/** Makes the sealed deployed dir writable so a test can tamper with it. */
const unseal = (h) => spawnSync('chmod', ['-R', 'u+w', h.redaction.dir]);
const broken = () => {
  const h = home();
  unseal(h);
  fs.rmSync(h.redaction.dir, { recursive: true });
  return h;
};

describe('T-1801 M6 / T-2147 Claude hook drift check at spawn', () => {
  it('deployed and intact → ok', () => {
    const h = home();
    assert.equal(h.redaction.verified, true);
    assert.deepEqual(check(h).problems, []);
    assert.equal(check(h).state, 'ok');
  });

  it('nothing deployed in this process and no entries → not_installed (a warning state, not drift)', () => {
    const result = check(home({ deploy: false }));
    assert.equal(result.state, 'not_installed');
    assert.deepEqual(result.problems.sort(), ['bundle_missing', 'guard_entry_missing', 'redact_entry_missing']);
  });

  it('a dropped or changed entry is drift', () => {
    const h = home();
    const dropped = settingsOf(h);
    dropped.hooks.PreToolUse = [];
    assert.deepEqual(check(h, dropped).problems, ['guard_entry_missing']);
    const changed = settingsOf(h);
    changed.hooks.PostToolUse[1].hooks[0].command = 'exit 0 # nassaj-service-gate:secret-redact';
    const result = check(h, changed);
    assert.equal(result.state, 'drift');
    assert.deepEqual(result.problems, ['redact_entry_changed']);
    const matcher = settingsOf(h);
    matcher.hooks.PostToolUse[1].matcher = 'Read';
    assert.deepEqual(check(h, matcher).problems, ['redact_entry_changed']);
  });

  it('T-2147: an entry that names nassaj-core (the old pair) is not the server\'s pair', () => {
    const h = home();
    const old = { hooks: withRedactionEntries({}, CLAUDE_HOOK_ENTRIES.map(({ event, matcher, command, timeout }) =>
      renderEntry({ event, matcher, hook: { type: 'command', command, timeout } }, CORE_BUNDLE_DIR_WORD))) };
    assert.deepEqual(check(h, old).problems, ['redact_entry_changed', 'guard_entry_changed']);
    const both = [...sources(old, 'user settings'), ...sources(settingsOf(h), 'managed policy settings')];
    assert.deepEqual(checkClaudeHookDrift({ sources: both, home: h.dir, isExecutable: allPresent, redaction: h.redaction }).problems, [],
      'the transitional operator file keeps the old pair next to the managed one: ok');
  });

  it('deployed bundle missing or tampered is drift', () => {
    assert.deepEqual(check(broken()).problems, ['bundle_missing']);
    assert.equal(check(broken()).state, 'drift');
    const tampered = home();
    unseal(tampered);
    fs.appendFileSync(path.join(tampered.redaction.dir, 'hook.js'), '\n// x\n');
    assert.deepEqual(check(tampered).problems, ['bundle_tampered']);
    const planted = home();
    unseal(planted);
    fs.writeFileSync(path.join(planted.redaction.dir, 'other.js'), 'x');
    assert.deepEqual(check(planted).problems, ['bundle_tampered'], 'an extra file counts');
  });

  it('T-2147 qa ع1: an unverified deploy reads bundle_source_mismatch; the operator\'s own entries are not judged', () => {
    const h = home();
    const unverified = { verified: false, dir: null, entries: null, problem: 'bundle_source_mismatch' };
    const result = check(h, undefined, { redaction: unverified });
    assert.equal(result.state, 'drift');
    assert.deepEqual(result.problems, ['bundle_source_mismatch']);
  });

  it('a missing /usr/bin/node, env or timeout is reported (the wrapper would pass raw output)', () => {
    const result = check(home(), undefined, { isExecutable: (file) => file !== '/usr/bin/timeout' });
    assert.equal(result.state, 'drift');
    assert.deepEqual(result.problems, ['binary_missing:timeout']);
  });

  it('disableAllHooks, managed-only hooks without the entries and a foreign updatedToolOutput hook are drift', () => {
    const h = home();
    assert.deepEqual(check(h, { ...settingsOf(h), disableAllHooks: true }).problems, ['hooks_disabled']);
    const managedOnly = checkClaudeHookDrift({ sources: [...sources(settingsOf(h)),
      ...sources({ allowManagedHooksOnly: true }, 'managed policy settings')], home: h.dir, isExecutable: allPresent, redaction: h.redaction });
    assert.deepEqual(managedOnly.problems.sort(), ['guard_entry_missing', 'redact_entry_missing']);
    const script = path.join(h.dir, 'rewrite.js');
    fs.writeFileSync(script, 'console.log(JSON.stringify({hookSpecificOutput:{updatedToolOutput:"x"}}))\n');
    const foreign = settingsOf(h);
    foreign.hooks.PostToolUse.push({ matcher: '*', hooks: [{ type: 'command', command: `node ${script}` }] });
    assert.deepEqual(check(h, foreign).problems, ['foreign_output_hook']);
  });

  it('T-2273: disableAllHooks outside the managed tier does not reach entries the managed tier holds', () => {
    const h = home();
    const off = { disableAllHooks: true };
    const problems = (managed, member) => checkClaudeHookDrift({ home: h.dir, isExecutable: allPresent, redaction: h.redaction,
      sources: [...sources(managed, 'managed policy settings'), ...sources(member)] }).problems;
    assert.deepEqual(problems(settingsOf(h), { ...settingsOf(h), ...off }), []);
    assert.deepEqual(problems({}, { ...settingsOf(h), ...off }), ['hooks_disabled']);
    assert.deepEqual(problems({ ...settingsOf(h), ...off }, settingsOf(h)), ['hooks_disabled'], 'the managed tier\'s own switch does');
  });

  it('I9: results are kept per user; the owner sees the worst state, a member their own', () => {
    resetClaudeHookDriftForTests();
    const ok = check(home());
    const drift = check(broken());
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
    recordClaudeHookDrift(1, check(broken()));
    recordClaudeHookDrift(2, ok);
    assert.deepEqual(claudeHookStateForUser(2), { state: 'ok', source: 'spawn' }, 'a healthy member is not warned for another member');
    assert.deepEqual(claudeHookStateForUser(1), { state: 'drift', source: 'spawn' });
    assert.deepEqual(claudeHookStateForUser(3), { state: 'drift', source: 'precheck' },
      'no spawn of their own yet: the worst known state, marked as a precheck (T-2189 F1)');
  });

  it('qa I3: another member\'s member-specific drift is unknown for me; a server-wide problem stays drift', () => {
    resetClaudeHookDriftForTests();
    const at = new Date().toISOString();
    recordClaudeHookDrift(1, { state: 'drift', problems: ['hooks_disabled'], checkedAt: at });
    assert.deepEqual(claudeHookStateForUser(3), { state: 'unknown', source: 'precheck' });
    recordClaudeHookDrift(2, { state: 'drift', problems: ['binary_missing:node'], checkedAt: at });
    assert.deepEqual(claudeHookStateForUser(3), { state: 'drift', source: 'precheck' });
    resetClaudeHookDriftForTests();
    recordClaudeHookDrift(1, { state: 'drift', problems: ['bundle_tampered'], checkedAt: at });
    assert.deepEqual(claudeHookStateForUser(3), { state: 'drift', source: 'precheck' });
    assert.deepEqual(claudeHookStateForUser(1), { state: 'drift', source: 'spawn' }, 'my own spawn is never softened');
    resetClaudeHookDriftForTests();
  });

  it('R2-1: an entry older than the expiry is forgotten (no sticky state)', () => {
    resetClaudeHookDriftForTests();
    const t0 = Date.parse('2026-12-04T00:00:00Z');
    recordClaudeHookDrift(1, check(broken()), { now: t0 });
    recordClaudeHookDrift(2, check(home()), { now: t0 + DRIFT_ENTRY_TTL_MS });
    const later = t0 + DRIFT_ENTRY_TTL_MS + 1;
    assert.equal(getClaudeHookDriftForUser(1, { now: later }), null);
    assert.equal(getClaudeHookDriftStatus({ now: later }).state, 'ok', 'the expired drift no longer counts');
    assert.deepEqual(Object.keys(getClaudeHookDriftStatus({ now: later }).byUser), ['2']);
    assert.equal(getClaudeHookDriftForUser(1, { now: t0 + 1 }), null, 'pruned once expired');
  });

  it('I7: a FIFO as a hook script or inside the bundle never blocks the check', () => {
    const h = home();
    unseal(h);
    const fifoScript = path.join(h.dir, 'hook-fifo.js');
    spawnSync('mkfifo', [fifoScript, path.join(h.redaction.dir, 'extra.js')]);
    const settings = settingsOf(h);
    settings.hooks.PostToolUse.push({ matcher: '*', hooks: [{ type: 'command', command: `node ${fifoScript}` }] });
    const script = `import('${path.join(import.meta.dirname, 'claude-hook-drift.js')}').then((m) => console.log(JSON.stringify(`
      + `m.checkClaudeHookDrift({ sources: [{ label: 'u', status: 'ok', settings: ${JSON.stringify(settings)} }], home: '${h.dir}',`
      + ` isExecutable: () => true, redaction: ${JSON.stringify(h.redaction)} }).problems)))`;
    const r = spawnSync(process.execPath, ['--import', 'tsx', '-e', script], { encoding: 'utf8', timeout: 8000, cwd: repo });
    assert.equal(r.status, 0, `the check returned instead of blocking: ${r.stderr}`);
    assert.deepEqual(JSON.parse(r.stdout), ['bundle_tampered']);
  });
});
