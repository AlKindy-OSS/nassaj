/**
 * T-2147 acceptance (ADR-236 Addendum U6 test 1), in the owner's terms: a node whose installed
 * redaction bundle is stale (this host's state on 2026-12-07: nassaj-core carries the bundle from
 * before f9bf47a4e) → after the server starts, a new Claude session has no "secret protection
 * incomplete" warning, no command was run by hand, and `git -C <core> status` is unchanged.
 *
 * Everything lives in a throwaway operator home and data home; the real nassaj-core, ~/.claude and
 * /etc are never read or written (the managed tier is the sandbox's `.claude` dir, as /etc links).
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import { applyInstall, planInstall } from '../../../scripts/claude-redaction-hook-bundle.mjs';
import { applyOperatorPolicy } from '../isolation/claude-managed-settings.js';

import {
  claudeHookStateForUser, getClaudeHookDriftStatus, inspectClaudeHookForSpawn, recordClaudeHookDrift, resetClaudeHookDriftForTests,
} from './claude-hook-drift.js';
import { startRedactionBundleDeploy, stopRedactionBundleDeployForTests } from './redaction-bundle-deploy.js';
import { runWarnings } from './session-warning.js';

const repo = path.resolve(import.meta.dirname, '..', '..', '..');
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 't2147-accept-')));
after(() => {
  stopRedactionBundleDeployForTests();
  fs.chmodSync(root, 0o700);
  execFileSync('chmod', ['-R', 'u+w', root]);
  fs.rmSync(root, { recursive: true, force: true });
});

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8',
  env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } });
const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');

/**
 * A node as it stood on 2.3.3.5: nassaj-core (a git repo) holds the redaction bundle with an older
 * model-write-guard.js and a matching MANIFEST (so it reads `bundle_outdated`), and its settings.json
 * holds the old tagged pair; `~/.claude` links to nassaj-core; a member was seeded with that pair.
 */
function staleNode() {
  const home = path.join(root, 'home');
  const core = path.join(home, 'nassaj-core');
  fs.mkdirSync(path.join(core, 'hooks'), { recursive: true });
  const other = { type: 'command', command: 'node $HOME/nassaj-core/hooks/other.js' };
  fs.writeFileSync(path.join(core, 'settings.json'),
    `${JSON.stringify({ hooks: { PostToolUse: [{ matcher: 'Bash', hooks: [other] }] }, theme: 'light' }, null, 2)}\n`);
  fs.writeFileSync(path.join(core, '.gitignore'), 'managed-settings.json\n');
  applyInstall(planInstall(core, repo), repo);
  const guard = path.join(core, 'hooks/model-secret-redact/lib/services/model-redaction/model-write-guard.js');
  fs.appendFileSync(guard, '\n// the copy nassaj-core shipped before f9bf47a4e\n');
  const manifestFile = path.join(core, 'hooks/model-secret-redact/MANIFEST.json');
  const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  manifest.files['lib/services/model-redaction/model-write-guard.js'] = sha256(fs.readFileSync(guard));
  fs.writeFileSync(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`);
  git(core, 'init', '-q');
  git(core, 'add', '-A');
  git(core, 'commit', '-qm', 'core');
  fs.symlinkSync(core, path.join(home, '.claude'));
  const member = path.join(home, '.nassaj-users', '2', '.claude');
  fs.mkdirSync(member, { recursive: true });
  applyOperatorPolicy(member, home, { redaction: null });
  return { home, core, member };
}

/** One Claude spawn for member 2 as claude-sdk runs it: policy seeding, then the check of what it loads. */
function spawnClaude(node) {
  applyOperatorPolicy(node.member, node.home);
  const env = { HOME: node.home, CLAUDE_CONFIG_DIR: node.member, PATH: '/usr/bin:/bin' };
  const ws = path.join(root, 'ws');
  fs.mkdirSync(ws, { recursive: true });
  const { result } = inspectClaudeHookForSpawn(env, ws, { userId: 2, managedSettingsDir: path.join(node.home, '.claude') });
  recordClaudeHookDrift(2, result);
  return result;
}

const warningsFor = (userId) => runWarnings({ provider: 'claude', sessionId: null, userId }, {
  status: () => ({ enabled: true, provisioned: true, stale: false, macOk: true }),
  claudeHookState: (id) => claudeHookStateForUser(id),
});

test('stale-bundle node: after server start a new Claude session has no warning, no manual step, core untouched', () => {
  resetClaudeHookDriftForTests();
  const node = staleNode();
  const coreStatus = git(node.core, 'status', '--porcelain', '--ignored');
  const coreHead = git(node.core, 'rev-parse', 'HEAD');
  const operatorBytes = fs.readFileSync(path.join(node.core, 'settings.json'));

  const before = spawnClaude(node);
  assert.notEqual(before.state, 'ok', 'the fixture really is the stale node');
  assert.ok(warningsFor(2).includes('claude_hook_inactive'));

  // "The server starts" (server/index.js), with this sandbox as its operator and data home.
  const deployed = startRedactionBundleDeploy({ operatorHome: node.home, dataHome: path.join(root, 'data') });
  assert.equal(deployed.verified, true, JSON.stringify(deployed));

  const after = spawnClaude(node);
  assert.deepEqual(after.problems, []);
  assert.equal(after.state, 'ok');
  assert.deepEqual(warningsFor(2), [], 'no "secret protection incomplete" badge');
  assert.equal(getClaudeHookDriftStatus().state, 'ok', 'GET /api/model-redaction reads ok');

  assert.equal(git(node.core, 'status', '--porcelain', '--ignored'), coreStatus, 'git status of nassaj-core unchanged');
  assert.equal(git(node.core, 'rev-parse', 'HEAD'), coreHead);
  assert.deepEqual(fs.readFileSync(path.join(node.core, 'settings.json')), operatorBytes, 'operator settings.json never written');
  const managed = fs.readFileSync(path.join(node.home, '.claude', 'managed-settings.json'), 'utf8');
  assert.ok(managed.includes(deployed.dir.split(path.sep).at(-1)), 'the managed tier names the deployed bundle');
  assert.ok(!managed.includes('$HOME/nassaj-core/hooks/model-secret-redact'), 'the old core pair left the managed tier');
});
