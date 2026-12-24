/**
 * ADR-248 S2 (T-2159 m4) — every Claude spawn site matches its row in the Decision 6
 * table, warm grant processes end before their token does, and a grant turn refused
 * for its credential relaunches once.
 *
 * In the owner's terms:
 *   • AT9: only the official turn (and fork) carries the grantor's token; the
 *     parity/hook env, the built-in commands probe, the MCP file and a vendor-engine
 *     turn never do; the catalog probe gets a copy and never refreshes;
 *   • the agent settings status says "linked through <owner>" instead of a false
 *     "not linked" when the member runs on a grant;
 *   • AT6/AT7: the grantee's Claude home and projects root do not move when the
 *     grant changes, so a session resumes and is indexed once;
 *   • AT8/AT12: a revoked grant, or a token within 10 minutes of expiry, ends the
 *     warm process; a token below the margin ends it at the next turn admission;
 *   • AT10: a 401 relaunches once with resume and an Arabic notice; a second stops.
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

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'nassaj-adr244-s2-'));
process.env.DATABASE_PATH = path.join(sandbox, 'test-db.sqlite');
process.env.NASSAJ_PROVIDER_SECRETS_KEY = crypto.randomBytes(32).toString('base64');

const { initializeDatabase, closeConnection, credentialGrantsDb, userDb } = await import('@/modules/database/index.js');
const { claudeSpawnEnvFor } = await import('@/services/isolation/claude-spawn-env.js');
const { resolveProviderEnv } = await import('@/services/isolation/resolve-provider-env.js');
const { resolveCredentialPrincipal } = await import('@/services/isolation/credential-principal.js');
const { resolveClaudeRunProfileOrThrow } = await import('@/services/isolation/resolve-claude-run-profile.js');
const { userConfigDir } = await import('@/services/isolation/provision-user-dirs.js');
const { setProviderKey } = await import('@/services/isolation/provider-secrets-store.js');
const { resetGrantMarginGuardForTests, GRANT_EXPIRY_LEAD_MS, noteObservedTokenLifetime } = await import(
  '@/services/isolation/claude-grant-own-dir.js'
);
const {
  WARM_PRINCIPAL_CHANGED, registerWarmCredentialProcess,
  resetWarmCredentialProcessesForTests, terminateStaleWarmProcesses,
} = await import('@/services/isolation/warm-credential-processes.js');
const {
  GRANT_RELAUNCH_NOTICE_AR, GRANT_STOP_NOTICE_AR, applyGrantRelaunch, isGrantAuthRejection,
} = await import('@/services/isolation/claude-grant-relaunch.js');
const {
  activeClaudeGrantStatus, obtainGrantorBearer, primeGrantBearerCliVersion, resetGrantBearerStateForTests,
  setGrantBearerDepsForTests,
} = await import('@/modules/providers/services/claude-grant-bearer.service.js');
const { claudeCatalogProbeEnv } = await import('@/modules/providers/list/claude/claude-catalog.client.js');
const { withActiveClaudeGrant } = await import('@/modules/providers/list/claude/claude-auth.provider.js');
const { resolveClaudeHomeForUser } = await import('@/modules/providers/list/claude/claude-home.js');
const { claudeProjectRoots } = await import('@/modules/providers/list/claude/claude-transcript-path.js');

await initializeDatabase();

after(() => {
  closeConnection();
  fs.rmSync(sandbox, { recursive: true, force: true });
});

const HOUR = 3_600_000;
const BEARER_NAMES = ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY'];
let seq = 0;
const member = () => userDb.createUser(`adr244s2-${(seq += 1)}`, 'hash', 'user');
let exchangeCalls = 0;

beforeEach(async () => {
  process.env.NASSAJ_CLAUDE_GRANT_OWN_DIR = '1';
  resetGrantMarginGuardForTests();
  resetGrantBearerStateForTests();
  resetWarmCredentialProcessesForTests();
  exchangeCalls = 0;
  setGrantBearerDepsForTests({
    lockProtocol: async () => ({ verified: true, fingerprint: '1:2:3:4', missing: [] }),
    exchange: async () => {
      exchangeCalls += 1;
      return { accessToken: 'at-new', refreshToken: 'rt-new', expiresAt: Date.now() + 8 * HOUR };
    },
    lockWaitMs: 1_000,
    pollMs: 20,
  });
  await primeGrantBearerCliVersion();
});

afterEach(() => { delete process.env.NASSAJ_CLAUDE_GRANT_OWN_DIR; });

const claudeDir = (id: number) => userConfigDir(id, '.claude');

function writeLogin(id: number, at: string, life: number): void {
  fs.mkdirSync(claudeDir(id), { recursive: true });
  fs.writeFileSync(path.join(claudeDir(id), '.credentials.json'),
    JSON.stringify({ claudeAiOauth: { accessToken: at, refreshToken: `rt-${at}`, expiresAt: Date.now() + life } }));
}

function grantPair(life = 7 * HOUR) {
  const owner = member();
  const grantee = member();
  writeLogin(owner.id, 'at-owner', life);
  credentialGrantsDb.grant(owner.id, grantee.id, 'claude');
  return { owner: owner.id, grantee: grantee.id, ownerName: owner.username as string };
}

const noBearer = (env: NodeJS.ProcessEnv) => BEARER_NAMES.every((name) => env[name] === undefined);

describe('ADR-248 AT9 — every spawn site matches its row', () => {
  it('parity/hook env and the built-in probe env: own dir, no bearer', () => {
    const { grantee } = grantPair();
    const parity = claudeSpawnEnvFor(grantee, process.env);
    assert.equal(parity.CLAUDE_CONFIG_DIR, claudeDir(grantee));
    assert.ok(noBearer(parity));
    const probe = resolveProviderEnv(grantee, 'claude', { ...process.env });
    assert.equal(probe.CLAUDE_CONFIG_DIR, claudeDir(grantee));
    assert.ok(noBearer(probe));
  });

  it('a vendor-engine turn never receives the grantor bearer', async () => {
    const { grantee } = grantPair();
    setProviderKey(grantee, 'glm', 'sk-glm-own');
    const profile = await resolveClaudeRunProfileOrThrow({ userId: grantee, clientEngine: 'glm', cwd: sandbox });
    assert.notEqual(profile.env.CLAUDE_CODE_OAUTH_TOKEN, 'at-owner');
    assert.ok(!Object.values(profile.env).includes('at-owner'));
  });

  it('the catalog probe gets a copy of the bearer and never refreshes', async () => {
    const { grantee } = grantPair(1 * HOUR);
    const env = await claudeCatalogProbeEnv(grantee);
    assert.equal(env.CLAUDE_CONFIG_DIR, claudeDir(grantee));
    assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, 'at-owner');
    assert.equal(exchangeCalls, 0);
  });

  it('qa r1 M3: a copy-only probe with a too-short token never marks the grantor unavailable', async () => {
    const { owner, grantee } = grantPair(10 * 60_000);
    const env = await claudeCatalogProbeEnv(grantee);
    assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, undefined, 'nothing copied below the floor');
    assert.equal(exchangeCalls, 0);
    assert.equal(resolveCredentialPrincipal(grantee, 'claude').grantedBy, owner, 'the turn may still refresh it');
  });

  it('switch off: the catalog probe runs in the grantor tree with no injected bearer', async () => {
    process.env.NASSAJ_CLAUDE_GRANT_OWN_DIR = '0';
    const { owner, grantee } = grantPair();
    const env = await claudeCatalogProbeEnv(grantee);
    assert.equal(env.CLAUDE_CONFIG_DIR, claudeDir(owner));
    assert.ok(noBearer(env));
  });

  it('agent status says "linked through <owner>" when the member is unlinked but the grant works', () => {
    const { owner, grantee, ownerName } = grantPair();
    const grant = activeClaudeGrantStatus(grantee);
    assert.deepEqual(grant, { ownerUserId: owner, ownerUsername: ownerName, linked: true });
    const own = { installed: true, provider: 'claude' as const, authenticated: false, email: null, method: null, error: 'Not linked' };
    const merged = withActiveClaudeGrant(own, grant);
    assert.equal(merged.authenticated, true);
    assert.equal(merged.method, 'credential_grant');
    assert.equal(merged.error, undefined);
    assert.equal(withActiveClaudeGrant(own, null), own);
  });
});

describe('ADR-248 AT6/AT7 — home and projects root do not move with the grant', () => {
  it('own → grant → revoke → grant from another member: the same home and projects root', () => {
    const grantee = member().id;
    const homes = [resolveClaudeHomeForUser(grantee)];
    const first = member().id;
    writeLogin(first, 'at-a', 7 * HOUR);
    credentialGrantsDb.grant(first, grantee, 'claude');
    homes.push(resolveClaudeHomeForUser(grantee));
    credentialGrantsDb.revoke(first, grantee, 'claude');
    homes.push(resolveClaudeHomeForUser(grantee));
    const second = member().id;
    writeLogin(second, 'at-b', 7 * HOUR);
    credentialGrantsDb.grant(second, grantee, 'claude');
    homes.push(resolveClaudeHomeForUser(grantee));
    assert.deepEqual(new Set(homes), new Set([claudeDir(grantee)]));
    const roots = claudeProjectRoots(grantee);
    assert.ok(roots.includes(path.join(claudeDir(grantee), 'projects')));
    assert.ok(!roots.includes(path.join(claudeDir(second), 'projects')));
  });
});

describe('ADR-248 AT8/AT12 — warm grant processes (qa r1 H1: never cut a turn)', () => {
  it('AT12: the expiry timer asks the process to expire; it never terminates it', async () => {
    const calls: string[] = [];
    registerWarmCredentialProcess({
      userId: 1, unit: 'claude', principalId: 2, sessionKey: 's-1', expiresAt: Date.now() + GRANT_EXPIRY_LEAD_MS + 80,
      expire: () => { calls.push('expire'); }, terminate: (reason: string) => { calls.push(`terminate:${reason}`); },
    });
    await new Promise((resolve) => setTimeout(resolve, 250));
    assert.deepEqual(calls, ['expire']);
  });

  it('admission expires only the process serving the admitted session, at the effective margin', () => {
    const { owner, grantee } = grantPair();
    const calls: string[] = [];
    const entry = (sessionKey: string, life: number) => registerWarmCredentialProcess({
      userId: grantee, unit: 'claude', credentialId: `p${owner}-claude`, sessionKey, expiresAt: Date.now() + life,
      expire: () => { calls.push(`expire:${sessionKey}`); }, terminate: (reason: string) => { calls.push(`terminate:${reason}`); },
    });
    entry('s-a', 4 * HOUR);
    entry('s-b', 4 * HOUR);
    entry('s-c', 7 * HOUR);
    terminateStaleWarmProcesses({ userId: grantee, unit: 'claude', sessionId: 's-a' });
    terminateStaleWarmProcesses({ userId: grantee, unit: 'claude', sessionId: 's-c' });
    assert.deepEqual(calls, ['expire:s-a'], 'another session of the same member is never touched');
  });

  it('the admission check uses the margin clamped by an observed short token lifetime', () => {
    const { owner, grantee } = grantPair();
    noteObservedTokenLifetime(3 * HOUR); // margin = min(5 h, 3 h − 1 h) = 2 h
    const calls: string[] = [];
    registerWarmCredentialProcess({ userId: grantee, unit: 'claude', credentialId: `p${owner}-claude`, sessionKey: () => 's-x',
      expiresAt: Date.now() + 2.5 * HOUR, expire: () => { calls.push('expire'); }, terminate: () => { calls.push('terminate'); } });
    terminateStaleWarmProcesses({ userId: grantee, unit: 'claude', sessionId: 's-x' });
    assert.deepEqual(calls, []);
  });

  it('AT8: a revoked grant ends the warm process at the next admission', () => {
    const { owner, grantee } = grantPair();
    const reasons: string[] = [];
    registerWarmCredentialProcess({ userId: grantee, unit: 'claude', credentialId: `p${owner}-claude`, expiresAt: Date.now() + 7 * HOUR,
      terminate: (reason: string) => { reasons.push(reason); } });
    credentialGrantsDb.revoke(owner, grantee, 'claude');
    terminateStaleWarmProcesses({ userId: grantee, unit: 'claude' });
    assert.deepEqual(reasons, [WARM_PRINCIPAL_CHANGED]);
  });
});

describe('ADR-248 AT10 — a 401 on a grant turn', () => {
  it('recognizes the refusal in both SDK shapes', () => {
    assert.equal(isGrantAuthRejection({ type: 'result', api_error_status: 401 }), true);
    assert.equal(isGrantAuthRejection({ type: 'assistant', error: 'authentication_failed' }), true);
    assert.equal(isGrantAuthRejection({ type: 'result', api_error_status: 429 }), false);
  });

  it('exactly one relaunch with resume and the Arabic notice', async () => {
    const notices: string[] = [];
    const relaunched: string[] = [];
    await applyGrantRelaunch({ grantAuthExpired: true, sessionId: 's-1' }, {
      relaunch: async (sid: string, started: () => void) => { relaunched.push(sid); started(); return { ok: true }; },
      notify: (_code: string, text: string) => { notices.push(text); },
    });
    assert.deepEqual(relaunched, ['s-1']);
    assert.deepEqual(notices, [GRANT_RELAUNCH_NOTICE_AR]);
  });

  it('a second 401 stops with the second notice', async () => {
    const notices: string[] = [];
    let runs = 0;
    await applyGrantRelaunch({ grantAuthExpired: true, sessionId: 's-2' }, {
      relaunch: async (_sid: string, started: () => void) => { runs += 1; started(); return { grantAuthExpired: true, sessionId: 's-2' }; },
      notify: (_code: string, text: string) => { notices.push(text); },
    });
    assert.equal(runs, 1);
    assert.deepEqual(notices, [GRANT_RELAUNCH_NOTICE_AR, GRANT_STOP_NOTICE_AR]);
  });

  it('a session busy with a new run is left alone (no stop notice)', async () => {
    const notices: string[] = [];
    await applyGrantRelaunch({ grantAuthExpired: true, sessionId: 's-3' }, {
      relaunch: async () => ({ skipped: true }),
      notify: (_code: string, text: string) => { notices.push(text); },
    });
    assert.deepEqual(notices, [], 'no notice: the relaunch never started');
  });

  it('the relaunch forces a refresh even when the clock says the token has life left', async () => {
    const { owner } = grantPair(7 * HOUR);
    const bearer = await obtainGrantorBearer(owner, { refresh: 'force' });
    assert.equal(exchangeCalls, 1);
    assert.equal(bearer?.env.CLAUDE_CODE_OAUTH_TOKEN, 'at-new');
  });
});
