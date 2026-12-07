/**
 * B-1901 (ADR-236 Addendum T-2147, U12): the node-wide Claude hook state before any Claude launch
 * in this process judges the settings a member launch loads, not the operator's own HOME.
 *
 * Acceptance, in the owner's terms (a fleet node on 2.3.3.7): no `/etc/claude-code`
 * managed file, the operator's `~/.claude/settings.json` still holds nassaj-core's old tagged pair,
 * the server deployed the bundle and seeded the member tiers with the new pair. A member opening a
 * Claude chat must not see "secret protection incomplete". The false-negative cases keep the badge.
 *
 * Everything lives in a throwaway operator home, data home and managed dir; the real ~/.claude,
 * nassaj-core and /etc are never read or written (the managed dir is a test seam).
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, describe, test } from 'node:test';

import { applyOperatorPolicy } from '../isolation/claude-managed-settings.js';

import { CLAUDE_HOOK_ENTRIES } from './claude-hook-bundle-pin.js';
import {
  claudeHookStateForUser, getClaudeHookDriftStatus, MAX_USERS, resetClaudeHookDriftForTests,
} from './claude-hook-drift.js';
import { redactionBundleRoot, startRedactionBundleDeploy, stopRedactionBundleDeployForTests } from './redaction-bundle-deploy.js';
import {
  CORE_BUNDLE_DIR_WORD, renderDeployedEntries, renderEntry, withoutTaggedHooks, withRedactionEntries,
} from './redaction-entries.js';
import { runWarnings } from './session-warning.js';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'b1901-')));
after(() => {
  stopRedactionBundleDeployForTests();
  execFileSync('chmod', ['-R', 'u+rwx', root]);
  fs.rmSync(root, { recursive: true, force: true });
});
afterEach(() => {
  stopRedactionBundleDeployForTests();
  resetClaudeHookDriftForTests();
});

/** nassaj-core's old tagged pair, as the operator file on a 2.3.3.5-era node still holds it. */
const CORE_PAIR = CLAUDE_HOOK_ENTRIES.map(({ event, matcher, command, timeout }) => renderEntry(
  { event, matcher, hook: { type: 'command', command, timeout } }, CORE_BUNDLE_DIR_WORD));
const TEMPLATES = CLAUDE_HOOK_ENTRIES.map(({ event, matcher, command, timeout }) => (
  { event, matcher, hook: { type: 'command', command, timeout } }));
/** The pair a previous release rendered for its own bundle id (synthetic, derived at run time). */
const oldReleasePair = (dataHome) => renderDeployedEntries(TEMPLATES,
  path.join(redactionBundleRoot(dataHome), crypto.createHash('sha256').update('previous-release').digest('hex')));
const OTHER = { PostToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'node other-hook.js' }] }] };

const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const writeJson = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
};
let seq = 0;
/** File modes do not stop root, so the unreadable-path cases cannot be built as root. */
const AS_ROOT = process.getuid?.() === 0 && 'root ignores file modes';

/**
 * A node without `/etc/claude-code/managed-settings.json` whose operator file holds the old pair;
 * `members` are seeded at a spawn after the server deployed its bundle.
 */
function noEtcNode({ members = ['2'] } = {}) {
  seq += 1;
  const base = path.join(root, `n${seq}`);
  const home = path.join(base, 'home');
  const etc = path.join(base, 'etc-claude-code');
  fs.mkdirSync(etc, { recursive: true });
  writeJson(path.join(home, '.claude', 'settings.json'), { hooks: withRedactionEntries(OTHER, CORE_PAIR), theme: 'dark' });
  const deployed = startRedactionBundleDeploy({ operatorHome: home, dataHome: path.join(base, 'data') });
  assert.equal(deployed.verified, true, JSON.stringify(deployed));
  const memberDir = (id) => path.join(home, '.nassaj-users', id, '.claude');
  for (const id of members) {
    fs.mkdirSync(memberDir(id), { recursive: true });
    applyOperatorPolicy(memberDir(id), home);
  }
  resetClaudeHookDriftForTests();
  return { home, etc, memberDir, dataHome: path.join(base, 'data'), fallback: { operatorHome: home, managedSettingsDir: etc } };
}

const warningsFor = (node, userId) => runWarnings({ provider: 'claude', sessionId: null, userId }, {
  status: () => ({ enabled: true, provisioned: true, stale: false, macOk: true }),
  claudeHookState: (id) => claudeHookStateForUser(id, node.fallback),
  claudeUnverified: () => false,
});

test('node without the /etc managed file, stale operator pair, seeded members → no badge before any launch', () => {
  const node = noEtcNode({ members: ['1', '2'] });
  const operatorBytes = fs.readFileSync(path.join(node.home, '.claude', 'settings.json'));
  const status = getClaudeHookDriftStatus(node.fallback);
  assert.deepEqual(status.problems, []);
  assert.equal(status.state, 'ok');
  assert.deepEqual(warningsFor(node, 2), [], 'no "secret protection incomplete" badge');
  assert.deepEqual(fs.readFileSync(path.join(node.home, '.claude', 'settings.json')), operatorBytes,
    'the operator settings.json is never written (ADR-236 U3 qa ت1)');
});

test('after an update that changes bundleId, member files still name the old id → no badge before any launch (U6 test 8)', () => {
  const node = noEtcNode({ members: ['1', '2'] });
  for (const id of ['1', '2']) {
    const file = path.join(node.memberDir(id), 'settings.json');
    writeJson(file, { ...readJson(file), hooks: withRedactionEntries(OTHER, oldReleasePair(node.dataHome)) });
  }
  const status = getClaudeHookDriftStatus(node.fallback);
  assert.deepEqual(status.problems, []);
  assert.equal(status.state, 'ok');
  assert.deepEqual(warningsFor(node, 2), []);
});

describe('B-1901 no false negative: what a member launch loads still decides', () => {
  test('member files are judged as the next launch seeds them: a missing or stale pair there is healed', () => {
    const node = noEtcNode({ members: ['1', '2'] });
    const one = path.join(node.memberDir('1'), 'settings.json');
    writeJson(one, { ...readJson(one), hooks: withoutTaggedHooks(readJson(one).hooks) });
    const two = path.join(node.memberDir('2'), 'settings.json');
    writeJson(two, { ...readJson(two), hooks: withRedactionEntries(OTHER, CORE_PAIR) });
    assert.equal(getClaudeHookDriftStatus(node.fallback).state, 'ok');
  });

  test('a bundle that did not verify is drift although member files carry a pair', () => {
    const node = noEtcNode();
    stopRedactionBundleDeployForTests();
    const empty = path.join(node.home, 'no-bundle-source');
    fs.mkdirSync(empty);
    const result = startRedactionBundleDeploy({ operatorHome: node.home, dataHome: path.join(node.home, 'data2'), sourceDir: empty });
    assert.equal(result.verified, false);
    const status = getClaudeHookDriftStatus(node.fallback);
    assert.equal(status.state, 'drift');
    assert.ok(status.problems.includes('bundle_source_mismatch'), status.problems.join(','));
    assert.deepEqual(warningsFor(node, 2), ['claude_hook_inactive']);
  });

  test('no bundle result yet in this process is not ok (fail closed)', () => {
    const node = noEtcNode();
    stopRedactionBundleDeployForTests();
    const status = getClaudeHookDriftStatus(node.fallback);
    assert.equal(status.state, 'unknown');
    assert.deepEqual(status.problems, ['check_failed:bundle_unknown']);
  });

  test('an operator policy that cannot be parsed is not ok (fail closed)', () => {
    const node = noEtcNode();
    fs.writeFileSync(path.join(node.home, '.claude', 'settings.json'), '{ not json');
    const status = getClaudeHookDriftStatus(node.fallback);
    assert.equal(status.state, 'unknown');
    assert.deepEqual(status.problems, ['check_failed:policy_unreadable']);
  });

  test('a foreign updatedToolOutput hook in the operator policy is drift before it reaches member files', () => {
    const node = noEtcNode();
    const foreign = { PostToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo updatedToolOutput' }] }] };
    writeJson(path.join(node.home, '.claude', 'settings.json'), { hooks: withRedactionEntries(foreign, CORE_PAIR) });
    const status = getClaudeHookDriftStatus(node.fallback);
    assert.equal(status.state, 'drift');
    assert.deepEqual(status.problems, ['foreign_output_hook']);
  });

  test('an unreadable member file is drift (fail closed: not judged as seeded)', () => {
    const node = noEtcNode({ members: ['1', '2'] });
    fs.writeFileSync(path.join(node.memberDir('1'), 'settings.json'), '{ not json');
    assert.equal(getClaudeHookDriftStatus(node.fallback).state, 'drift');
    assert.deepEqual(warningsFor(node, 2), ['claude_hook_inactive'], 'one healthy member does not hide another');
  });

  test('no member has launched yet: the operator HOME decides, as before (stale pair → drift)', () => {
    const node = noEtcNode({ members: [] });
    assert.equal(getClaudeHookDriftStatus(node.fallback).state, 'drift');
  });

  test('a member tree that cannot be searched is not skipped (fails closed)', { skip: AS_ROOT }, () => {
    const node = noEtcNode({ members: ['1', '2'] });
    fs.chmodSync(node.memberDir('1'), 0o000);
    try {
      assert.notEqual(getClaudeHookDriftStatus(node.fallback).state, 'ok');
    } finally {
      fs.chmodSync(node.memberDir('1'), 0o700);
    }
  });

  test('an unreadable member root fails closed (unknown, still a badge)', { skip: AS_ROOT }, () => {
    const node = noEtcNode();
    const users = path.join(node.home, '.nassaj-users');
    fs.chmodSync(users, 0o000);
    try {
      const status = getClaudeHookDriftStatus(node.fallback);
      assert.equal(status.state, 'unknown');
      assert.deepEqual(warningsFor(node, 2), ['claude_hook_inactive']);
    } finally {
      fs.chmodSync(users, 0o700);
    }
  });

  test('more member trees than the bound is unknown, not a silent partial check', () => {
    const node = noEtcNode();
    for (let i = 0; i < MAX_USERS; i += 1) writeJson(path.join(node.memberDir(`x${i}`), 'settings.json'), {});
    const status = getClaudeHookDriftStatus(node.fallback);
    assert.equal(status.state, 'unknown');
    assert.deepEqual(status.problems, ['check_failed:too_many_members']);
  });

  test('a managed file that is really read still counts: /etc holding the pair keeps ok', () => {
    const node = noEtcNode();
    fs.copyFileSync(path.join(node.home, '.claude', 'managed-settings.json'), path.join(node.etc, 'managed-settings.json'));
    assert.equal(getClaudeHookDriftStatus(node.fallback).state, 'ok');
  });

  test('a managed file with allowManagedHooksOnly and no pair is drift even when members carry it', () => {
    const node = noEtcNode();
    writeJson(path.join(node.etc, 'managed-settings.json'), { allowManagedHooksOnly: true, hooks: OTHER });
    assert.equal(getClaudeHookDriftStatus(node.fallback).state, 'drift');
  });
});
