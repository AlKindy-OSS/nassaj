/**
 * ADR-248 qa round 1 H2 — the two spawn sites the Decision 6 table missed.
 *
 * In the owner's terms:
 *   • a background workflow task (`claude -p` in a systemd unit) cannot carry the
 *     grantor's bearer without exposing it in the unit's environment, so with the
 *     switch on it runs on the member's OWN credential only: a member on a grant is
 *     refused, in Arabic, before any intent is written or any grant use recorded;
 *   • a supervisor role (turn-supervisor Claude SDK adapter) runs like a turn: own
 *     config dir plus the grant bearer, obtained after the gate;
 *   • switch off keeps today's behavior on both.
 * Runner: node:test. Sandboxed $HOME + throwaway DB before any import.
 */
import '@/shared/__tests__/sandbox-home.js';

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, beforeEach, describe, it } from 'node:test';

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'nassaj-adr244-h2-'));
process.env.DATABASE_PATH = path.join(sandbox, 'test-db.sqlite');
process.env.NASSAJ_PROVIDER_SECRETS_KEY = crypto.randomBytes(32).toString('base64');

const { initializeDatabase, closeConnection, credentialGrantsDb, userDb } = await import('@/modules/database/index.js');
const { userConfigDir } = await import('@/services/isolation/provision-user-dirs.js');
const { resetGrantMarginGuardForTests } = await import('@/services/isolation/claude-grant-own-dir.js');
const { assertNoClaudeGrantForBackgroundTask, resolveClaudeModelRunEnvWithGrant } = await import(
  '@/services/isolation/claude-grant-spawn.js'
);
const { primeGrantBearerCliVersion, resetGrantBearerStateForTests, setGrantBearerDepsForTests } = await import(
  './claude-grant-bearer.service.js'
);

await initializeDatabase();

after(() => {
  closeConnection();
  fs.rmSync(sandbox, { recursive: true, force: true });
});

const HOUR = 3_600_000;
let seq = 0;
const member = () => userDb.createUser(`adr244h2-${(seq += 1)}`, 'hash', 'user');
const claudeDir = (id: number) => userConfigDir(id, '.claude');

beforeEach(async () => {
  process.env.NASSAJ_CLAUDE_GRANT_OWN_DIR = '1';
  resetGrantMarginGuardForTests();
  resetGrantBearerStateForTests();
  setGrantBearerDepsForTests({ lockProtocol: async () => ({ verified: true, fingerprint: '1:2:3:4', missing: [] }), exchange: async () => { throw new Error('no exchange'); } });
  await primeGrantBearerCliVersion();
});

afterEach(() => { delete process.env.NASSAJ_CLAUDE_GRANT_OWN_DIR; });

function grantPair() {
  const owner = member().id;
  const grantee = member().id;
  fs.mkdirSync(claudeDir(owner), { recursive: true });
  fs.writeFileSync(path.join(claudeDir(owner), '.credentials.json'),
    JSON.stringify({ claudeAiOauth: { accessToken: 'at-owner', refreshToken: 'rt-owner', expiresAt: Date.now() + 7 * HOUR } }));
  credentialGrantsDb.grant(owner, grantee, 'claude');
  return { owner, grantee };
}

const source = (rel: string) => fs.readFileSync(path.resolve(rel), 'utf8');

describe('ADR-248 H2 — background workflow tasks', () => {
  it('a member on a grant is refused, in Arabic; their own credential is not', () => {
    const { owner, grantee } = grantPair();
    assert.throws(() => assertNoClaudeGrantForBackgroundTask(grantee),
      (error: { code?: string; details?: { messageAr?: string } }) =>
        error.code === 'CLAUDE_GRANT_BACKGROUND_UNSUPPORTED' && /اعتمادك/.test(error.details?.messageAr ?? ''));
    assert.doesNotThrow(() => assertNoClaudeGrantForBackgroundTask(owner));
  });

  it('switch off: nothing changes', () => {
    process.env.NASSAJ_CLAUDE_GRANT_OWN_DIR = '0';
    const { grantee } = grantPair();
    assert.doesNotThrow(() => assertNoClaudeGrantForBackgroundTask(grantee));
  });

  it('the launch route refuses before admission (no grant use recorded), and the supervisor cycle refuses too', () => {
    const route = source('server/modules/workflow-supervisor/launch.route.ts');
    const refuse = route.indexOf('assertNoClaudeGrantForBackgroundTask(userId)');
    assert.ok(refuse > 0 && refuse < route.indexOf('admitCredentialTurn('));
    // ADR-273 M5: the cycle's env resolver checks the credential the task stored.
    assert.ok(source('server/modules/workflow-supervisor/background-env.ts')
      .includes('assertNoClaudeGrantForBackgroundTask(userId, { requestedCredentialId })'));
  });
});

describe('ADR-248 H2 — supervisor role (Claude SDK adapter)', () => {
  it('own config dir plus the grant bearer, never the refresh token', async () => {
    const { grantee } = grantPair();
    const env = await resolveClaudeModelRunEnvWithGrant(grantee, { ...process.env }, 'agent');
    assert.equal(env.CLAUDE_CONFIG_DIR, claudeDir(grantee));
    assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, 'at-owner');
    assert.ok(!Object.values(env).includes('rt-owner'));
    assert.ok(source('server/modules/turn-supervisor/adapters/claude-sdk-adapter.ts').includes('resolveClaudeModelRunEnvWithGrant('));
  });

  it('switch off: the grantor tree, no injected bearer (historical)', async () => {
    process.env.NASSAJ_CLAUDE_GRANT_OWN_DIR = '0';
    const { owner, grantee } = grantPair();
    const env = await resolveClaudeModelRunEnvWithGrant(grantee, { ...process.env }, 'agent');
    assert.equal(env.CLAUDE_CONFIG_DIR, claudeDir(owner));
    assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, undefined);
  });
});
