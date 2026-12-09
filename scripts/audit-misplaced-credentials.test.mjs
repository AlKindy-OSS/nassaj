/**
 * audit-misplaced-credentials.test — B-1255 acceptance + unit tests.
 *
 * Owner terms: "find every credential a grantee wrote into a grantor's tree
 * before the B-1251 fix, prove whose it is, never show a secret, and change
 * nothing unless --apply is given; when applied, keep a backup and an audit."
 *
 * Fixture shapes are copied from the real files on the live node (key names
 * and nesting only; every value here is synthetic and built at runtime so the
 * source carries no token-shaped literal):
 *   .claude/settings.json          { cleanupPeriodDays, enabledPlugins, hooks, permissions, env: { … } }
 *   .codex/auth.json               { auth_mode, OPENAI_API_KEY, tokens, last_refresh }
 *   .local/share/opencode/auth.json { <target>: { type: 'api', key } }
 * The database schema is the live provider_credential_grants and audit_log DDL.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  CREDENTIAL_FILES, classifyFindings, readGrantHistory, readOwnerResaves, remediate, scanTrees,
} from './audit-misplaced-credentials.mjs';

const Database = createRequire(import.meta.url)('better-sqlite3');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const script = path.join(root, 'scripts/audit-misplaced-credentials.mjs');
const tempBase = process.env.NASSAJ_TEST_TMP || process.env.TMPDIR || '/var/tmp';

/** Synthetic secrets, built at runtime (no token-shaped literal in the source). */
const secret = (...parts) => [...parts, 'synthetic', 'value', 'for', 'tests', '0123456789abcdef'].join('-');
const OAUTH_OF_2 = secret('sk', 'ant', 'oat01', 'member2');
const OAUTH_OF_1 = secret('sk', 'ant', 'oat01', 'grantor1');
const CODEX_KEY_OF_UNKNOWN = secret('sk', 'proj', 'codexunknown');
const GLM_OF_3 = secret('glmkey', 'member3');
const ALL_SECRETS = [OAUTH_OF_2, OAUTH_OF_1, CODEX_KEY_OF_UNKNOWN, GLM_OF_3];

const FIXED_AT = '2026-09-19T00:00:00Z';

function sandbox(t) {
  const dir = fs.mkdtempSync(path.join(tempBase, 'nassaj-misplaced-cred.'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
}

/** Real settings.json shape: operator policy keys plus the managed env block. */
function claudeSettings(env) {
  return {
    cleanupPeriodDays: 30,
    enabledPlugins: {},
    hooks: { PreToolUse: [] },
    permissions: { allow: [], deny: [] },
    skipDangerousModePermissionPrompt: true,
    env,
  };
}

/** The live DDL of the two tables the detector reads. */
function createDb(file) {
  const db = new Database(file);
  db.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT);
    CREATE TABLE audit_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER, action TEXT NOT NULL,
      metadata TEXT, ip_address TEXT, created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      user_agent TEXT DEFAULT NULL);
    CREATE TABLE provider_credential_grants (
      owner_user_id INTEGER NOT NULL, grantee_user_id INTEGER NOT NULL, provider TEXT NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP, declined_at DATETIME,
      PRIMARY KEY (owner_user_id, grantee_user_id, provider),
      CHECK (owner_user_id <> grantee_user_id));
  `);
  return db;
}

function audit(db, userId, action, metadata, createdAt) {
  db.prepare('INSERT INTO audit_log (user_id, action, metadata, created_at) VALUES (?, ?, ?, ?)')
    .run(userId, action, JSON.stringify(metadata), createdAt);
}

/**
 * The B-1251 scenario on one node:
 *  - user 1 granted claude to 2 (pre-fix, later revoked) — 2's setup-token landed
 *    in 1's settings.json; after the fix 2 saved it again into 2's own tree.
 *  - user 1 granted codex to 7 (pre-fix) — 1's auth.json holds an API key found
 *    nowhere else (exposed, ownership unprovable).
 *  - user 1 granted claude to 5 AFTER the fix — irrelevant.
 *  - user 3 has an opencode key and never granted anything (clean).
 *  - user 9's opencode dir is a symlink into user 1's tree (a grant home shape);
 *    it must not count as 9's own credential.
 */
function buildNode(dir) {
  const usersRoot = path.join(dir, 'users');
  writeJson(path.join(usersRoot, '1/.claude/settings.json'), claudeSettings({ CLAUDE_CODE_OAUTH_TOKEN: OAUTH_OF_2 }));
  writeJson(path.join(usersRoot, '1/.codex/auth.json'), {
    auth_mode: 'apikey', OPENAI_API_KEY: CODEX_KEY_OF_UNKNOWN, tokens: null, last_refresh: null,
  });
  writeJson(path.join(usersRoot, '1/.local/share/opencode/auth.json'), { glm: { type: 'api', key: OAUTH_OF_1 } });
  writeJson(path.join(usersRoot, '2/.claude/settings.json'), claudeSettings({ CLAUDE_CODE_OAUTH_TOKEN: OAUTH_OF_2 }));
  writeJson(path.join(usersRoot, '3/.local/share/opencode/auth.json'), { glm: { type: 'api', key: GLM_OF_3 } });
  writeJson(path.join(usersRoot, '5/.claude/settings.json'), claudeSettings({}));
  fs.mkdirSync(path.join(usersRoot, '9/.local/share'), { recursive: true });
  fs.symlinkSync(path.join(usersRoot, '1/.local/share/opencode'), path.join(usersRoot, '9/.local/share/opencode'));

  const dbFile = path.join(dir, 'db.sqlite');
  const db = createDb(dbFile);
  audit(db, 1, 'credential_grant_created', { provider: 'claude', granteeUserId: 2 }, '2026-09-10 16:21:55');
  audit(db, 1, 'credential_grant_revoked', { provider: 'claude', granteeUserId: 2 }, '2026-09-10 17:52:04');
  audit(db, 1, 'credential_grant_created', { provider: 'codex', granteeUserId: 7 }, '2026-09-10 16:19:30');
  audit(db, 1, 'credential_grant_created', { provider: 'claude', granteeUserId: 5 }, '2026-09-30 20:24:52');
  db.prepare('INSERT INTO provider_credential_grants (owner_user_id, grantee_user_id, provider, created_at) VALUES (?,?,?,?)')
    .run(1, 7, 'codex', '2026-09-10 16:19:30');
  db.prepare('INSERT INTO provider_credential_grants (owner_user_id, grantee_user_id, provider, created_at) VALUES (?,?,?,?)')
    .run(1, 5, 'claude', '2026-09-30 20:24:52');
  db.close();
  return { usersRoot, dbFile };
}

function run(args) {
  return spawnSync(process.execPath, [script, ...args], { cwd: root, encoding: 'utf8', timeout: 20_000 });
}

function snapshot(dir) {
  const out = {};
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) out[path.relative(dir, full)] = fs.readFileSync(full, 'utf8');
    }
  };
  walk(dir);
  return out;
}

function assertNoSecret(text, label) {
  for (const value of ALL_SECRETS) {
    assert.ok(!text.includes(value), `${label} leaked a secret value`);
    assert.ok(!text.includes(value.slice(-16)), `${label} leaked a secret suffix`);
  }
}

function findingsOf(result) {
  assert.equal(result.stderr, '', result.stderr);
  return JSON.parse(result.stdout).findings;
}

test('acceptance: dry run proves the misplaced token, flags the unprovable one, changes nothing', (t) => {
  const dir = sandbox(t);
  const { usersRoot, dbFile } = buildNode(dir);
  const before = snapshot(usersRoot);
  const backupDir = path.join(dir, 'backups');

  const result = run(['--users-root', usersRoot, '--db', dbFile, '--fixed-at', FIXED_AT,
    '--backup-dir', backupDir, '--json']);
  assertNoSecret(result.stdout + result.stderr, 'dry run output');
  assert.equal(result.status, 2, 'findings that need action exit 2');
  const findings = findingsOf(result);

  const misplaced = findings.filter((f) => f.verdict === 'misplaced');
  assert.deepEqual(misplaced.map((f) => [f.userId, f.provider, f.slot, f.evidenceUserId]),
    [['1', 'claude', 'env.CLAUDE_CODE_OAUTH_TOKEN', '2']]);
  const exposed = findings.filter((f) => f.verdict === 'exposed_unverified');
  assert.deepEqual(exposed.map((f) => [f.userId, f.provider, f.slot]), [['1', 'codex', 'OPENAI_API_KEY']]);
  assert.deepEqual(exposed[0].preFixGrantees, ['7']);
  assert.ok(findings.every((f) => !('digest' in f)), 'no digest of a secret is reported');
  assert.ok(!findings.some((f) => f.userId === '9'), 'a symlink into another tree is not the user\'s own credential');
  assert.ok(findings.some((f) => f.userId === '3' && f.verdict === 'clean'));

  assert.deepEqual(snapshot(usersRoot), before, 'a dry run writes nothing');
  assert.equal(fs.existsSync(backupDir), false, 'a dry run creates no backup');
});

test('acceptance: --apply backs up, removes only the proven slot, and audits without secrets', (t) => {
  const dir = sandbox(t);
  const { usersRoot, dbFile } = buildNode(dir);
  const settingsFile = path.join(usersRoot, '1/.claude/settings.json');
  const codexFile = path.join(usersRoot, '1/.codex/auth.json');
  const originalSettings = fs.readFileSync(settingsFile, 'utf8');
  const originalCodex = fs.readFileSync(codexFile, 'utf8');
  const backupDir = path.join(dir, 'backups');

  const result = run(['--users-root', usersRoot, '--db', dbFile, '--fixed-at', FIXED_AT,
    '--backup-dir', backupDir, '--apply', '--confirm', '1:claude:env.CLAUDE_CODE_OAUTH_TOKEN', '--json']);
  assertNoSecret(result.stdout + result.stderr, 'apply output');
  const report = JSON.parse(result.stdout);
  assert.equal(report.actions.length, 1);
  const [action] = report.actions;
  assert.equal(action.action, 'quarantined');

  const after = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
  assert.equal(after.env?.CLAUDE_CODE_OAUTH_TOKEN, undefined, 'the misplaced token is gone');
  const { env: _env, ...policyAfter } = after;
  const { env: _old, ...policyBefore } = JSON.parse(originalSettings);
  assert.deepEqual(policyAfter, policyBefore, 'every other setting survives');
  assert.equal(fs.readFileSync(codexFile, 'utf8'), originalCodex, 'an unproven credential is never touched');

  assert.equal(fs.readFileSync(action.backup, 'utf8'), originalSettings, 'the backup is the original bytes');
  assert.equal(fs.statSync(action.backup).mode & 0o777, 0o600);
  const auditText = fs.readFileSync(path.join(path.dirname(path.dirname(action.backup)), 'audit.jsonl'), 'utf8');
  assertNoSecret(auditText, 'audit log');
  const entry = JSON.parse(auditText.trim().split('\n')[0]);
  assert.equal(entry.action, 'quarantined');
  assert.equal(entry.userId, '1');
  assert.equal(entry.evidenceUserId, '2');
});

test('readGrantHistory: audit history plus live rows, de-duplicated, revocation closes the window', (t) => {
  const dir = sandbox(t);
  const { dbFile } = buildNode(dir);
  const db = new Database(dbFile, { readonly: true });
  t.after(() => db.close());
  const grants = readGrantHistory(db);
  const claude2 = grants.filter((g) => g.ownerUserId === '1' && g.granteeUserId === '2');
  assert.equal(claude2.length, 1);
  assert.equal(claude2[0].endedAt, '2026-09-10T17:52:04.000Z');
  const codex7 = grants.filter((g) => g.granteeUserId === '7');
  assert.equal(codex7.length, 1, 'the audit row and the live row are one grant');
  assert.equal(codex7[0].endedAt, null);
});

test('classifyFindings: a secret shared with a non-grantee or with two users is never "misplaced"', (t) => {
  const dir = sandbox(t);
  const { usersRoot } = buildNode(dir);
  writeJson(path.join(usersRoot, '4/.claude/settings.json'), claudeSettings({ CLAUDE_CODE_OAUTH_TOKEN: OAUTH_OF_2 }));
  const grants = [{ ownerUserId: '1', granteeUserId: '2', provider: 'claude', createdAt: '2026-09-10T16:21:55.000Z', endedAt: null }];
  const findings = classifyFindings(scanTrees(usersRoot), grants, new Date(FIXED_AT));
  const claude1 = findings.find((f) => f.userId === '1' && f.provider === 'claude');
  assert.equal(claude1.verdict, 'shared_unproven');
  assert.deepEqual(claude1.holders, ['2', '4']);
});

test('classifyFindings: without --fixed-at every grant counts as exposure (conservative)', (t) => {
  const dir = sandbox(t);
  const { usersRoot } = buildNode(dir);
  const grants = [{ ownerUserId: '1', granteeUserId: '5', provider: 'claude', createdAt: '2026-09-30T20:24:52.000Z', endedAt: null }];
  const claude1 = (fixedAt) => classifyFindings(scanTrees(usersRoot), grants, fixedAt)
    .find((f) => f.userId === '1' && f.provider === 'claude');
  // 2 holds the same token but is not 1's grantee here, so exposure is not proof.
  assert.equal(claude1(null).verdict, 'shared_unproven');
  assert.equal(claude1(new Date(FIXED_AT)).verdict, 'clean');
});

test('scanTrees: an unparseable file is reported, not treated as empty', (t) => {
  const dir = sandbox(t);
  const usersRoot = path.join(dir, 'users');
  fs.mkdirSync(path.join(usersRoot, '6/.codex'), { recursive: true });
  fs.writeFileSync(path.join(usersRoot, '6/.codex/auth.json'), '{not json');
  const [entry] = scanTrees(usersRoot);
  assert.equal(entry.error, 'unparseable');
  assert.deepEqual(entry.slots, []);
});

test('removeSlot: codex keeps a ChatGPT login, drops a key-only file; opencode keeps other targets', () => {
  const codex = CREDENTIAL_FILES.find((spec) => spec.provider === 'codex');
  const tokens = { id_token: 'x', access_token: 'y', refresh_token: 'z', account_id: 'a' };
  // M1: mirrors withoutCodexApiKey — with login tokens the mode goes back to
  // chatgpt, or resolveCodexEffectiveAuth reads the file as no credential.
  assert.deepEqual(codex.removeSlot({ auth_mode: 'apikey', OPENAI_API_KEY: 'k', tokens, last_refresh: 't' }),
    { auth_mode: 'chatgpt', OPENAI_API_KEY: null, tokens, last_refresh: 't' });
  assert.deepEqual(codex.removeSlot({ OPENAI_API_KEY: 'k', tokens, last_refresh: 't' }),
    { tokens, last_refresh: 't' }, 'no recorded mode: the key field goes, the login stays');
  assert.equal(codex.removeSlot({ auth_mode: 'apikey', OPENAI_API_KEY: 'k', tokens: { account_id: 'a' } }), null,
    'account_id alone is not a login (B-1575)');
  assert.equal(codex.removeSlot({ auth_mode: 'apikey', OPENAI_API_KEY: 'k', tokens: null, last_refresh: null }), null);
  const opencode = CREDENTIAL_FILES.find((spec) => spec.provider === 'opencode');
  const both = { opencode: { type: 'api', key: 'a' }, anthropic: { type: 'api', key: 'b' } };
  assert.deepEqual(opencode.removeSlot(both, 'anthropic.key'), { opencode: { type: 'api', key: 'a' } });
  assert.equal(opencode.removeSlot({ glm: { type: 'api', key: 'a' } }, 'glm.key'), null);
});

test('remediate: a slot that changed after the scan is skipped, backed up nowhere, audited', (t) => {
  const dir = sandbox(t);
  const { usersRoot } = buildNode(dir);
  const grants = [{ ownerUserId: '1', granteeUserId: '2', provider: 'claude', createdAt: '2026-09-10T16:21:55.000Z', endedAt: null }];
  const findings = classifyFindings(scanTrees(usersRoot), grants, new Date(FIXED_AT));
  const settingsFile = path.join(usersRoot, '1/.claude/settings.json');
  writeJson(settingsFile, claudeSettings({ CLAUDE_CODE_OAUTH_TOKEN: OAUTH_OF_1 }));
  const actions = remediate(findings, path.join(dir, 'backups'), new Set(['1:claude:env.CLAUDE_CODE_OAUTH_TOKEN']));
  assert.deepEqual(actions.map((a) => a.action), ['skipped_changed']);
  assert.equal(JSON.parse(fs.readFileSync(settingsFile, 'utf8')).env.CLAUDE_CODE_OAUTH_TOKEN, OAUTH_OF_1);
});

test('owner_resaved: a post-fix own save of that slot proves the value is the owner\'s', (t) => {
  const dir = sandbox(t);
  const { usersRoot, dbFile } = buildNode(dir);
  writeJson(path.join(usersRoot, '1/.claude/settings.json'),
    claudeSettings({ ANTHROPIC_API_KEY: OAUTH_OF_1, CLAUDE_CODE_OAUTH_TOKEN: OAUTH_OF_2 }));
  const db = new Database(dbFile);
  // The live metadata shape of a vendor_key_saved row (ADR-200 fan-out).
  audit(db, 1, 'vendor_key_saved', { vendorId: 'anthropic', slots: [
    { provider: 'claude', target: null, outcome: 'linked' },
    { provider: 'opencode', target: 'anthropic', outcome: 'kept_on_subscription' }] }, '2026-10-19 23:52:19');
  audit(db, 2, 'vendor_key_saved', { vendorId: 'openai', slots: [
    { provider: 'codex', target: null, outcome: 'linked' }] }, '2026-10-20 10:00:00');
  db.close();
  const ro = new Database(dbFile, { readonly: true });
  t.after(() => ro.close());
  const resaves = readOwnerResaves(ro);
  assert.deepEqual(resaves.map((r) => [r.userId, r.provider, r.slot]),
    [['1', 'claude', 'env.ANTHROPIC_API_KEY'], ['2', 'codex', 'OPENAI_API_KEY']], 'only linked slots count');

  const findings = classifyFindings(scanTrees(usersRoot), readGrantHistory(ro), new Date(FIXED_AT), resaves);
  const verdict = (slot) => findings.find((f) => f.userId === '1' && f.slot === slot).verdict;
  assert.equal(verdict('env.ANTHROPIC_API_KEY'), 'owner_resaved');
  assert.equal(verdict('env.CLAUDE_CODE_OAUTH_TOKEN'), 'misplaced', 'an API-key save leaves the token slot unproven');
  const unanchored = classifyFindings(scanTrees(usersRoot), readGrantHistory(ro), null, resaves);
  assert.notEqual(unanchored.find((f) => f.slot === 'env.ANTHROPIC_API_KEY').verdict, 'owner_resaved',
    'without --fixed-at a save cannot be placed after the fix');
});

/** Claude findings for one fixture where `secretOf` maps user id → token in that user's settings.json. */
function claudeFindings(t, secretOf, grants) {
  const dir = sandbox(t);
  const usersRoot = path.join(dir, 'users');
  for (const [userId, value] of Object.entries(secretOf)) {
    writeJson(path.join(usersRoot, `${userId}/.claude/settings.json`), claudeSettings({ CLAUDE_CODE_OAUTH_TOKEN: value }));
  }
  const findings = classifyFindings(scanTrees(usersRoot), grants, new Date(FIXED_AT));
  return Object.fromEntries(findings.map((f) => [f.userId, f]));
}
const preFix = (ownerUserId, granteeUserId) => ({ ownerUserId, granteeUserId, provider: 'claude',
  createdAt: '2026-09-10T16:21:55.000Z', endedAt: null });

test('H1: mutual pre-fix grants — neither copy is proof, both are shared_unproven', (t) => {
  const byUser = claudeFindings(t, { 1: OAUTH_OF_2, 2: OAUTH_OF_2 }, [preFix('1', '2'), preFix('2', '1')]);
  assert.equal(byUser['1'].verdict, 'shared_unproven');
  assert.equal(byUser['2'].verdict, 'shared_unproven');
});

test('H1: a grantee copy that is itself exposed (grantee granted claude too) is not evidence', (t) => {
  const byUser = claudeFindings(t, { 1: OAUTH_OF_2, 2: OAUTH_OF_2 }, [preFix('1', '2'), preFix('2', '3')]);
  assert.equal(byUser['1'].verdict, 'shared_unproven');
  assert.equal(byUser['2'].verdict, 'shared_unproven');
});

test('H1: a manual share with the single grantee still reads misplaced, so --apply needs --confirm', (t) => {
  const dir = sandbox(t);
  const { usersRoot, dbFile } = buildNode(dir);
  const settingsFile = path.join(usersRoot, '1/.claude/settings.json');
  const original = fs.readFileSync(settingsFile, 'utf8');
  const base = ['--users-root', usersRoot, '--db', dbFile, '--fixed-at', FIXED_AT,
    '--backup-dir', path.join(dir, 'backups'), '--json'];

  const unconfirmed = run([...base, '--apply']);
  const report = JSON.parse(unconfirmed.stdout);
  assert.deepEqual(report.actions.map((a) => [a.action, a.userId, a.slot]),
    [['skipped_unconfirmed', '1', 'env.CLAUDE_CODE_OAUTH_TOKEN']]);
  assert.equal(fs.readFileSync(settingsFile, 'utf8'), original, 'nothing changes without --confirm');
  assert.equal(fs.existsSync(path.join(dir, 'backups')), false, 'and nothing is backed up');

  const wrongSlot = run([...base, '--apply', '--confirm', '1:codex:OPENAI_API_KEY']);
  assert.equal(wrongSlot.status, 1, 'a confirm naming a slot that is not misplaced is refused');
  assert.match(wrongSlot.stderr, /not a misplaced slot/);
  assert.equal(fs.readFileSync(settingsFile, 'utf8'), original);

  const noApply = run([...base, '--confirm', '1:claude:env.CLAUDE_CODE_OAUTH_TOKEN']);
  assert.equal(noApply.status, 1, '--confirm without --apply is refused');
  assert.match(noApply.stderr, /--confirm needs --apply/);
});

test('L2: a file that cannot be read is unreadable, one that does not parse is unparseable', (t) => {
  const dir = sandbox(t);
  const usersRoot = path.join(dir, 'users');
  writeJson(path.join(usersRoot, '6/.codex/auth.json'), { auth_mode: 'apikey', OPENAI_API_KEY: 'k' });
  fs.chmodSync(path.join(usersRoot, '6/.codex/auth.json'), 0o000);
  if (process.getuid?.() === 0) return; // root reads through mode 000
  const [entry] = scanTrees(usersRoot);
  assert.equal(entry.error, 'unreadable');
});
