/**
 * ADR-248 S3 (T-2159 m4) — the grantee's own credential, F9, consent and logs.
 *
 * In the owner's terms:
 *   • Decision 8 / AT17: a grantee whose OWN Claude settings hold a key or token
 *     (ANTHROPIC_AUTH_TOKEN, ANTHROPIC_API_KEY, CLAUDE_CODE_OAUTH_TOKEN) or an
 *     apiKeyHelper runs on that, because the CLI prefers it over the injected
 *     bearer. Nassaj says so: the principal is the grantee, with
 *     `selectionLost: own_settings_credential`, and no grantor bearer is sent;
 *   • Decision 9 / AT13: when the grantee has their own valid /login, the spawn
 *     logs `grant_bearer_f9_possible` (ids only) and never touches the grantor file;
 *   • AT16: a sentinel token is never found in server logs, audit_log, the DB or
 *     an error payload after grant turns, a refresh, a fallback and a refusal.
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

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'nassaj-adr244-s3-'));
process.env.DATABASE_PATH = path.join(sandbox, 'test-db.sqlite');
process.env.NASSAJ_PROVIDER_SECRETS_KEY = crypto.randomBytes(32).toString('base64');

const { initializeDatabase, closeConnection, credentialGrantsDb, userDb, getConnection } = await import(
  '@/modules/database/index.js'
);
const { CLAUDE_SETTINGS_KEYS, assertCredentialLinked, credentialNotLinkedPayload } = await import(
  '@/services/isolation/credential-gate.js'
);
const { GRANTEE_OVERRIDE_KEYS } = await import('@/services/isolation/claude-grant-bearer.js');
const { resolveCredentialPrincipal } = await import('@/services/isolation/credential-principal.js');
const { resolveClaudeRunProfileOrThrow } = await import('@/services/isolation/resolve-claude-run-profile.js');
const { userConfigDir } = await import('@/services/isolation/provision-user-dirs.js');
const { resetGrantMarginGuardForTests } = await import('@/services/isolation/claude-grant-own-dir.js');
const { primeGrantBearerCliVersion, resetGrantBearerStateForTests, setGrantBearerDepsForTests } = await import(
  './claude-grant-bearer.service.js'
);
const { claudeSelectionState } = await import('./claude-usage-sources.js');

await initializeDatabase();

after(() => {
  closeConnection();
  fs.rmSync(sandbox, { recursive: true, force: true });
});

const HOUR = 3_600_000;
let seq = 0;
const member = () => userDb.createUser(`adr244s3-${(seq += 1)}`, 'hash', 'user');
let exchangeImpl: (rt: string) => Promise<{ accessToken: string; refreshToken: string; expiresAt: number }>;

beforeEach(async () => {
  process.env.NASSAJ_CLAUDE_GRANT_OWN_DIR = '1';
  resetGrantMarginGuardForTests();
  resetGrantBearerStateForTests();
  exchangeImpl = async () => { throw new Error('no exchange expected'); };
  setGrantBearerDepsForTests({
    lockProtocol: async () => ({ verified: true, fingerprint: '1:2:3:4', missing: [] }),
    exchange: (rt: string) => exchangeImpl(rt),
    lockWaitMs: 150,
    pollMs: 20,
  });
  await primeGrantBearerCliVersion();
});

afterEach(() => { delete process.env.NASSAJ_CLAUDE_GRANT_OWN_DIR; });

const claudeDir = (id: number) => userConfigDir(id, '.claude');

function writeLogin(id: number, at: string, rt: string, life: number): void {
  fs.mkdirSync(claudeDir(id), { recursive: true });
  fs.writeFileSync(path.join(claudeDir(id), '.credentials.json'),
    JSON.stringify({ claudeAiOauth: { accessToken: at, refreshToken: rt, expiresAt: Date.now() + life } }));
}

function writeSettings(id: number, settings: Record<string, unknown>): void {
  fs.mkdirSync(claudeDir(id), { recursive: true });
  fs.writeFileSync(path.join(claudeDir(id), 'settings.json'), JSON.stringify(settings));
}

function grantPair(at = 'at-owner', rt = 'rt-owner', life = 7 * HOUR) {
  const owner = member().id;
  const grantee = member().id;
  writeLogin(owner, at, rt, life);
  credentialGrantsDb.grant(owner, grantee, 'claude');
  return { owner, grantee };
}

/** Runs `fn` with console output captured (and still silenced). */
async function captureConsole<T>(fn: () => Promise<T>): Promise<{ result: T | null; lines: string[]; error: unknown }> {
  const lines: string[] = [];
  const saved = { log: console.log, warn: console.warn, error: console.error, info: console.info };
  const sink = (...args: unknown[]) => { lines.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')); };
  Object.assign(console, { log: sink, warn: sink, error: sink, info: sink });
  try {
    return { result: await fn(), lines, error: null };
  } catch (error) {
    return { result: null, lines, error };
  } finally {
    Object.assign(console, saved);
  }
}

describe('ADR-248 Decision 8 — the grantee own settings credential wins', () => {
  it('the detection set is CLAUDE_SETTINGS_KEYS plus apiKeyHelper (AT17)', () => {
    assert.deepEqual([...GRANTEE_OVERRIDE_KEYS].sort(), [...CLAUDE_SETTINGS_KEYS, 'apiKeyHelper'].sort());
  });

  for (const key of [...CLAUDE_SETTINGS_KEYS, 'apiKeyHelper']) {
    it(`${key} in the grantee settings: own principal, own_settings_credential, no bearer`, async () => {
      const { owner, grantee } = grantPair();
      writeSettings(grantee, key === 'apiKeyHelper' ? { apiKeyHelper: '/bin/echo k' } : { env: { [key]: 'own-key' } });
      const lost = { ownerUserId: owner, reason: 'own_settings_credential' };
      const principal = resolveCredentialPrincipal(grantee, 'claude');
      assert.equal(principal.grantedBy, null);
      assert.deepEqual(principal.selectionLost, lost);
      assert.deepEqual(claudeSelectionState(grantee).selectionLost, lost);
      assert.equal(assertCredentialLinked({ actor: grantee, provider: 'claude' }).grantedBy, null);
      const profile = await resolveClaudeRunProfileOrThrow({ userId: grantee, cwd: sandbox });
      assert.ok(!Object.values(profile.env).includes('at-owner'));
    });
  }

  it('switch off: the grantee own settings are not read (historical grantor tree)', () => {
    process.env.NASSAJ_CLAUDE_GRANT_OWN_DIR = '0';
    const { owner, grantee } = grantPair();
    writeSettings(grantee, { env: { ANTHROPIC_API_KEY: 'own-key' } });
    assert.equal(resolveCredentialPrincipal(grantee, 'claude').grantedBy, owner);
  });
});

describe('ADR-248 Decision 9 — F9 precondition (AT13)', () => {
  it('logs grant_bearer_f9_possible when the grantee has a valid own /login; the grantor file is untouched', async () => {
    const { owner, grantee } = grantPair();
    writeLogin(grantee, 'own-at', 'own-rt', 6 * HOUR);
    const before = fs.readFileSync(path.join(claudeDir(owner), '.credentials.json'), 'utf8');
    const { result, lines } = await captureConsole(() => resolveClaudeRunProfileOrThrow({ userId: grantee, cwd: sandbox }));
    assert.equal(result?.env.CLAUDE_CODE_OAUTH_TOKEN, 'at-owner');
    const f9 = lines.filter((line) => line.includes('grant_bearer_f9_possible'));
    assert.equal(f9.length, 1);
    assert.ok(f9[0].includes(`"granteeUserId":${grantee}`));
    assert.equal(fs.readFileSync(path.join(claudeDir(owner), '.credentials.json'), 'utf8'), before);
  });

  it('no F9 line when the grantee has no own login', async () => {
    const { grantee } = grantPair();
    const { lines } = await captureConsole(() => resolveClaudeRunProfileOrThrow({ userId: grantee, cwd: sandbox }));
    assert.equal(lines.filter((line) => line.includes('grant_bearer_f9_possible')).length, 0);
  });
});

describe('ADR-248 AT16 — bearer-free logs', () => {
  it('no sentinel token in logs, audit_log, the DB or error payloads', async () => {
    const SENT_AT = `SENTINEL-AT-${crypto.randomUUID()}`;
    const SENT_RT = `SENTINEL-RT-${crypto.randomUUID()}`;
    const SENT_AT2 = `SENTINEL-AT2-${crypto.randomUUID()}`;
    const SENT_RT2 = `SENTINEL-RT2-${crypto.randomUUID()}`;
    const sentinels = [SENT_AT, SENT_RT, SENT_AT2, SENT_RT2];
    const { owner, grantee } = grantPair(SENT_AT, SENT_RT, 1 * HOUR);
    writeLogin(grantee, 'own-at', 'own-rt', 6 * HOUR);
    const texts: string[] = [];
    // 1. refresh that rotates under Nassaj (sidecar + critical audit)
    exchangeImpl = async () => {
      writeLogin(owner, SENT_AT, `${SENT_RT}-other`, 1 * HOUR);
      return { accessToken: SENT_AT2, refreshToken: SENT_RT2, expiresAt: Date.now() + 8 * HOUR };
    };
    texts.push(...(await captureConsole(() => resolveClaudeRunProfileOrThrow({ userId: grantee, cwd: sandbox }))).lines);
    // 2. a failed exchange with too little life left, then the fallback and a refusal
    writeLogin(owner, SENT_AT, SENT_RT, 10 * 60_000);
    fs.rmSync(path.join(claudeDir(grantee), '.credentials.json'));
    resetGrantBearerStateForTests();
    setGrantBearerDepsForTests({ lockProtocol: async () => ({ verified: true, fingerprint: '1:2:3:4', missing: [] }), exchange: async () => { throw new Error(`refused ${SENT_RT}`); } });
    await primeGrantBearerCliVersion();
    const refused = await captureConsole(() => resolveClaudeRunProfileOrThrow({ userId: grantee, cwd: sandbox }));
    texts.push(...refused.lines, JSON.stringify(credentialNotLinkedPayload(refused.error)), String((refused.error as Error)?.message));
    // 3. every DB table, every text column
    const db = getConnection();
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>;
    for (const { name } of tables) {
      for (const row of db.prepare(`SELECT * FROM "${name}"`).all()) texts.push(JSON.stringify(row));
    }
    const haystack = texts.join('\n');
    assert.ok(haystack.includes('claude_refresh_token_preserved'), 'the audit row exists');
    for (const sentinel of sentinels) assert.ok(!haystack.includes(sentinel), `leaked ${sentinel.slice(0, 12)}`);
  });
});
