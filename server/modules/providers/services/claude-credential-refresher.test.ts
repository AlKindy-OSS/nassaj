/**
 * B-1915 (ADR-248 Decision 3) — Nassaj's refresh of a member's OWN Claude
 * login must never log them out. In the owner's terms:
 *
 *   • while the Claude CLI holds its refresh lock, Nassaj waits, then re-reads
 *     the file and adopts what the CLI wrote instead of spending the same
 *     refresh token a second time;
 *   • a rotated refresh token is never dropped: a file whose mtime changed but
 *     whose refresh token did not still gets the new token; a file holding a
 *     DIFFERENT refresh token, or cleared / deleted by a lock-less writer
 *     (/logout), is left as it is and ours goes to a sidecar with a critical
 *     audit (qa B1) — never restored into a cleared file (qa B2);
 *   • after a failed exchange the file is re-read and a newer token adopted;
 *   • ADR-269 G3: any CLI version is refreshed; a CLI whose file no longer names
 *     the lock protocol is refreshed under the known locks and recorded once.
 *
 * Exercises the real lock directories on disk. Runner: node:test.
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-refresher-b1915-'));
const ORIGINAL_DB = process.env.DATABASE_PATH;
process.env.DATABASE_PATH = path.join(sandbox, 'test-db.sqlite');

const { initializeDatabase, closeConnection, getConnection } = await import('@/modules/database/index.js');
await initializeDatabase();
const {
  refreshClaudeCredential, REFRESH_LOCK_NAME, ROTATED_SIDECAR_NAME,
} = await import('./claude-credential-refresher.js');

after(() => {
  try { closeConnection(); } catch { /* already closed */ }
  if (ORIGINAL_DB === undefined) delete process.env.DATABASE_PATH;
  else process.env.DATABASE_PATH = ORIGINAL_DB;
  fs.rmSync(sandbox, { recursive: true, force: true });
});

let treeCounter = 0;
/** A fresh member tree holding a credentials file; returns its paths. Fixture tokens only. */
function makeTree(oauth: Record<string, unknown>) {
  treeCounter += 1;
  const configDir = path.join(sandbox, `user-${treeCounter}`, '.claude');
  fs.mkdirSync(configDir, { recursive: true });
  const credPath = path.join(configDir, '.credentials.json');
  fs.writeFileSync(credPath, JSON.stringify({ keepMe: 'untouched', claudeAiOauth: oauth }));
  return { configDir, credPath, lock: path.join(configDir, REFRESH_LOCK_NAME), legacyLock: `${configDir}.lock` };
}
const readOauth = (credPath: string) => JSON.parse(fs.readFileSync(credPath, 'utf8')).claudeAiOauth;
const writeOauth = (credPath: string, oauth: Record<string, unknown>) =>
  fs.writeFileSync(credPath, JSON.stringify({ keepMe: 'untouched', claudeAiOauth: oauth }));

const HELD = { accessToken: 'at-1', refreshToken: 'rt-1', expiresAt: Date.now() + 60_000 };
const ROTATED = { accessToken: 'at-2', refreshToken: 'rt-2', expiresAt: Date.now() + 8 * 3_600_000, refreshTokenExpiresAt: null };

function deps(overrides: Record<string, unknown> = {}) {
  const calls = { exchange: 0 };
  return {
    calls,
    value: {
      lockProtocol: async () => ({ verified: true, fingerprint: '1:2:3:4', missing: [] }),
      exchange: async (refreshToken: string) => {
        calls.exchange += 1;
        assert.equal(refreshToken, 'rt-1');
        return ROTATED;
      },
      lockWaitMs: 3_000,
      pollMs: 25,
      auditUserId: null,
      ...overrides,
    },
  };
}

test('ADR-269 G3: an unverified lock protocol still refreshes under the locks, never a silent stop', async () => {
  const tree = makeTree(HELD);
  const d = deps({ lockProtocol: async () => ({ verified: false, fingerprint: '1:2:3:5', missing: ['.oauth_refresh.lock.owner'] }) });
  const result = await refreshClaudeCredential(tree.credPath, HELD, d.value);
  assert.equal(result.outcome, 'refreshed');
  assert.equal(d.calls.exchange, 1);
  assert.equal(readOauth(tree.credPath).refreshToken, 'rt-2');
  assert.equal(fs.existsSync(tree.lock), false, 'the locks are released');
  const failing = deps({ lockProtocol: async () => { throw new Error('probe broke'); } });
  const again = await refreshClaudeCredential(makeTree(HELD).credPath, HELD, failing.value);
  assert.equal(again.outcome, 'refreshed', 'a probe that cannot run admits');
});

test('lock contention: Nassaj waits on the CLI lock, then adopts the CLI rotation without exchanging', async () => {
  const tree = makeTree(HELD);
  fs.mkdirSync(tree.lock); // the CLI holds .oauth_refresh.lock (fresh mtime)
  const d = deps();
  const pending = refreshClaudeCredential(tree.credPath, HELD, d.value);
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(d.calls.exchange, 0, 'nothing is exchanged while the lock is held');
  writeOauth(tree.credPath, { accessToken: 'cli-at', refreshToken: 'cli-rt', expiresAt: Date.now() + 3_600_000 });
  fs.rmdirSync(tree.lock); // the CLI releases
  const result = await pending;
  assert.equal(result.outcome, 'adopted');
  assert.equal(result.outcome === 'adopted' && result.credential.accessToken, 'cli-at');
  assert.equal(d.calls.exchange, 0, 'the CLI\'s rotation is adopted, never re-spent');
  assert.equal(fs.existsSync(tree.lock), false, 'both locks released');
  assert.equal(fs.existsSync(tree.legacyLock), false);
});

test('lock contention: the legacy <realpath>.lock also blocks; a held lock times out to no refresh', async () => {
  const tree = makeTree(HELD);
  fs.mkdirSync(tree.legacyLock);
  const d = deps({ lockWaitMs: 300 });
  const result = await refreshClaudeCredential(tree.credPath, HELD, d.value);
  assert.equal(result.outcome, 'lock_timeout');
  assert.equal(d.calls.exchange, 0);
  assert.equal(fs.existsSync(tree.lock), false, 'the new lock is given back when the legacy one is held');
  assert.ok(fs.existsSync(tree.legacyLock), 'someone else\'s lock is never removed while fresh');
  fs.rmdirSync(tree.legacyLock);
});

test('a lock older than 60 s is stale and taken over', async () => {
  const tree = makeTree(HELD);
  fs.mkdirSync(tree.lock);
  const old = new Date(Date.now() - 61_000);
  fs.utimesSync(tree.lock, old, old);
  const d = deps();
  const result = await refreshClaudeCredential(tree.credPath, HELD, d.value);
  assert.equal(result.outcome, 'refreshed');
  assert.equal(d.calls.exchange, 1);
});

test('the lock is held during the exchange (the CLI would wait on it)', async () => {
  const tree = makeTree(HELD);
  let lockSeen = false;
  let legacySeen = false;
  const d = deps({
    exchange: async () => {
      lockSeen = fs.existsSync(tree.lock);
      legacySeen = fs.existsSync(tree.legacyLock);
      return ROTATED;
    },
  });
  await refreshClaudeCredential(tree.credPath, HELD, d.value);
  assert.ok(lockSeen && legacySeen, 'both CLI locks are held while exchanging');
  assert.equal(readOauth(tree.credPath).refreshToken, 'rt-2');
});

test('RT preservation: an mtime change with the same refresh token still persists the rotated token', async () => {
  const tree = makeTree(HELD);
  const d = deps({
    exchange: async () => {
      // Another writer touches the file (same tokens, new mtime) mid-exchange.
      writeOauth(tree.credPath, { ...HELD, extra: 'rewritten' });
      const future = new Date(Date.now() + 5_000);
      fs.utimesSync(tree.credPath, future, future);
      return ROTATED;
    },
  });
  const result = await refreshClaudeCredential(tree.credPath, HELD, d.value);
  assert.equal(result.outcome, 'refreshed');
  const oauth = readOauth(tree.credPath);
  assert.equal(oauth.refreshToken, 'rt-2', 'the rotated refresh token reached disk');
  assert.equal(oauth.accessToken, 'at-2');
  assert.equal(JSON.parse(fs.readFileSync(tree.credPath, 'utf8')).keepMe, 'untouched');
  assert.equal((fs.statSync(tree.credPath).mode & 0o777), 0o600);
  assert.equal(fs.readdirSync(tree.configDir).some((f) => f.includes('.tmp')), false);
});

const sidecarOf = (tree: { configDir: string }) => path.join(tree.configDir, ROTATED_SIDECAR_NAME);
const lastPreservedAudit = () => getConnection().prepare(
  "SELECT metadata FROM audit_log WHERE action = 'claude_refresh_token_preserved' ORDER BY id DESC LIMIT 1",
).get() as { metadata: string } | undefined;

test('qa B1: a file cleared mid-exchange (lock-less /logout) is NOT rewritten; ours goes to the sidecar', async () => {
  const tree = makeTree(HELD);
  const d = deps({
    exchange: async () => {
      writeOauth(tree.credPath, { accessToken: '', refreshToken: '', expiresAt: null });
      return ROTATED;
    },
  });
  const result = await refreshClaudeCredential(tree.credPath, HELD, d.value);
  assert.equal(result.outcome, 'cleared', 'a logout: the fresh token is not used either');
  assert.equal(readOauth(tree.credPath).refreshToken, '', 'the logout stands');
  assert.equal(JSON.parse(fs.readFileSync(sidecarOf(tree), 'utf8')).claudeAiOauth.refreshToken, 'rt-2');
  assert.equal(JSON.parse(lastPreservedAudit()!.metadata).reason, 'disk_cleared');
});

test('qa B1: a file deleted mid-exchange stays deleted; ours goes to the sidecar', async () => {
  const tree = makeTree(HELD);
  const d = deps({ exchange: async () => { fs.rmSync(tree.credPath); return ROTATED; } });
  const result = await refreshClaudeCredential(tree.credPath, HELD, d.value);
  assert.equal(result.outcome, 'cleared');
  assert.equal(fs.existsSync(tree.credPath), false);
  assert.ok(fs.existsSync(sidecarOf(tree)));
});

test('qa B1: a file already cleared before the lock is respected: no exchange, nothing written', async () => {
  const tree = makeTree({ accessToken: '', refreshToken: '', expiresAt: null });
  const before = fs.readFileSync(tree.credPath, 'utf8');
  const d = deps();
  const result = await refreshClaudeCredential(tree.credPath, HELD, d.value);
  assert.equal(result.outcome, 'cleared');
  assert.equal(d.calls.exchange, 0);
  assert.equal(fs.readFileSync(tree.credPath, 'utf8'), before);
});

test('qa B4: the main write failing after a good exchange falls back to the sidecar', async () => {
  const tree = makeTree(HELD);
  // The atomic writer's temp path is taken by a directory, so the main write fails.
  const blocker = `${tree.credPath}.nassaj-${process.pid}.tmp`;
  fs.mkdirSync(blocker);
  const result = await refreshClaudeCredential(tree.credPath, HELD, deps().value);
  fs.rmSync(blocker, { recursive: true, force: true });
  assert.equal(result.outcome, 'preserved_in_sidecar');
  assert.equal(result.outcome === 'preserved_in_sidecar' && result.credential.accessToken, 'at-2',
    'the fresh token still serves this request');
  assert.equal(readOauth(tree.credPath).refreshToken, 'rt-1');
  assert.equal(JSON.parse(fs.readFileSync(sidecarOf(tree), 'utf8')).claudeAiOauth.refreshToken, 'rt-2');
  assert.equal(JSON.parse(lastPreservedAudit()!.metadata).reason, 'main_write_failed');
});

test('a different refresh token on disk is kept; ours goes to a 0600 sidecar with a critical audit', async () => {
  const tree = makeTree(HELD);
  const d = deps({
    auditUserId: null,
    exchange: async () => {
      writeOauth(tree.credPath, { accessToken: 'other-at', refreshToken: 'rt-3', expiresAt: Date.now() + 3_600_000 });
      return ROTATED;
    },
  });
  const result = await refreshClaudeCredential(tree.credPath, HELD, d.value);
  assert.equal(result.outcome, 'preserved_in_sidecar');
  assert.equal(result.outcome === 'preserved_in_sidecar' && result.credential.accessToken, 'other-at',
    'the disk token is used');
  assert.equal(readOauth(tree.credPath).refreshToken, 'rt-3', 'the disk token is not overwritten');
  const sidecar = path.join(tree.configDir, ROTATED_SIDECAR_NAME);
  assert.equal(JSON.parse(fs.readFileSync(sidecar, 'utf8')).claudeAiOauth.refreshToken, 'rt-2', 'RT2 is never dropped');
  assert.equal((fs.statSync(sidecar).mode & 0o777), 0o600);
  const audit = getConnection().prepare(
    "SELECT metadata FROM audit_log WHERE action = 'claude_refresh_token_preserved' ORDER BY id DESC LIMIT 1",
  ).get() as { metadata: string } | undefined;
  assert.ok(audit, 'a critical audit row is written');
  assert.equal(JSON.parse(audit.metadata).reason, 'disk_refresh_token_changed');
  assert.ok(!audit.metadata.includes('rt-2') && !audit.metadata.includes('at-2'), 'no token in the audit');
});

test('qa B2: the sidecar records the main RT (as a fingerprint) and is never restored into a cleared file', async () => {
  const tree = makeTree(HELD);
  await refreshClaudeCredential(tree.credPath, HELD, deps({
    exchange: async () => { writeOauth(tree.credPath, { accessToken: '', refreshToken: '', expiresAt: null }); return ROTATED; },
  }).value);
  const sidecar = JSON.parse(fs.readFileSync(sidecarOf(tree), 'utf8'));
  assert.equal(typeof sidecar.mainRefreshTokenSha256, 'string');
  assert.ok(!JSON.stringify(sidecar).includes('rt-1'), 'the main token itself is not copied');
  const again = await refreshClaudeCredential(tree.credPath, HELD, deps().value);
  assert.equal(again.outcome, 'cleared');
  assert.equal(readOauth(tree.credPath).refreshToken, '', 'never auto-restored');
  assert.ok(fs.existsSync(sidecarOf(tree)), 'kept while the main file is unchanged');
});

test('qa B2: the sidecar is deleted once the main RT changes from the recorded one', async () => {
  const tree = makeTree(HELD);
  await refreshClaudeCredential(tree.credPath, HELD, deps({
    exchange: async () => { writeOauth(tree.credPath, { accessToken: 'o', refreshToken: 'rt-3', expiresAt: 1 }); return ROTATED; },
  }).value);
  assert.ok(fs.existsSync(sidecarOf(tree)));
  // The member signs in again: a new RT on disk; the next refresher run drops the sidecar.
  writeOauth(tree.credPath, { accessToken: 'login-at', refreshToken: 'login-rt', expiresAt: 1 });
  const d = deps();
  const result = await refreshClaudeCredential(tree.credPath, HELD, d.value);
  assert.equal(result.outcome, 'adopted', 'no refresh ran: only the changed main RT removes it');
  assert.equal(d.calls.exchange, 0);
  assert.equal(fs.existsSync(sidecarOf(tree)), false);
});

test('qa B2: the sidecar is deleted when a later refresh succeeds', async () => {
  const tree = makeTree(HELD);
  fs.writeFileSync(sidecarOf(tree), JSON.stringify({ writtenAt: Date.now(),
    mainRefreshTokenSha256: crypto.createHash('sha256').update('rt-1').digest('hex'),
    claudeAiOauth: { accessToken: 'old-aside', refreshToken: 'rt-aside' } }), { mode: 0o600 });
  const result = await refreshClaudeCredential(tree.credPath, HELD, deps().value);
  assert.equal(result.outcome, 'refreshed');
  assert.equal(fs.existsSync(sidecarOf(tree)), false);
});

test('a failed exchange re-reads the file and adopts a newer token written meanwhile', async () => {
  const tree = makeTree(HELD);
  const d = deps({
    exchange: async () => {
      writeOauth(tree.credPath, { accessToken: 'winner-at', refreshToken: 'winner-rt', expiresAt: Date.now() + 3_600_000 });
      throw Object.assign(new Error('invalid_grant'), { statusCode: 424 });
    },
  });
  const result = await refreshClaudeCredential(tree.credPath, HELD, d.value);
  assert.equal(result.outcome, 'adopted');
  assert.equal(result.outcome === 'adopted' && result.credential.refreshToken, 'winner-rt');
});

test('a failed exchange with nothing newer on disk is reported and the locks are released', async () => {
  const tree = makeTree(HELD);
  const d = deps({ exchange: async () => { throw Object.assign(new Error('invalid_grant'), { statusCode: 424 }); } });
  await assert.rejects(() => refreshClaudeCredential(tree.credPath, HELD, d.value), /invalid_grant/);
  assert.equal(fs.existsSync(tree.lock), false);
  assert.equal(fs.existsSync(tree.legacyLock), false);
  assert.equal(readOauth(tree.credPath).refreshToken, 'rt-1', 'Nassaj never clears a credential itself');
});
