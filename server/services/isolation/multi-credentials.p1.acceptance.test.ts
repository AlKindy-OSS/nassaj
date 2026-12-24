/**
 * ADR-273 P1 acceptance, in the owner's terms:
 *
 *   (1) «بعد الترقية كل عضو يعمل على الاعتماد نفسه، والمشاركات والاختيارات كما هي»، ومنها منحة
 *       اشتراك Claude: المستفيد يبقى يعمل في شجرة المانح والمفتاح NASSAJ_CLAUDE_GRANT_OWN_DIR مطفأ
 *       (H-R2-1)، ومنحة Codex، واستعلام Codex الجانبي على بيت المحادثة (H-R2-2).
 *   (2) C2: «أشغّل الميزة، أطفئها، ألغي مشاركة، أشغّلها: المشاركة الملغاة لا تعود»، مرة بالنسخة
 *       نفسها ومرة بكتابة مباشرة في الجدول القديم.
 *
 * Drives the REAL repositories, boot migration, gate and env builders in a sandboxed HOME with a
 * throwaway DB (os.tmpdir(), run with TMPDIR=/var/tmp). Runner: node:test.
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'nassaj-adr273-p1-'));
const ORIGINAL = { HOME: process.env.HOME, DB: process.env.DATABASE_PATH, FLAG: process.env.NASSAJ_MULTI_CREDENTIALS,
  CODEX: process.env.CODEX_PATH };
const sandboxHome = path.join(sandbox, 'home');
fs.mkdirSync(sandboxHome, { recursive: true });
process.env.HOME = sandboxHome;
process.env.DATABASE_PATH = path.join(sandbox, 'test-db.sqlite');
process.env.NASSAJ_PROVIDER_SECRETS_KEY = crypto.randomBytes(32).toString('base64');
delete process.env.NASSAJ_CLAUDE_GRANT_OWN_DIR;
delete process.env.NASSAJ_MULTI_CREDENTIALS;

const {
  initializeDatabase, closeConnection, userDb, getConnection, credentialGrantsDb, credentialRegistryDb,
} = await import('@/modules/database/index.js');
// eslint-disable-next-line boundaries/dependencies -- the boot migration steps are the unit under test.
const { migrateProviderCredentialSelections, migrateCredentialRegistry } = await import('@/modules/database/migrations.js');
const { userConfigDir } = await import('@/services/isolation/provision-user-dirs.js');
const { admitCredentialTurn, resolveModelRunEnv } = await import('@/services/isolation/credential-gate.js');
const { resolveCredentialChoice } = await import('@/services/isolation/credential-choice.js');
const { claudeSpawnEnvFor } = await import('@/services/isolation/claude-spawn-env.js');
const { resolveClaudeModelRunEnvWithGrant } = await import('@/services/isolation/claude-grant-spawn.js');
const { multiCredentialsEnabled } = await import('@/services/isolation/multi-credentials-flag.js');
// eslint-disable-next-line boundaries/no-unknown -- the real Codex side query (H-R2-2 PIN).
const { spawnCodexSideQuery, callCodexAppServer, startCodexCompaction } = await import('@/services/codex-app-server.js');
// eslint-disable-next-line boundaries/dependencies -- the fork's Codex decision is the unit under test.
const { codexSessionCredential } = await import('@/modules/providers/list/codex/codex-home.js');
const { resolveClaudeRunProfileOrThrow } = await import('@/services/isolation/resolve-claude-run-profile.js');
const { acceptFixtureRuntimeCompat, createCodexMachineFixture } = await import('@/shared/tests/codex-release-fixture.js');

// T-1872: the side query spawns the machine Codex release, here a fixture inside the sandbox.
process.env.CODEX_PATH = createCodexMachineFixture(path.join(sandbox, 'codex-machine')).launcher;
await acceptFixtureRuntimeCompat();

await initializeDatabase();

const member = (name: string): number => Number(userDb.createUser(name, 'hash', 'user').id);
const grantor = member('grantor-a');
const claudeGrantee = member('claude-grantee-b');
const codexGrantee = member('codex-grantee-c');
const declinedGrantee = member('declined-grantee-d');
const loner = member('loner-e');

function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value));
}
const linkClaude = (id: number) => writeJson(path.join(userConfigDir(id, '.claude'), '.credentials.json'),
  { claudeAiOauth: { accessToken: `at-${id}`, refreshToken: `rt-${id}`, expiresAt: Date.now() + 3_600_000 } });
const linkCodex = (id: number) => writeJson(path.join(userConfigDir(id, '.codex'), 'auth.json'),
  { tokens: { access_token: `cx-${id}`, refresh_token: `cr-${id}`, id_token: 'x' } });
const linkAgy = (id: number) => writeJson(path.join(userConfigDir(id, '.gemini'), 'antigravity-cli', 'antigravity-oauth-token'),
  { token: { access_token: `ag-${id}`, refresh_token: `ar-${id}` } });

linkClaude(grantor); linkCodex(grantor); linkAgy(grantor);
linkClaude(declinedGrantee); linkCodex(loner);

/** The rows an OLDER binary wrote: legacy tables only, no registry rows for them yet. */
function writeLegacyRows(): void {
  const db = getConnection();
  const grant = db.prepare(`INSERT INTO provider_credential_grants
    (owner_user_id, grantee_user_id, provider, created_at, declined_at) VALUES (?, ?, ?, ?, ?)`);
  grant.run(grantor, claudeGrantee, 'claude', '2026-11-01 00:00:00', null);
  grant.run(grantor, codexGrantee, 'codex', '2026-11-02 00:00:00', null);
  grant.run(grantor, claudeGrantee, 'gemini', '2026-11-03 00:00:00', null);
  grant.run(grantor, declinedGrantee, 'claude', '2026-11-04 00:00:00', '2026-11-05 00:00:00');
  // L4: a qwen row from before T-1906 is never copied.
  grant.run(grantor, loner, 'qwen', '2026-11-06 00:00:00', null);
}

/** One boot's database steps for this feature: the legacy backfill, then the registry reconcile. */
function boot(): void {
  const db = getConnection();
  migrateProviderCredentialSelections(db);
  migrateCredentialRegistry(db);
}

const flag = (on: boolean) => {
  if (on) process.env.NASSAJ_MULTI_CREDENTIALS = '1';
  else delete process.env.NASSAJ_MULTI_CREDENTIALS;
};

after(() => {
  closeConnection();
  for (const [key, value] of [['HOME', ORIGINAL.HOME], ['DATABASE_PATH', ORIGINAL.DB], ['NASSAJ_MULTI_CREDENTIALS', ORIGINAL.FLAG],
    ['CODEX_PATH', ORIGINAL.CODEX]]) {
    if (value === undefined) delete process.env[key as string];
    else process.env[key as string] = value;
  }
  fs.rmSync(sandbox, { recursive: true, force: true });
});

/** Who each member runs on TODAY (the legacy resolver's answer, fixed by the seeded rows). */
const EXPECTED: Array<{ actor: number; provider: string; unit: string; owner: number }> = [
  { actor: claudeGrantee, provider: 'claude', unit: 'claude', owner: grantor },
  { actor: claudeGrantee, provider: 'agy', unit: 'gemini', owner: grantor },
  { actor: codexGrantee, provider: 'codex', unit: 'codex', owner: grantor },
  { actor: declinedGrantee, provider: 'claude', unit: 'claude', owner: declinedGrantee },
  { actor: loner, provider: 'codex', unit: 'codex', owner: loner },
  { actor: grantor, provider: 'claude', unit: 'claude', owner: grantor },
];

describe('ADR-273 P1 (1): after the upgrade every member runs on the same credential', () => {
  writeLegacyRows();
  boot();

  it('the registry is the exact image of the legacy grants and choices (qwen never copied)', () => {
    const db = getConnection();
    const grants = db.prepare(`SELECT credential_id AS id, grantee_user_id AS grantee, declined_at IS NOT NULL AS declined
      FROM credential_grants ORDER BY credential_id, grantee_user_id`).all();
    assert.deepEqual(grants, [
      { id: `p${grantor}-claude`, grantee: claudeGrantee, declined: 0 },
      { id: `p${grantor}-claude`, grantee: declinedGrantee, declined: 1 },
      { id: `p${grantor}-codex`, grantee: codexGrantee, declined: 0 },
      { id: `p${grantor}-gemini`, grantee: claudeGrantee, declined: 0 },
    ].sort((a, b) => (a.id === b.id ? a.grantee - b.grantee : a.id < b.id ? -1 : 1)));
    const defaults = db.prepare('SELECT user_id AS user, unit, credential_id AS id FROM credential_defaults ORDER BY user_id, unit').all();
    assert.deepEqual(defaults, [
      { user: claudeGrantee, unit: 'claude', id: `p${grantor}-claude` },
      { user: claudeGrantee, unit: 'gemini', id: `p${grantor}-gemini` },
      { user: codexGrantee, unit: 'codex', id: `p${grantor}-codex` },
      { user: declinedGrantee, unit: 'claude', id: `p${declinedGrantee}-claude` },
    ]);
    assert.equal(multiCredentialsEnabled(), false, 'flag default is off');
  });

  for (const on of [false, true]) {
    it(`flag ${on ? 'on' : 'off'}: every admission names the credential the member ran on before`, () => {
      flag(on);
      try {
        if (on) assert.equal(multiCredentialsEnabled(), true, 'parity held, so the flag reads on');
        for (const row of EXPECTED) {
          const handle = admitCredentialTurn({ actor: row.actor, provider: row.provider, mode: 'agent' });
          assert.equal(handle.ownerId, row.owner, `${row.provider} of ${row.actor}`);
          assert.equal(handle.credentialId, `p${row.owner}-${row.unit}`);
          assert.equal(handle.isPrimary, true);
          assert.equal(handle.grantedBy, row.owner === row.actor ? null : row.owner);
          assert.deepEqual(resolveCredentialChoice({ user: row.actor, unit: row.provider }).credentialId, handle.credentialId,
            'the pure resolve agrees with admission');
        }
      } finally { flag(false); }
    });

    it(`flag ${on ? 'on' : 'off'}: a Claude subscription grantee still runs in the grantor's tree (own-dir off)`, async () => {
      flag(on);
      try {
        const grantorTree = userConfigDir(grantor, '.claude');
        const handle = admitCredentialTurn({ actor: claudeGrantee, provider: 'claude', mode: 'agent' });
        const viaHandle = claudeSpawnEnvFor(claudeGrantee, { PATH: process.env.PATH }, { credential: handle });
        assert.equal(viaHandle.CLAUDE_CONFIG_DIR, grantorTree);
        assert.equal(viaHandle.CLAUDE_CODE_OAUTH_TOKEN, undefined, 'nothing is injected');
        assert.equal(resolveModelRunEnv(claudeGrantee, 'claude', { PATH: process.env.PATH }).CLAUDE_CONFIG_DIR, grantorTree);
        const supervised = await resolveClaudeModelRunEnvWithGrant(claudeGrantee, { PATH: process.env.PATH });
        assert.equal(supervised.CLAUDE_CONFIG_DIR, grantorTree);
        assert.equal(supervised.CLAUDE_CODE_OAUTH_TOKEN, undefined);
        assert.equal(claudeSpawnEnvFor(claudeGrantee, { PATH: process.env.PATH }).CLAUDE_CONFIG_DIR,
          userConfigDir(claudeGrantee, '.claude'), 'no handle = the member\'s own primary');
      } finally { flag(false); }
    });

    it(`flag ${on ? 'on' : 'off'}: a Codex grant and a Codex side query run in the grantor's home`, async () => {
      flag(on);
      try {
        const grantorHome = userConfigDir(grantor, '.codex');
        assert.equal(resolveModelRunEnv(codexGrantee, 'codex', { PATH: process.env.PATH }, 'agent').CODEX_HOME, grantorHome);
        const env = await sideQueryEnv(codexGrantee, path.join(grantorHome, 'sessions', '2026', '12', '22', 'rollout-a.jsonl'));
        assert.equal(env?.CODEX_HOME, grantorHome, 'PIN on the home recorded for the session');
      } finally { flag(false); }
    });
  }

  it('a side query on a session recorded in a home the member may not use never runs there', async () => {
    const foreign = userConfigDir(grantor, '.codex');
    const outcome = await sideQueryRun(loner, path.join(foreign, 'sessions', '2026', '12', '22', 'rollout-b.jsonl'));
    assert.equal(outcome.env === undefined, true, 'nothing spawned');
    assert.match(outcome.errors.join(','), new RegExp(SESSION_HOME_CHANGED));
  });
});

const SESSION_HOME_CHANGED = 'CREDENTIAL_SESSION_HOME_CHANGED';

describe('qa H1: Codex App Server and fork decide from the member\'s choice, never the recorded home', () => {
  const rollout = () => path.join(userConfigDir(grantor, '.codex'), 'sessions', '2026', '12', '22', 'rollout-h1.jsonl');
  const session = () => ({ provider: 'codex', project_id: 1, project_path: sandbox, jsonl_path: rollout() });
  let spawned = 0;
  const spawnImpl = () => { spawned += 1; throw new Error('spawn reached'); };

  for (const on of [false, true]) {
    it(`flag ${on ? 'on' : 'off'}: chose own + usable grant + rollout in the grantor's home → refused, nothing spawned`, async () => {
      linkCodex(codexGrantee);
      credentialGrantsDb.select(codexGrantee, 'codex', null);
      flag(on);
      spawned = 0;
      try {
        const side = await sideQueryRun(codexGrantee, rollout());
        assert.equal(side.env === undefined, true, 'side query never spawned');
        assert.match(side.errors.join(','), new RegExp(SESSION_HOME_CHANGED));
        await assert.rejects(callCodexAppServer('h1-rpc', codexGrantee, 'thread/read', { threadId: 'h1-rpc' },
          { authorizeImpl: session, spawnImpl }), { code: SESSION_HOME_CHANGED });
        await assert.rejects(startCodexCompaction('h1-compact', codexGrantee, { authorizeImpl: session, spawnImpl }),
          { code: SESSION_HOME_CHANGED });
        assert.throws(() => codexSessionCredential(codexGrantee, 'h1-fork', rollout()), { code: SESSION_HOME_CHANGED },
          'the fork refuses the same way');
        assert.equal(spawned, 0);
      } finally {
        flag(false);
        credentialGrantsDb.select(codexGrantee, 'codex', grantor);
      }
    });
  }

  it('the choice matches the recorded home → it runs there', async () => {
    const side = await sideQueryRun(codexGrantee, rollout());
    assert.equal(side.env?.CODEX_HOME, userConfigDir(grantor, '.codex'));
    assert.equal(codexSessionCredential(codexGrantee, 'h1-fork', rollout())?.credentialId, `p${grantor}-codex`);
  });
});

/** Runs spawnCodexSideQuery with the REAL env resolver: the env the child got (if any) and the errors. */
async function sideQueryRun(userId: number, jsonlPath: string): Promise<{ env?: NodeJS.ProcessEnv, errors: string[] }> {
  let captured: NodeJS.ProcessEnv | undefined;
  const errors: string[] = [];
  await spawnCodexSideQuery({ sessionId: 'side-src', question: 'q', userId }, { onError: (code: string, message: string) => errors.push(`${code}: ${message}`) }, {
    authorizeImpl: () => ({ provider: 'codex', project_path: sandbox, jsonl_path: jsonlPath }),
    governanceImpl: () => ({ ok: true }),
    spawnImpl: (_cmd: string, _args: string[], options: { env: NodeJS.ProcessEnv }) => {
      captured = options.env;
      throw new Error('captured');
    },
  });
  return { env: captured, errors };
}

/** The env a side query that must run got. */
async function sideQueryEnv(userId: number, jsonlPath: string): Promise<NodeJS.ProcessEnv | undefined> {
  const { env, errors } = await sideQueryRun(userId, jsonlPath);
  assert.ok(env, `the side query reached its spawn (errors: ${errors.join(',')})`);
  return env;
}

describe('ADR-273 P1 (2) C2: on → off → revoke → on, the revoked grant does not return', () => {
  const variants: Array<[string, (owner: number, grantee: number) => void]> = [
    ['through the binary\'s own write path', (owner, grantee) => { credentialGrantsDb.revoke(owner, grantee, 'claude'); }],
    ['through a direct write to the legacy table', (owner, grantee) => {
      getConnection().prepare(`DELETE FROM provider_credential_grants
        WHERE owner_user_id = ? AND grantee_user_id = ? AND provider = 'claude'`).run(owner, grantee);
    }],
  ];
  for (const [label, revoke] of variants) {
    it(label, () => {
      const owner = member(`c2-owner-${label.length}`);
      const grantee = member(`c2-grantee-${label.length}`);
      linkClaude(owner); linkClaude(grantee);
      credentialGrantsDb.grant(owner, grantee, 'claude');
      flag(true);
      assert.equal(admitCredentialTurn({ actor: grantee, provider: 'claude', mode: 'agent' }).ownerId, owner, 'on: runs on the grant');
      flag(false);
      revoke(owner, grantee);
      boot();
      flag(true);
      try {
        const handle = admitCredentialTurn({ actor: grantee, provider: 'claude', mode: 'agent' });
        assert.equal(handle.ownerId, grantee, 'on again: own credential, never the revoked grant');
        assert.equal(handle.grantedBy, null);
        const row = getConnection().prepare('SELECT 1 FROM credential_grants WHERE credential_id = ? AND grantee_user_id = ?')
          .get(`p${owner}-claude`, grantee);
        assert.equal(row, undefined, 'the registry row is gone too');
      } finally { flag(false); }
    });
  }
});

describe('qa M1: an agy-spelled legacy row stays dead, as the legacy resolver reads only gemini', () => {
  it('neither the dual-write nor the boot reconcile brings it to life', () => {
    const owner = member('m1-owner');
    const grantee = member('m1-grantee');
    linkAgy(owner);
    credentialGrantsDb.grant(owner, grantee, 'agy');
    const live = () => getConnection().prepare('SELECT 1 FROM credential_grants WHERE credential_id = ? AND grantee_user_id = ?')
      .get(`p${owner}-gemini`, grantee);
    assert.equal(live(), undefined, 'dual-write skips the dead spelling');
    boot();
    assert.equal(live(), undefined, 'the boot reconcile skips it too');
    assert.equal(credentialRegistryDb.parityHolds(), true);
    for (const on of [false, true]) {
      flag(on);
      try {
        assert.equal(resolveCredentialChoice({ user: grantee, unit: 'agy' })?.ownerId, grantee, `flag ${on}: own, as today`);
      } finally { flag(false); }
    }
  });
});

describe('qa L1: an own handle after a lost grant keeps the lost-grant refusal', () => {
  it('the Claude run profile refuses with selected_grant_unavailable, not not_linked', async () => {
    const owner = member('l1-owner');
    const grantee = member('l1-grantee');
    linkClaude(owner);
    credentialGrantsDb.grant(owner, grantee, 'claude');
    credentialGrantsDb.revoke(owner, grantee, 'claude');
    const handle = resolveCredentialChoice({ user: grantee, unit: 'claude' });
    assert.equal(handle?.ownerId, grantee);
    assert.ok(handle?.selectionLost, 'the chosen grant is gone');
    await assert.rejects(resolveClaudeRunProfileOrThrow({ userId: grantee, credential: handle }),
      (error: { code?: string, details?: { reason?: string } }) => {
        assert.equal(error.code, 'CREDENTIAL_NOT_LINKED');
        assert.equal(error.details?.reason, 'selected_grant_unavailable');
        return true;
      });
  });
});
