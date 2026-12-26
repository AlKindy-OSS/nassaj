/**
 * B-2251: a Codex login lasts ten days and only the CLI renews it, when it runs. A member who had
 * not used Codex for a while lost the usage indicator. The quota read now has the CLI renew an
 * expired login first, the member's own or one shared with them.
 *
 * Runner: node:test. Sandboxed $HOME + throwaway DB opened before any import.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, test } from 'node:test';

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'nassaj-b2251-'));
const ORIGINAL = { HOME: process.env.HOME, DATABASE_PATH: process.env.DATABASE_PATH };
process.env.HOME = path.join(sandbox, 'home');
process.env.DATABASE_PATH = path.join(sandbox, 'db.sqlite');
fs.mkdirSync(process.env.HOME, { recursive: true });

const { initializeDatabase, closeConnection, credentialGrantsDb, userDb } = await import('@/modules/database/index.js');
const { resolveProviderEnv } = await import('@/services/isolation/resolve-provider-env.js');
const { providerQuotaService } = await import('@/modules/providers/services/usage/provider-quota.service.js');
const { createCodexLoginRenewer, CODEX_LOGIN_RENEWAL_BACKOFF_MS } = await import('@/modules/providers/list/codex/codex-login-renewal.js');

await initializeDatabase();

after(() => {
  closeConnection();
  for (const [key, value] of Object.entries(ORIGINAL)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  fs.rmSync(sandbox, { recursive: true, force: true });
});
beforeEach(() => providerQuotaService.__resetCache());

const HOUR = 3_600_000;
const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
const token = (expiresInMs: number) => `${part({ alg: 'none' })}.${part({ exp: Math.floor((Date.now() + expiresInMs) / 1000) })}.sig`;
const STALE = token(-HOUR);
const FRESH = token(240 * HOUR);

let seq = 0;
function member(accessToken: string) {
  const user = userDb.createUser(`b2251-${(seq += 1)}`, 'hash', 'user');
  const home = resolveProviderEnv(user.id, 'codex', process.env).CODEX_HOME as string;
  fs.mkdirSync(home, { recursive: true });
  const login = (value: string) => fs.writeFileSync(path.join(home, 'auth.json'),
    JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: value, account_id: 'acc' } }));
  login(accessToken);
  return { id: user.id, home, login };
}

/** The vendor: 200 with one weekly window on the fresh token, 401 on any other. */
function vendor() {
  const sent: string[] = [];
  const body = JSON.stringify({ plan_type: 'pro', rate_limit: {
    primary_window: { used_percent: 0, limit_window_seconds: 604800, reset_at: Math.floor(Date.now() / 1000) + 604800 }, secondary_window: null,
  } });
  const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
    const auth = (init?.headers as Record<string, string>).Authorization;
    sent.push(auth);
    const ok = auth === `Bearer ${FRESH}`;
    return { ok, status: ok ? 200 : 401, text: async () => (ok ? body : '{}') } as unknown as Response;
  }) as unknown as typeof fetch;
  return { sent, fetchImpl };
}

test('the limit shows after the login expired: the CLI renews it, then the quota is read once', async () => {
  const user = member(STALE);
  const { sent, fetchImpl } = vendor();
  const renewed: Array<string | number> = [];
  const quota = await providerQuotaService.getWindows('codex', user.id, {
    fetchImpl, renewCodexLogin: async (id) => { renewed.push(id); user.login(FRESH); },
  });
  assert.deepEqual(quota?.windows.map(({ key, usedPercent }) => [key, usedPercent]), [['primary', 0]]);
  assert.deepEqual(renewed, [user.id]);
  assert.deepEqual(sent, [`Bearer ${FRESH}`], 'the expired token is never sent');
});

test('a valid login is not renewed', async () => {
  const user = member(FRESH);
  const { fetchImpl } = vendor();
  assert.ok(await providerQuotaService.getWindows('codex', user.id, {
    fetchImpl, renewCodexLogin: async () => assert.fail('unexpected renewal'),
  }));
});

test('a login that cannot be renewed gives no number', async () => {
  const user = member(STALE);
  const { sent, fetchImpl } = vendor();
  assert.equal(await providerQuotaService.getWindows('codex', user.id, { fetchImpl, renewCodexLogin: async () => {} }), null);
  assert.deepEqual(sent, []);
});

test('a shared limit shows too: the expired login of the sharing member is renewed in place', async () => {
  const owner = member(STALE);
  const grantee = member(STALE);
  credentialGrantsDb.grant(owner.id, grantee.id, 'codex');
  const { sent, fetchImpl } = vendor();
  const renewed: Array<string | number> = [];
  const deps = { fetchImpl, renewCodexLogin: async (id: string | number) => { renewed.push(id); owner.login(FRESH); } };
  const quota = await providerQuotaService.getWindows('codex', grantee.id, deps);
  assert.equal(quota?.windows.length, 1);
  assert.deepEqual(quota?.credentialSource, { kind: 'grant', ownerUserId: owner.id });
  assert.deepEqual(renewed, [owner.id], "the reader's own unused login is left alone");

  owner.login(STALE);
  const [option] = await providerQuotaService.getCodexGrantOptions(grantee.id, deps);
  assert.equal(option.windows.length, 1, 'and in the list of shared accounts');

  credentialGrantsDb.revoke(owner.id, grantee.id, 'codex');
  owner.login(STALE);
  renewed.length = sent.length = 0;
  providerQuotaService.__resetCache();
  await providerQuotaService.getWindows('codex', grantee.id, { ...deps, renewCodexLogin: async (id) => { renewed.push(id); } });
  assert.deepEqual(await providerQuotaService.getCodexGrantOptions(grantee.id, deps), []);
  assert.deepEqual(renewed, [grantee.id], "a revoked share never touches the owner's login");
  assert.deepEqual(sent, []);
});

test('the renewer runs once for simultaneous reads, on the own home, and backs off after a failure', async () => {
  const user = member(STALE);
  const renew = createCodexLoginRenewer();
  const homes: string[] = [];
  const logs: string[] = [];
  let nowMs = 1_000;
  const deps = {
    admit: (renewal: () => Promise<void>) => renewal(),
    now: () => nowMs, log: (message: string) => { logs.push(message); },
    run: async ({ codexHome }: { codexHome: string }) => { homes.push(codexHome); throw new Error('offline'); },
  };
  await Promise.all([renew(user.id, user.id, {}, deps), renew(user.id, user.id, {}, deps)]);
  await renew(user.id, user.id, {}, deps);
  assert.deepEqual(homes, [user.home]);
  assert.equal(logs.length, 1);
  nowMs += CODEX_LOGIN_RENEWAL_BACKOFF_MS;
  await renew(user.id, user.id, {}, deps);
  assert.equal(homes.length, 2);
});

test("one reader's refused permit does not hold back the owner's renewal", async () => {
  const owner = member(STALE);
  const reader = member(FRESH);
  const renew = createCodexLoginRenewer();
  let runs = 0;
  const run = async () => { runs += 1; };
  await renew(owner.id, reader.id, {}, { run, log: () => {}, admit: async () => { throw new Error('EFFECT_SCOPE_FENCED'); } });
  assert.equal(runs, 0);
  await renew(owner.id, owner.id, {}, { run, admit: (renewal) => renewal() });
  assert.equal(runs, 1);
});

test("a declined share starts nothing in the owner's home", async () => {
  const owner = member(STALE);
  const reader = member(FRESH);
  credentialGrantsDb.grant(owner.id, reader.id, 'codex');
  credentialGrantsDb.setDeclined(owner.id, reader.id, 'codex', true);
  const { sent, fetchImpl } = vendor();
  await providerQuotaService.getCodexGrantOptions(reader.id, {
    fetchImpl, renewCodexLogin: async () => assert.fail('unexpected renewal'),
  });
  assert.deepEqual(sent, []);
});
