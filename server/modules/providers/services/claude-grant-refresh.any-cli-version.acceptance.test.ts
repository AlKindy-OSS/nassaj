/**
 * ADR-269 G3 acceptance, in the owner's terms:
 *
 *   "After Claude updates to any version, the shared subscription stays available
 *    when the grantor's token nears expiry."
 *
 * The installed CLI is a fabricated 9.9.9 that no proof registry lists. The
 * grantor's `/login` token has 10 minutes left (below the 30-minute copy floor),
 * so the grantee's turn only runs if Nassaj refreshes the grantor's token.
 *   • bundle still names the CLI's lock protocol → refreshed, no warning row;
 *   • bundle no longer names it (owner choice a) → still refreshed under the known
 *     locks, and `refresh_lock_protocol_unverified` is recorded once, token-free;
 *   • the CLI holds the lock and rotates meanwhile → Nassaj adopts its token and
 *     never spends the refresh token a second time.
 *
 * Runner: node:test. Sandboxed $HOME + throwaway DB before any import.
 */
import '@/shared/__tests__/sandbox-home.js';

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, beforeEach, describe, it } from 'node:test';

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'nassaj-adr269-g3-'));
process.env.DATABASE_PATH = path.join(sandbox, 'test-db.sqlite');
process.env.NASSAJ_PROVIDER_SECRETS_KEY = crypto.randomBytes(32).toString('base64');

const { initializeDatabase, closeConnection, credentialGrantsDb, userDb, getConnection } = await import(
  '@/modules/database/index.js'
);
const { grantorBearerObtainable } = await import('@/services/isolation/claude-grant-bearer.js');
const { resolveClaudeRunProfileOrThrow } = await import('@/services/isolation/resolve-claude-run-profile.js');
const { userConfigDir } = await import('@/services/isolation/provision-user-dirs.js');
const { resetGrantMarginGuardForTests } = await import('@/services/isolation/claude-grant-own-dir.js');
const { setGrantBearerDepsForTests, resetGrantBearerStateForTests } = await import(
  '@/modules/providers/services/claude-grant-bearer.service.js'
);
const { acquireRefreshLock } = await import('@/modules/providers/services/claude-refresh-lock.js');
const { REFRESH_LOCK_MARKERS, probeRefreshLockProtocol, resetRefreshLockProbeForTests } = await import(
  '@/modules/providers/services/claude-refresh-lock-capability.js'
);

await initializeDatabase();

after(() => {
  closeConnection();
  fs.rmSync(sandbox, { recursive: true, force: true });
});

const HOUR = 3_600_000;
let seq = 0;
const member = () => userDb.createUser(`adr269-g3-${(seq += 1)}`, 'hash', 'user').id as number;

/** A fabricated Claude CLI 9.9.9; `keepsLockNames` = its bundle still names the refresh locks. */
function installCli(keepsLockNames: boolean): string {
  const file = path.join(sandbox, `claude-9.9.9-${keepsLockNames ? 'locks' : 'changed'}-${(seq += 1)}`);
  const table = keepsLockNames ? REFRESH_LOCK_MARKERS.join('\0') : 'tengu_some_future_refresh_design';
  fs.writeFileSync(file, `#!/bin/sh\necho "9.9.9 (Claude Code)"\n# ${table}\n`, { mode: 0o755 });
  return file;
}

let exchangeCalls: string[] = [];

function useCli(binary: string): void {
  setGrantBearerDepsForTests({
    lockProtocol: () => probeRefreshLockProtocol(binary),
    exchange: async (rt: string) => {
      exchangeCalls.push(rt);
      return { accessToken: 'at-2', refreshToken: 'rt-2', expiresAt: Date.now() + 8 * HOUR };
    },
    lockWaitMs: 2_000,
    pollMs: 25,
  });
}

beforeEach(() => {
  process.env.NASSAJ_CLAUDE_GRANT_OWN_DIR = '1';
  delete process.env.NASSAJ_CLAUDE_GRANT_MIN_REMAINING_MS;
  delete process.env.NASSAJ_CLAUDE_TOKEN_LIFETIME_MS;
  resetGrantMarginGuardForTests();
  resetGrantBearerStateForTests();
  resetRefreshLockProbeForTests();
  exchangeCalls = [];
});

afterEach(() => { delete process.env.NASSAJ_CLAUDE_GRANT_OWN_DIR; });

const claudeDir = (id: number) => userConfigDir(id, '.claude');
const credFile = (id: number) => path.join(claudeDir(id), '.credentials.json');

function writeLogin(id: number, at: string, rt: string, expiresAt: number): void {
  fs.mkdirSync(claudeDir(id), { recursive: true });
  fs.writeFileSync(credFile(id), JSON.stringify({ claudeAiOauth: { accessToken: at, refreshToken: rt, expiresAt } }));
}

/** The owner shares their subscription; their token has 10 minutes left. */
function sharedSubscriptionNearExpiry(): { owner: number; grantee: number } {
  const owner = member();
  const grantee = member();
  writeLogin(owner, 'at-1', 'rt-1', Date.now() + 10 * 60_000);
  credentialGrantsDb.grant(owner, grantee, 'claude');
  return { owner, grantee };
}

const unverifiedRows = (owner: number) => getConnection().prepare(
  "SELECT metadata FROM audit_log WHERE action = 'refresh_lock_protocol_unverified' AND user_id = ?",
).all(owner) as Array<{ metadata: string }>;

const diskTokens = (id: number) => JSON.parse(fs.readFileSync(credFile(id), 'utf8')).claudeAiOauth;

describe('ADR-269 G3 — the shared subscription survives any Claude version', () => {
  it('Claude 9.9.9 that still names its locks: the grantee turn runs on a refreshed token', async () => {
    useCli(installCli(true));
    const { owner, grantee } = sharedSubscriptionNearExpiry();
    assert.equal(grantorBearerObtainable(owner), true, 'the subscription reads as available');
    const profile = await resolveClaudeRunProfileOrThrow({ userId: grantee, cwd: sandbox });
    assert.equal(profile.env.CLAUDE_CODE_OAUTH_TOKEN, 'at-2');
    assert.deepEqual(exchangeCalls, ['rt-1']);
    assert.equal(diskTokens(owner).refreshToken, 'rt-2', 'the rotated token is kept in the grantor file');
    assert.equal(unverifiedRows(owner).length, 0);
  });

  it('Claude 9.9.9 whose lock names changed: still refreshed (owner choice a), recorded once, no token', async () => {
    useCli(installCli(false));
    const { owner, grantee } = sharedSubscriptionNearExpiry();
    assert.equal(grantorBearerObtainable(owner), true);
    const profile = await resolveClaudeRunProfileOrThrow({ userId: grantee, cwd: sandbox });
    assert.equal(profile.env.CLAUDE_CODE_OAUTH_TOKEN, 'at-2');
    assert.equal(diskTokens(owner).refreshToken, 'rt-2');
    writeLogin(owner, 'at-2', 'rt-2', Date.now() + 10 * 60_000);
    await resolveClaudeRunProfileOrThrow({ userId: grantee, cwd: sandbox });
    const rows = unverifiedRows(owner);
    assert.equal(rows.length, 1, 'one row per installed CLI file, not one per refresh');
    assert.ok(!/at-|rt-/u.test(rows[0].metadata), 'the row carries no token');
    assert.match(rows[0].metadata, /tengu_oauth_token_refresh_race_resolved/u);
  });

  it('Claude 9.9.9 refreshing at the same moment: Nassaj waits, adopts, never spends the token twice', async () => {
    useCli(installCli(false));
    const { owner, grantee } = sharedSubscriptionNearExpiry();
    const cliLock = await acquireRefreshLock(claudeDir(owner), { waitMs: 0, pollMs: 10 });
    assert.ok(cliLock);
    const pending = resolveClaudeRunProfileOrThrow({ userId: grantee, cwd: sandbox });
    await new Promise((resolve) => setTimeout(resolve, 150));
    writeLogin(owner, 'at-cli', 'rt-cli', Date.now() + 8 * HOUR);
    await cliLock.release();
    const profile = await pending;
    assert.equal(profile.env.CLAUDE_CODE_OAUTH_TOKEN, 'at-cli');
    assert.deepEqual(exchangeCalls, [], 'the refresh token the CLI spent is never sent again');
  });
});
