/**
 * ADR-248 S1 (T-2159 m4) — a Claude grant runs in the grantee's OWN tree; only the
 * grantor's access token travels, as an environment value, never the refresh token.
 *
 * In the owner's terms:
 *   • AT1/AT2: the grantee's turn env points at the grantee's own CLAUDE_CONFIG_DIR,
 *     carries the grantor's access token and no refresh token, and the grantor's tree
 *     is left as it was (apart from its credential file when a refresh is due);
 *   • the switch NASSAJ_CLAUDE_GRANT_OWN_DIR off restores today's behavior;
 *   • AT3: while the CLI holds the grantor's refresh lock Nassaj waits, then adopts
 *     what the CLI wrote without spending the refresh token; a lock never released
 *     falls back to copying a token with ≥ 30 min left, else to the member's own;
 *   • AT4: a refresh token rotated under Nassaj is never dropped (sidecar + audit);
 *   • AT5 (flipped by ADR-269 G3): on any CLI version, even one whose file no
 *     longer names the lock protocol, Nassaj refreshes a grantor under the locks;
 *   • AT15: an unobtainable bearer reads the same everywhere (grantor_not_linked);
 *   • AT17: the bearer read set is the gate's CLAUDE_SETTINGS_KEYS;
 *   • the margin must stay below the measured token lifetime minus one hour.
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

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'nassaj-adr244-s1-'));
process.env.DATABASE_PATH = path.join(sandbox, 'test-db.sqlite');
process.env.NASSAJ_PROVIDER_SECRETS_KEY = crypto.randomBytes(32).toString('base64');

const { initializeDatabase, closeConnection, credentialGrantsDb, userDb, getConnection } = await import(
  '@/modules/database/index.js'
);
const { CLAUDE_SETTINGS_KEYS, assertCredentialLinked, credentialNotLinkedPayload } = await import('@/services/isolation/credential-gate.js');
const { GRANTOR_BEARER_KEYS, readGrantorClaudeBearer } = await import('@/services/isolation/claude-grant-bearer.js');
const { resolveCredentialPrincipal } = await import('@/services/isolation/credential-principal.js');
const { resolveProviderEnv } = await import('@/services/isolation/resolve-provider-env.js');
const { resolveClaudeRunProfileOrThrow } = await import('@/services/isolation/resolve-claude-run-profile.js');
const { userConfigDir } = await import('@/services/isolation/provision-user-dirs.js');
const { enforceGrantMarginAtBoot, claudeGrantOwnDirEnabled, resetGrantMarginGuardForTests } = await import(
  '@/services/isolation/claude-grant-own-dir.js'
);
const { registerWarmCredentialProcess, resetWarmCredentialProcessesForTests, terminateStaleWarmProcesses } =
  await import('@/services/isolation/warm-credential-processes.js');
const { setGrantBearerDepsForTests, resetGrantBearerStateForTests, primeGrantBearerLockProbe } = await import(
  '@/modules/providers/services/claude-grant-bearer.service.js'
);
const { claudeSelectionState } = await import('@/modules/providers/services/claude-usage-sources.js');
const { acquireRefreshLock } = await import('@/modules/providers/services/claude-refresh-lock.js');

await initializeDatabase();

after(() => {
  closeConnection();
  fs.rmSync(sandbox, { recursive: true, force: true });
});

const HOUR = 3_600_000;
type LockVerdict = { verified: boolean; fingerprint: string | null; missing: string[] };
const VERIFIED: LockVerdict = { verified: true, fingerprint: '1:2:3:4', missing: [] };
let seq = 0;
const member = () => userDb.createUser(`adr244-${(seq += 1)}`, 'hash', 'user');

type Exchange = (rt: string) => Promise<{ accessToken: string; refreshToken: string; expiresAt: number }>;
let exchangeCalls: string[] = [];
let exchangeImpl: Exchange = async () => { throw new Error('no exchange expected'); };
let lockVerdict: LockVerdict = VERIFIED;

beforeEach(async () => {
  process.env.NASSAJ_CLAUDE_GRANT_OWN_DIR = '1';
  delete process.env.NASSAJ_CLAUDE_GRANT_MIN_REMAINING_MS;
  delete process.env.NASSAJ_CLAUDE_TOKEN_LIFETIME_MS;
  resetGrantMarginGuardForTests();
  resetGrantBearerStateForTests();
  resetWarmCredentialProcessesForTests();
  exchangeCalls = [];
  exchangeImpl = async () => { throw new Error('no exchange expected'); };
  lockVerdict = VERIFIED;
  setGrantBearerDepsForTests({
    lockProtocol: async () => lockVerdict,
    exchange: async (rt: string) => { exchangeCalls.push(rt); return exchangeImpl(rt); },
    lockWaitMs: 2_000,
    pollMs: 25,
  });
  await primeGrantBearerLockProbe();
});

afterEach(() => { delete process.env.NASSAJ_CLAUDE_GRANT_OWN_DIR; });

const claudeDir = (id: number) => userConfigDir(id, '.claude');
const credFile = (id: number) => path.join(claudeDir(id), '.credentials.json');

function writeLogin(id: number, at: string, rt: string | null, expiresAt: number): void {
  fs.mkdirSync(claudeDir(id), { recursive: true });
  fs.writeFileSync(credFile(id), JSON.stringify({ claudeAiOauth: { accessToken: at, refreshToken: rt, expiresAt } }));
}

function writeSettings(id: number, settings: Record<string, unknown>): void {
  fs.mkdirSync(claudeDir(id), { recursive: true });
  fs.writeFileSync(path.join(claudeDir(id), 'settings.json'), JSON.stringify(settings));
}

/** sha256 of every file under `dir` except the credential files, by relative path. */
function treeHash(dir: string): string {
  const hash = crypto.createHash('sha256');
  const walk = (current: string) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(current, entry.name);
      if (entry.name.startsWith('.credentials')) continue;
      hash.update(path.relative(dir, full));
      if (entry.isSymbolicLink()) hash.update(`->${fs.readlinkSync(full)}`);
      else if (entry.isDirectory()) walk(full);
      else hash.update(fs.readFileSync(full));
    }
  };
  if (fs.existsSync(dir)) walk(dir);
  return hash.digest('hex');
}

/** A granted pair: owner A logged in (token life `life`), grantee B unlinked. */
function grantPair(life = 7 * HOUR, rt: string | null = 'rt-1') {
  const owner = member();
  const grantee = member();
  writeLogin(owner.id, 'at-1', rt, Date.now() + life);
  credentialGrantsDb.grant(owner.id, grantee.id, 'claude');
  return { owner: owner.id, grantee: grantee.id };
}

const runProfile = (userId: number) => resolveClaudeRunProfileOrThrow({ userId, cwd: sandbox });

function refusalOf(fn: () => unknown): Record<string, unknown> {
  try { fn(); } catch (error) {
    const payload = credentialNotLinkedPayload(error);
    assert.ok(payload, `expected CREDENTIAL_NOT_LINKED, got ${(error as { code?: string })?.code}`);
    return payload;
  }
  return assert.fail('expected a refusal');
}

async function profileRefusal(userId: number): Promise<Record<string, unknown>> {
  try { await runProfile(userId); } catch (error) {
    const payload = credentialNotLinkedPayload(error);
    assert.ok(payload, `expected CREDENTIAL_NOT_LINKED, got ${(error as { code?: string })?.code}`);
    return payload;
  }
  return assert.fail('expected a refusal');
}

describe('ADR-248 AT1/AT2 — own tree, access token only', () => {
  it('the turn env uses the grantee tree and the grantor access token, never a refresh token', async () => {
    const { owner, grantee } = grantPair();
    resolveProviderEnv(owner, 'claude'); // the grantor's own tree as their own spawn leaves it
    const before = treeHash(claudeDir(owner));
    const credBefore = fs.readFileSync(credFile(owner), 'utf8');

    const spawnEnv = resolveProviderEnv(grantee, 'claude');
    assert.equal(spawnEnv.CLAUDE_CONFIG_DIR, claudeDir(grantee));
    assert.equal(spawnEnv.CLAUDE_CODE_OAUTH_TOKEN, undefined, 'claudeSpawnEnvFor never carries the bearer');

    const profile = await runProfile(grantee);
    assert.equal(profile.env.CLAUDE_CONFIG_DIR, claudeDir(grantee));
    assert.equal(profile.env.CLAUDE_CODE_OAUTH_TOKEN, 'at-1');
    assert.equal(profile.env.CLAUDE_CODE_OAUTH_REFRESH_TOKEN, undefined);
    assert.ok(!Object.values(profile.env).includes('rt-1'), 'the refresh token is in no env value');
    assert.equal(profile.credential.grantedBy, owner);
    assert.equal(treeHash(claudeDir(owner)), before, 'the grantor tree is unchanged');
    assert.equal(fs.readFileSync(credFile(owner), 'utf8'), credBefore, 'no refresh with 7 h left');
    assert.equal(exchangeCalls.length, 0);
  });

  it('switch off: the grantee runs in the grantor tree with no injected bearer (historical)', async () => {
    process.env.NASSAJ_CLAUDE_GRANT_OWN_DIR = '0';
    const { owner, grantee } = grantPair();
    const profile = await runProfile(grantee);
    assert.equal(profile.env.CLAUDE_CONFIG_DIR, claudeDir(owner));
    assert.equal(profile.env.CLAUDE_CODE_OAUTH_TOKEN, undefined);
  });

  it('a settings-key grantor is delivered under the same name, in CLI precedence', async () => {
    const owner = member();
    const grantee = member();
    writeSettings(owner.id, { env: { ANTHROPIC_API_KEY: 'sk-api', ANTHROPIC_AUTH_TOKEN: 'auth-tok' } });
    credentialGrantsDb.grant(owner.id, grantee.id, 'claude');
    const profile = await runProfile(grantee.id);
    assert.equal(profile.env.ANTHROPIC_AUTH_TOKEN, 'auth-tok');
    assert.equal(profile.env.ANTHROPIC_API_KEY, undefined, 'only the winning key is delivered');
    assert.equal(profile.env.CLAUDE_CODE_OAUTH_TOKEN, undefined);
  });

  it('an apiKeyHelper grantor is not delegated: grantor_not_linked', async () => {
    const owner = member();
    const grantee = member();
    writeSettings(owner.id, { apiKeyHelper: '/bin/echo key' });
    writeLogin(owner.id, 'at-h', 'rt-h', Date.now() + 7 * HOUR);
    credentialGrantsDb.grant(owner.id, grantee.id, 'claude');
    assert.deepEqual(readGrantorClaudeBearer(owner.id), { source: 'api_key_helper' });
    const payload = await profileRefusal(grantee.id);
    assert.equal(payload.reason, 'grantor_not_linked');
  });
});

describe('ADR-248 AT17 — the read set is CLAUDE_SETTINGS_KEYS', () => {
  it('GRANTOR_BEARER_KEYS equals the gate list as a set', () => {
    assert.deepEqual([...GRANTOR_BEARER_KEYS].sort(), [...CLAUDE_SETTINGS_KEYS].sort());
  });
});

describe('ADR-248 Decision 3 — grantor refresh under the CLI locks', () => {
  it('a token below the margin is refreshed and RT2 persisted in the grantor file; env gets only the AT', async () => {
    const { owner, grantee } = grantPair(1 * HOUR);
    exchangeImpl = async () => ({ accessToken: 'at-2', refreshToken: 'rt-2', expiresAt: Date.now() + 8 * HOUR });
    const profile = await runProfile(grantee);
    assert.deepEqual(exchangeCalls, ['rt-1']);
    assert.equal(profile.env.CLAUDE_CODE_OAUTH_TOKEN, 'at-2');
    assert.ok(!Object.values(profile.env).includes('rt-2'));
    const disk = JSON.parse(fs.readFileSync(credFile(owner), 'utf8')).claudeAiOauth;
    assert.equal(disk.refreshToken, 'rt-2');
    assert.equal(disk.accessToken, 'at-2');
  });

  it('AT3: Nassaj waits for the held lock, re-reads, and adopts the rotated token without exchanging', async () => {
    const { owner, grantee } = grantPair(1 * HOUR);
    const lock = await acquireRefreshLock(claudeDir(owner), { waitMs: 0, pollMs: 10 });
    assert.ok(lock);
    const pending = runProfile(grantee);
    await new Promise((resolve) => setTimeout(resolve, 200));
    writeLogin(owner, 'at-cli', 'rt-cli', Date.now() + 8 * HOUR);
    await lock.release();
    const profile = await pending;
    assert.equal(profile.env.CLAUDE_CODE_OAUTH_TOKEN, 'at-cli');
    assert.equal(exchangeCalls.length, 0);
  });

  it('AT3: a lock never released falls back to copy (≥ 30 min) or to the grantee own credential', async () => {
    setGrantBearerDepsForTests({ lockWaitMs: 150 });
    const { owner, grantee } = grantPair(1 * HOUR);
    const lock = await acquireRefreshLock(claudeDir(owner), { waitMs: 0, pollMs: 10 });
    try {
      const copied = await runProfile(grantee);
      assert.equal(copied.env.CLAUDE_CODE_OAUTH_TOKEN, 'at-1');
      writeLogin(owner, 'at-1', 'rt-1', Date.now() + 10 * 60_000);
      const payload = await profileRefusal(grantee);
      assert.equal(payload.reason, 'grantor_not_linked');
    } finally {
      await lock?.release();
    }
    assert.equal(exchangeCalls.length, 0);
  });

  it('a failed refresh with too little life left falls back to the grantee own login (selectionLost)', async () => {
    const { grantee } = grantPair(10 * 60_000);
    writeLogin(grantee, 'own-at', 'own-rt', Date.now() + 7 * HOUR);
    exchangeImpl = async () => { throw new Error('upstream refused'); };
    const profile = await runProfile(grantee);
    assert.equal(profile.credential.grantedBy, null);
    assert.equal(profile.env.CLAUDE_CODE_OAUTH_TOKEN, undefined);
    assert.equal(profile.env.CLAUDE_CONFIG_DIR, claudeDir(grantee));
    assert.equal(resolveCredentialPrincipal(grantee, 'claude').selectionLost?.reason, 'grantor_not_linked');
  });

  it('AT4: an RT rotated during the exchange goes to the sidecar with a critical audit, never dropped', async () => {
    const { owner, grantee } = grantPair(1 * HOUR);
    exchangeImpl = async () => {
      writeLogin(owner, 'at-other', 'rt-other', Date.now() + 8 * HOUR);
      return { accessToken: 'at-2', refreshToken: 'rt-2', expiresAt: Date.now() + 8 * HOUR };
    };
    const profile = await runProfile(grantee);
    assert.equal(profile.env.CLAUDE_CODE_OAUTH_TOKEN, 'at-other');
    const sidecar = JSON.parse(fs.readFileSync(path.join(claudeDir(owner), '.credentials.nassaj-rotated.json'), 'utf8'));
    assert.equal(sidecar.claudeAiOauth.refreshToken, 'rt-2');
    const audit = getConnection().prepare(
      "SELECT user_id, metadata FROM audit_log WHERE action = 'claude_refresh_token_preserved' ORDER BY id DESC LIMIT 1",
    ).get() as { user_id: number; metadata: string };
    assert.equal(audit.user_id, owner);
    assert.ok(!audit.metadata.includes('rt-2'));
  });

  it('AT5 (ADR-269 G3): an unverified CLI still refreshes a grantor near expiry; the grantee keeps the grant', async () => {
    lockVerdict = { verified: false, fingerprint: '1:2:3:9', missing: ['.oauth_refresh.lock.owner'] };
    exchangeImpl = async () => ({ accessToken: 'at-2', refreshToken: 'rt-2', expiresAt: Date.now() + 8 * HOUR });
    const { owner, grantee } = grantPair(10 * 60_000);
    const profile = await runProfile(grantee);
    assert.equal(profile.env.CLAUDE_CODE_OAUTH_TOKEN, 'at-2');
    assert.deepEqual(exchangeCalls, ['rt-1']);
    assert.equal(JSON.parse(fs.readFileSync(credFile(owner), 'utf8')).claudeAiOauth.refreshToken, 'rt-2');
  });
});

describe('ADR-248 AT15 — one answer for an unobtainable bearer', () => {
  it('spawn principal, gate, warm check and usage sources agree on grantor_not_linked', () => {
    const { owner, grantee } = grantPair(-HOUR, null);
    const principal = resolveCredentialPrincipal(grantee, 'claude');
    assert.equal(principal.grantedBy, null);
    assert.deepEqual(principal.selectionLost, { ownerUserId: owner, reason: 'grantor_not_linked' });
    assert.deepEqual(claudeSelectionState(grantee).selectionLost, { ownerUserId: owner, reason: 'grantor_not_linked' });
    assert.equal(refusalOf(() => assertCredentialLinked({ actor: grantee, provider: 'claude' })).reason, 'grantor_not_linked');
    let ended = 0;
    registerWarmCredentialProcess({ userId: grantee, unit: 'claude', credentialId: `p${owner}-claude`, terminate: () => { ended += 1; } });
    terminateStaleWarmProcesses({ userId: grantee, unit: 'claude' });
    assert.equal(ended, 1);
  });

  it('switch off keeps the historical presence rule (an expired token still counts as linked)', () => {
    process.env.NASSAJ_CLAUDE_GRANT_OWN_DIR = '0';
    const { owner, grantee } = grantPair(-HOUR, null);
    assert.equal(resolveCredentialPrincipal(grantee, 'claude').grantedBy, owner);
  });
});

describe('ADR-248 margin guard (qa r2 B-1920)', () => {
  it('a margin not below lifetime − 1 h turns the switch off at boot', () => {
    process.env.NASSAJ_CLAUDE_GRANT_MIN_REMAINING_MS = String(7.5 * HOUR);
    assert.equal(enforceGrantMarginAtBoot().ok, false);
    assert.equal(claudeGrantOwnDirEnabled(), false);
    resetGrantMarginGuardForTests();
    process.env.NASSAJ_CLAUDE_GRANT_MIN_REMAINING_MS = String(5 * HOUR);
    assert.equal(enforceGrantMarginAtBoot().ok, true);
    assert.equal(claudeGrantOwnDirEnabled(), true);
  });
});

describe('ADR-248 qa r1 M5 — a tree under migration takes no Claude spawn', () => {
  it('resolveProviderEnv refuses while the migration lease is held, and runs once it is gone', () => {
    const me = member().id;
    resolveProviderEnv(me, 'claude');
    const lease = path.join(claudeDir(me), '.nassaj-migration.lease');
    fs.mkdirSync(lease);
    assert.throws(() => resolveProviderEnv(me, 'claude'), (error: { code?: string }) => error.code === 'CLAUDE_TREE_MIGRATING');
    fs.rmSync(lease, { recursive: true });
    assert.equal(resolveProviderEnv(me, 'claude').CLAUDE_CONFIG_DIR, claudeDir(me));
  });
});
