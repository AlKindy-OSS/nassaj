/**
 * credential-grants.test — user-to-user credential delegation (T-1675 / ADR-152).
 *
 * Proves the one seam that matters: with a grant in place, `resolveProviderEnv`
 * builds the grantee's spawn environment for the OWNER's credential of that
 * provider ONLY — a dedicated dir for claude/codex, the owner's key for vendors,
 * and a GRANT HOME (own tree + the granted dir linked) for HOME-steered ones —
 * and that revoking, declining, disabling the owner, or `honorGrants:false`
 * puts the grantee back on their own tree with no cache in between. Also pins
 * the wire contract of the self-scoped routes.
 *
 * Bootstrap mirrors resolve-provider-env.test.ts: sandboxed $HOME + throwaway DB
 * opened before importing any project module. Runner: node:test.
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';

import express from 'express';

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'nassaj-credential-grants-test-'));
const ORIGINAL_HOME = process.env.HOME;
const ORIGINAL_DB = process.env.DATABASE_PATH;
const ORIGINAL_SECRETS_KEY = process.env.NASSAJ_PROVIDER_SECRETS_KEY;
const sandboxHome = path.join(sandbox, 'home');
fs.mkdirSync(sandboxHome, { recursive: true });
process.env.HOME = sandboxHome;
process.env.DATABASE_PATH = path.join(sandbox, 'test-db.sqlite');
process.env.NASSAJ_PROVIDER_SECRETS_KEY = crypto.randomBytes(32).toString('base64');
assert.equal(os.homedir(), sandboxHome);

const { initializeDatabase, closeConnection, userDb, credentialGrantsDb } = await import('@/modules/database/index.js');
const { KNOWN_PROVIDERS } = await import('@/services/isolation/known-providers.js');
const { resolveProviderEnv } = await import('@/services/isolation/resolve-provider-env.js');
const { resolveCredentialChoice } = await import('@/services/isolation/credential-choice.js');
const {
  resolveCredentialPrincipal, listDelegatedOwners, registerGrantorPresenceProbe, GRANTABLE_PROVIDERS, GRANTABLE_UNITS,
} = await import('@/services/isolation/credential-principal.js');
const { providerSecretsService } = await import('@/modules/providers/services/provider-secrets.service.js');
const { userConfigDir } = await import('@/services/isolation/provision-user-dirs.js');
const { setProviderKey, _resetProviderSecretsServerKeyCache } = await import('@/services/isolation/provider-secrets-store.js');
const { default: grantsRouter } = await import('./credential-grants.js');
const { registerWarmCredentialProcess, WARM_PRINCIPAL_CHANGED } = await import('@/services/isolation/warm-credential-processes.js');

await initializeDatabase();
// These fixtures route grants without writing credential files. The T-2159 rule
// "an unlinked chosen grantor falls back to own" is pinned with real credential
// files in credential-grants.multi-grantor.acceptance.test.ts; here every grantor
// counts as linked so the routing itself stays under test.
registerGrantorPresenceProbe(() => true);

const owner = userDb.createUser('owner-a', 'hash', 'user');
const grantee = userDb.createUser('grantee-b', 'hash', 'user');
const third = userDb.createUser('third-c', 'hash', 'user');

after(() => {
  closeConnection();
  if (ORIGINAL_HOME === undefined) delete process.env.HOME; else process.env.HOME = ORIGINAL_HOME;
  if (ORIGINAL_DB === undefined) delete process.env.DATABASE_PATH; else process.env.DATABASE_PATH = ORIGINAL_DB;
  if (ORIGINAL_SECRETS_KEY === undefined) delete process.env.NASSAJ_PROVIDER_SECRETS_KEY;
  else process.env.NASSAJ_PROVIDER_SECRETS_KEY = ORIGINAL_SECRETS_KEY;
  _resetProviderSecretsServerKeyCache();
  fs.rmSync(sandbox, { recursive: true, force: true });
});

/** ADR-273: a spawn passes its admitted handle, the member's current choice for the unit. */
const spawnEnv = (user: unknown, provider: string, base: NodeJS.ProcessEnv = {}, mode: 'chat' | 'agent' = 'chat') =>
  resolveProviderEnv(user as never, provider as never, base, mode,
    { credential: resolveCredentialChoice({ user, unit: provider }) });
const claudeDirOf = (id: number) => userConfigDir(id, '.claude');
const claudeHome = (id: number) => spawnEnv(id, 'claude', {}).CLAUDE_CONFIG_DIR;

describe('resolveCredentialPrincipal + resolveProviderEnv', () => {
  it('base state: no grant ⇒ own tree', () => {
    assert.equal(claudeHome(grantee.id), claudeDirOf(grantee.id));
    assert.equal(resolveCredentialPrincipal(grantee.id, 'claude').grantedBy, null);
  });

  it('a grant moves the grantee onto the owner tree on the very next spawn', () => {
    credentialGrantsDb.grant(owner.id, grantee.id, 'claude');
    assert.equal(claudeHome(grantee.id), claudeDirOf(owner.id));
    assert.equal(resolveCredentialPrincipal(grantee.id, 'claude').grantedBy, owner.id);
    // The owner is untouched, and so is every other provider of the grantee.
    assert.equal(claudeHome(owner.id), claudeDirOf(owner.id));
    assert.equal(spawnEnv(grantee.id, 'codex', {}).CODEX_HOME, userConfigDir(grantee.id, '.codex'));
  });

  it('no handle (terminals, home enumeration, ADR-273 rule OWN) ignores the grant', () => {
    assert.equal(
      resolveProviderEnv(grantee.id, 'claude', {}).CLAUDE_CONFIG_DIR,
      claudeDirOf(grantee.id),
    );
  });

  it('declining returns the grantee to their own tree; accepting restores', () => {
    credentialGrantsDb.setDeclined(owner.id, grantee.id, 'claude', true);
    assert.equal(claudeHome(grantee.id), claudeDirOf(grantee.id));
    credentialGrantsDb.setDeclined(owner.id, grantee.id, 'claude', false);
    assert.equal(claudeHome(grantee.id), claudeDirOf(owner.id));
  });

  it('no chaining: a grantee who re-shares hands out THEIR tree, not the owner’s', () => {
    credentialGrantsDb.grant(grantee.id, third.id, 'claude');
    assert.equal(claudeHome(third.id), claudeDirOf(grantee.id));
    credentialGrantsDb.revoke(grantee.id, third.id, 'claude');
  });

  it('several grants: the chosen one wins; losing it falls back to own, never to the next (T-2159)', () => {
    credentialGrantsDb.grant(third.id, grantee.id, 'claude');
    assert.equal(claudeHome(grantee.id), claudeDirOf(owner.id), 'the first grant received stays the choice');
    credentialGrantsDb.setDeclined(owner.id, grantee.id, 'claude', true);
    assert.equal(claudeHome(grantee.id), claudeDirOf(grantee.id), 'no silent move onto the other grantor');
    assert.deepEqual(resolveCredentialPrincipal(grantee.id, 'claude').selectionLost,
      { ownerUserId: owner.id, reason: 'grant_unavailable' });
    credentialGrantsDb.select(grantee.id, 'claude', third.id);
    assert.equal(claudeHome(grantee.id), claudeDirOf(third.id), 'an explicit choice moves it');
    credentialGrantsDb.revoke(third.id, grantee.id, 'claude');
    assert.equal(claudeHome(grantee.id), claudeDirOf(grantee.id));
    credentialGrantsDb.setDeclined(owner.id, grantee.id, 'claude', false);
    credentialGrantsDb.select(grantee.id, 'claude', owner.id);
    assert.equal(claudeHome(grantee.id), claudeDirOf(owner.id));
  });

  it('a disabled owner stops sharing on the next spawn even after a warm read (no cache)', () => {
    assert.equal(claudeHome(grantee.id), claudeDirOf(owner.id)); // warm
    userDb.setStatus(owner.id, 'disabled');
    assert.equal(claudeHome(grantee.id), claudeDirOf(grantee.id));
    userDb.setStatus(owner.id, 'active');
    assert.equal(claudeHome(grantee.id), claudeDirOf(owner.id));
  });

  it('a deleted owner takes the grant with them (FK cascade, no cache)', () => {
    const doomed = userDb.createUser('doomed-d', 'hash', 'user');
    credentialGrantsDb.grant(doomed.id, third.id, 'codex');
    assert.equal(spawnEnv(third.id, 'codex', {}).CODEX_HOME, userConfigDir(doomed.id, '.codex'));
    userDb.deleteUser(doomed.id);
    assert.equal(spawnEnv(third.id, 'codex', {}).CODEX_HOME, userConfigDir(third.id, '.codex'));
  });

  it('revoking ends it for the grantee', () => {
    credentialGrantsDb.revoke(owner.id, grantee.id, 'claude');
    assert.equal(claudeHome(grantee.id), claudeDirOf(grantee.id));
  });

  it('HOME-steered provider: a grant home links ONLY the granted dir to the owner', () => {
    // Give both trees a full shape and the owner an agy credential dir.
    spawnEnv(owner.id, 'agy', {});
    spawnEnv(grantee.id, 'agy', {});
    fs.mkdirSync(path.join(userConfigDir(owner.id, '.gemini')), { recursive: true });
    fs.mkdirSync(path.join(userConfigDir(owner.id, '.hermes')), { recursive: true });
    fs.mkdirSync(path.join(userConfigDir(grantee.id, '.hermes')), { recursive: true });

    credentialGrantsDb.grant(owner.id, grantee.id, 'gemini');
    const home = spawnEnv(grantee.id, 'agy', {}).HOME!;
    assert.notEqual(home, userConfigDir(owner.id, ''), 'never the owner root');
    assert.equal(home, userConfigDir(grantee.id, path.join('.grants', String(owner.id))));
    // The granted dir goes to the owner…
    assert.equal(fs.readlinkSync(path.join(home, '.gemini')), userConfigDir(owner.id, '.gemini'));
    // …everything else stays the grantee's own.
    assert.equal(fs.readlinkSync(path.join(home, '.claude')), userConfigDir(grantee.id, '.claude'));
    assert.equal(fs.readlinkSync(path.join(home, '.codex')), userConfigDir(grantee.id, '.codex'));
    assert.equal(fs.readlinkSync(path.join(home, '.hermes')), userConfigDir(grantee.id, '.hermes'));
    // Qwen Code's body is gone (ADR-229): provisioning no longer creates .qwen, so
    // the grant home must not carry a link for it — not even a dangling one (lstat).
    assert.equal(
      fs.lstatSync(path.join(home, '.qwen'), { throwIfNoEntry: false }),
      undefined,
      'no .qwen entry in the grant home after ADR-229',
    );
    assert.ok(!fs.existsSync(path.join(home, '.grants')), 'the grant dir is not mirrored into itself');
    assert.equal(resolveCredentialPrincipal(grantee.id, 'agy').grantedBy, owner.id);
    // The owner's own spawn is unaffected.
    assert.equal(spawnEnv(owner.id, 'agy', {}).HOME, userConfigDir(owner.id, ''));

    // Revocation: the link flips back to the grantee's own dir on the next spawn.
    credentialGrantsDb.revoke(owner.id, grantee.id, 'gemini');
    assert.equal(spawnEnv(grantee.id, 'agy', {}).HOME, userConfigDir(grantee.id, ''));
    // With no grants left, that own-credential spawn also swept the grant home.
    assert.ok(!fs.existsSync(home), 'orphaned grant home is swept');
  });

  it('a link left by a hermes grant is pruned from the grant home (T-1953)', () => {
    // hermes left OWNER_LINKED_PATHS with its body, while the operator's and the
    // owner's ~/.hermes credentials stay on disk. A grant home built before that
    // still points `.hermes` at the OWNER's tree; the next rebuild must take it back.
    spawnEnv(owner.id, 'agy', {});
    spawnEnv(grantee.id, 'agy', {});
    const ownerHermes = userConfigDir(owner.id, '.hermes');
    const granteeHermes = userConfigDir(grantee.id, '.hermes');
    fs.mkdirSync(ownerHermes, { recursive: true });
    fs.mkdirSync(granteeHermes, { recursive: true });
    const grantHome = userConfigDir(grantee.id, path.join('.grants', String(owner.id)));
    fs.mkdirSync(grantHome, { recursive: true });
    const staleLink = path.join(grantHome, '.hermes');
    fs.rmSync(staleLink, { force: true });
    fs.symlinkSync(ownerHermes, staleLink);

    credentialGrantsDb.grant(owner.id, grantee.id, 'gemini');
    assert.equal(spawnEnv(grantee.id, 'agy', {}).HOME, grantHome);
    assert.equal(fs.readlinkSync(staleLink), granteeHermes, 'the owner link flips back to the grantee');

    // A grantee with no hermes dir of their own keeps no link at all.
    fs.rmSync(staleLink);
    fs.symlinkSync(ownerHermes, staleLink);
    fs.rmSync(granteeHermes, { recursive: true });
    spawnEnv(grantee.id, 'agy', {});
    assert.equal(fs.lstatSync(staleLink, { throwIfNoEntry: false }), undefined, 'the stale owner link is removed');

    // And hermes itself can no longer be granted or run on anyone's credential.
    assert.throws(
      () => spawnEnv(grantee.id, 'hermes' as never, {}),
      (error: unknown) => (error as { code?: string })?.code === 'PROVIDER_ISOLATION_UNAVAILABLE',
    );
    credentialGrantsDb.revoke(owner.id, grantee.id, 'gemini');
    spawnEnv(grantee.id, 'agy', {});
  });

  it('opencode: only the data home follows the owner; config/cache/state stay own', () => {
    fs.mkdirSync(userConfigDir(owner.id, '.local/share/opencode'), { recursive: true });
    credentialGrantsDb.grant(owner.id, grantee.id, 'opencode');
    const env = spawnEnv(grantee.id, 'opencode', {});
    const dataHome = env.XDG_DATA_HOME!;
    assert.equal(fs.readlinkSync(path.join(dataHome, 'opencode')), userConfigDir(owner.id, '.local/share/opencode'));
    assert.equal(env.XDG_CONFIG_HOME, userConfigDir(grantee.id, '.config'));
    assert.equal(env.XDG_CACHE_HOME, userConfigDir(grantee.id, '.cache'));
    assert.equal(env.XDG_STATE_HOME, userConfigDir(grantee.id, '.local/state'));
    credentialGrantsDb.revoke(owner.id, grantee.id, 'opencode');
  });

  it('api-key providers delegate the OWNER’s stored key', () => {
    _resetProviderSecretsServerKeyCache();
    setProviderKey(owner.id, 'kimi', 'sk-owner-kimi');
    credentialGrantsDb.grant(owner.id, grantee.id, 'kimi');
    assert.equal(spawnEnv(grantee.id, 'kimi', { PATH: '/usr/bin' }).KIMI_API_KEY, 'sk-owner-kimi');
    credentialGrantsDb.revoke(owner.id, grantee.id, 'kimi');
    assert.equal(spawnEnv(grantee.id, 'kimi', { PATH: '/usr/bin' }).KIMI_API_KEY, undefined);
  });

  it('every known provider except qwen and dsh is grantable (T-1906, T-2086); self-grant is refused', () => {
    // dsh runs on the member's OWN deepseek key only (ADR-224): never a grant unit.
    assert.deepEqual(
      [...GRANTABLE_PROVIDERS].sort(),
      [...KNOWN_PROVIDERS].filter((provider) => provider !== 'qwen' && provider !== 'dsh').sort(),
    );
    assert.ok(!GRANTABLE_UNITS.includes('dsh'));
    assert.ok(!GRANTABLE_UNITS.includes('qwen'));
    assert.throws(() => credentialGrantsDb.grant(owner.id, owner.id, 'claude'), /distinct/);
  });

  it('a legacy qwen grant row is ignored: the grantee never gets the grantor key (T-1906)', () => {
    _resetProviderSecretsServerKeyCache();
    const ownerProfile = JSON.stringify({
      version: 1, plan: 'coding_plan', region: 'international', key: ['sk', 'sp-owner-secret-0123456789'].join('-'),
    });
    setProviderKey(owner.id, 'qwen', ownerProfile);
    // Written straight to the store, as a pre-T-1906 grant would have been.
    credentialGrantsDb.grant(owner.id, grantee.id, 'qwen');
    try {
      assert.deepEqual(resolveCredentialPrincipal(grantee.id, 'qwen'), { principalId: grantee.id, grantedBy: null });
      assert.equal(providerSecretsService.getQwenProfile(grantee.id), null, 'grantee reads their own (empty) slot');
      assert.equal(providerSecretsService.getQwenProfile(owner.id)?.key, ['sk', 'sp-owner-secret-0123456789'].join('-'));
      assert.throws(() => spawnEnv(grantee.id, 'qwen', {}), { code: 'provider_removed' });
      const env = spawnEnv(grantee.id, 'opencode', {});
      assert.ok(!JSON.stringify(env).includes(['sk', 'sp-owner-secret'].join('-')), 'owner key never reaches OpenCode');
      assert.ok(!listDelegatedOwners(grantee.id).includes(String(owner.id)));
    } finally {
      credentialGrantsDb.revoke(owner.id, grantee.id, 'qwen');
    }
  });
});

describe('routes /api/credential-grants — self-scoped wire contract', () => {
  let server: Server;
  let baseUrl = '';
  let currentUser: { id: number; role: string } | null = null;

  before(async () => {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as express.Request & { user?: unknown }).user = currentUser ?? undefined;
      next();
    });
    app.use('/api/credential-grants', grantsRouter);
    app.use((error: Error & { statusCode?: number; code?: string }, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
      res.status(error.statusCode ?? 500).json({ error: error.message, code: error.code });
    });
    await new Promise<void>((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(() => new Promise<void>((resolve) => server.close(() => resolve())));

  const call = async (method: string, url: string, user: { id: number; role: string } | null, body?: unknown) => {
    currentUser = user;
    const res = await fetch(`${baseUrl}/api/credential-grants${url}`, {
      method,
      headers: { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, json: await res.json() as Record<string, any> };
  };
  const asOwner = { id: owner.id, role: 'user' };
  const asGrantee = { id: grantee.id, role: 'user' };

  it('AT3: revoking or declining ends the grantee\'s warm process on the grantor at once', async () => {
    const killed: string[] = [];
    let r = await call('PUT', '/opencode/grantees', asOwner, { userIds: [grantee.id] });
    assert.equal(r.status, 200);
    registerWarmCredentialProcess({ userId: grantee.id, unit: 'opencode', credentialId: `p${owner.id}-opencode`,
      terminate: (reason) => killed.push(`revoke:${reason}`) });
    r = await call('DELETE', `/opencode/grantees/${grantee.id}`, asOwner);
    assert.equal(r.status, 200);
    assert.deepEqual(killed, [`revoke:${WARM_PRINCIPAL_CHANGED}`]);

    r = await call('PUT', '/opencode/grantees', asOwner, { userIds: [grantee.id] });
    registerWarmCredentialProcess({ userId: grantee.id, unit: 'opencode', credentialId: `p${owner.id}-opencode`,
      terminate: (reason) => killed.push(`decline:${reason}`) });
    r = await call('PUT', '/opencode/use', asGrantee, { ownerUserId: null });
    assert.equal(r.status, 200);
    assert.deepEqual(killed.at(-1), `decline:${WARM_PRINCIPAL_CHANGED}`);
    r = await call('PUT', '/opencode/grantees', asOwner, { userIds: [] });
  });

  it('GET lists grantable providers and the other active members', async () => {
    const { status, json } = await call('GET', '/', asOwner);
    assert.equal(status, 200);
    assert.deepEqual(json.data.providers, [...GRANTABLE_UNITS]);
    assert.ok(!json.data.providers.includes('agy'), 'agy is folded into the gemini unit');
    assert.ok(!json.data.members.some((m: { id: number }) => m.id === owner.id));
    assert.ok(json.data.members.some((m: { id: number; username: string }) => m.id === grantee.id && m.username === 'grantee-b'));
  });

  it('PUT grantees replaces the set; the grantee sees it in use; either side can end it', async () => {
    let r = await call('PUT', '/codex/grantees', asOwner, { userIds: [grantee.id, third.id] });
    assert.equal(r.status, 200);
    assert.deepEqual(r.json.data.given.map((g: { userId: number }) => g.userId).sort(), [grantee.id, third.id].sort());

    r = await call('GET', '/', asGrantee);
    const received = r.json.data.received.find((g: { provider: string }) => g.provider === 'codex');
    assert.equal(received.ownerUserId, owner.id);
    assert.equal(received.ownerUsername, 'owner-a');
    assert.equal(received.inUse, true);
    assert.equal(spawnEnv(grantee.id, 'codex', {}).CODEX_HOME, userConfigDir(owner.id, '.codex'));

    // Grantee switches back to their own credential.
    r = await call('PUT', '/codex/use', asGrantee, { ownerUserId: null });
    assert.equal(r.json.data.received.find((g: { provider: string }) => g.provider === 'codex').declined, true);
    assert.equal(spawnEnv(grantee.id, 'codex', {}).CODEX_HOME, userConfigDir(grantee.id, '.codex'));
    // ...and the owner sees the answer.
    r = await call('GET', '/', asOwner);
    assert.equal(r.json.data.given.find((g: { userId: number }) => g.userId === grantee.id).declined, true);

    // Grantee picks it up again, then the owner shrinks the set.
    await call('PUT', '/codex/use', asGrantee, { ownerUserId: owner.id });
    assert.equal(spawnEnv(grantee.id, 'codex', {}).CODEX_HOME, userConfigDir(owner.id, '.codex'));
    r = await call('PUT', '/codex/grantees', asOwner, { userIds: [third.id] });
    assert.deepEqual(r.json.data.given.map((g: { userId: number }) => g.userId), [third.id]);
    assert.equal(spawnEnv(grantee.id, 'codex', {}).CODEX_HOME, userConfigDir(grantee.id, '.codex'));
    r = await call('DELETE', `/codex/grantees/${third.id}`, asOwner);
    assert.deepEqual(r.json.data.given, []);
  });

  it('an agy grant addressed by its storage unit is in use for the grantee', async () => {
    let r = await call('PUT', '/gemini/grantees', asOwner, { userIds: [grantee.id] });
    assert.equal(r.status, 200);
    assert.deepEqual(r.json.data.given.map((g: { provider: string }) => g.provider), ['gemini']);

    r = await call('GET', '/', asGrantee);
    const received = r.json.data.received.find((g: { provider: string }) => g.provider === 'gemini');
    assert.equal(received.ownerUserId, owner.id);
    // inUse comes from resolveCredentialPrincipal(caller, 'gemini'): it only holds
    // because isGrantableKey accepts the unit key as well as the provider key.
    assert.equal(received.inUse, true);
    assert.equal(spawnEnv(grantee.id, 'agy', {}).HOME,
      userConfigDir(grantee.id, path.join('.grants', String(owner.id))));

    r = await call('DELETE', `/gemini/grantees/${grantee.id}`, asOwner);
    assert.deepEqual(r.json.data.given, []);
  });

  it('refuses self, unknown or disabled members, unknown providers, and conjured acceptance', async () => {
    assert.equal((await call('PUT', '/claude/grantees', asOwner, { userIds: [owner.id] })).status, 400);
    assert.equal((await call('PUT', '/claude/grantees', asOwner, { userIds: [999] })).status, 400);
    userDb.setStatus(third.id, 'disabled');
    assert.equal((await call('PUT', '/claude/grantees', asOwner, { userIds: [third.id] })).status, 400);
    userDb.setStatus(third.id, 'active');
    assert.equal((await call('PUT', '/sakana/grantees', asOwner, { userIds: [grantee.id] })).status, 400);
    // agy is accepted and stored as the gemini unit.
    let r = await call('PUT', '/agy/grantees', asOwner, { userIds: [grantee.id] });
    assert.equal(r.status, 200);
    assert.deepEqual(r.json.data.given.map((g: { provider: string }) => g.provider), ['gemini']);
    await call('DELETE', `/gemini/grantees/${grantee.id}`, asOwner);
    assert.equal((await call('PUT', '/claude/use', asGrantee, { ownerUserId: owner.id })).status, 404);
    assert.equal((await call('GET', '/', null)).status, 401);
    // A refused set leaves nothing behind.
    assert.deepEqual((await call('GET', '/', asOwner)).json.data.given, []);
  });

  it('qwen cannot be granted, and a legacy qwen row is hidden from both sides (T-1906)', async () => {
    assert.equal((await call('PUT', '/qwen/grantees', asOwner, { userIds: [grantee.id] })).status, 400);
    assert.equal((await call('PUT', '/qwen/use', asGrantee, { ownerUserId: owner.id })).status, 400);
    credentialGrantsDb.grant(owner.id, grantee.id, 'qwen');
    try {
      const ownerView = (await call('GET', '/', asOwner)).json.data;
      assert.ok(!ownerView.providers.includes('qwen'));
      assert.ok(!ownerView.given.some((g: { provider: string }) => g.provider === 'qwen'));
      const granteeView = (await call('GET', '/', asGrantee)).json.data;
      assert.ok(!granteeView.received.some((g: { provider: string }) => g.provider === 'qwen'));
    } finally {
      credentialGrantsDb.revoke(owner.id, grantee.id, 'qwen');
    }
  });

  it('ADR-200 S4 in-flag: grantor mode and grantee count appear only with the flag on', async () => {
    const { harnessLinkModeService } = await import('@/modules/providers/index.js');
    fs.mkdirSync(claudeDirOf(owner.id), { recursive: true });
    fs.writeFileSync(path.join(claudeDirOf(owner.id), '.credentials.json'),
      JSON.stringify({ claudeAiOauth: { accessToken: 'at', refreshToken: 'rt' } }));
    credentialGrantsDb.grant(owner.id, grantee.id, 'claude');
    const previous = process.env.NASSAJ_UNIFIED_VENDOR_KEYS;
    try {
      process.env.NASSAJ_UNIFIED_VENDOR_KEYS = '0';
      assert.equal((await call('GET', '/', asOwner)).json.data.linkModes, undefined);
      process.env.NASSAJ_UNIFIED_VENDOR_KEYS = '1';
      const ownerView = (await call('GET', '/', asOwner)).json.data;
      assert.deepEqual(ownerView.linkModes.claude, { mode: 'subscription', granteeCount: 1 });
      const granteeView = (await call('GET', '/', asGrantee)).json.data;
      const row = granteeView.received.find((g: { provider: string }) => g.provider === 'claude');
      assert.equal(row.ownerLinkMode, 'subscription');
      // H6: the switch notice counts the grantor's accepted grantees.
      await assert.rejects(
        harnessLinkModeService.switchMode(owner.id, 'claude', { mode: 'api_key' }),
        (err: { code?: string; details?: { granteeCount?: number } }) =>
          err.code === 'LINK_MODE_CONFIRM_REQUIRED' && err.details?.granteeCount === 1,
      );
    } finally {
      if (previous === undefined) delete process.env.NASSAJ_UNIFIED_VENDOR_KEYS;
      else process.env.NASSAJ_UNIFIED_VENDOR_KEYS = previous;
      credentialGrantsDb.revoke(owner.id, grantee.id, 'claude');
    }
  });

  it('ADR-200 S9: each received grant carries only its grantor\'s mode as grantorLinkMode', async () => {
    const { setLinkModeRecord } = await import('@/services/isolation/provider-secrets-store.js');
    fs.mkdirSync(claudeDirOf(owner.id), { recursive: true });
    fs.writeFileSync(path.join(claudeDirOf(owner.id), '.credentials.json'),
      JSON.stringify({ claudeAiOauth: { accessToken: 'at', refreshToken: 'rt' } }));
    credentialGrantsDb.grant(owner.id, grantee.id, 'claude');
    credentialGrantsDb.grant(owner.id, grantee.id, 'codex');
    credentialGrantsDb.grant(owner.id, grantee.id, 'gemini');
    const previous = process.env.NASSAJ_UNIFIED_VENDOR_KEYS;
    const rowOf = (data: { received: Array<Record<string, unknown>> }, provider: string) =>
      data.received.find((g) => g.provider === provider);
    try {
      process.env.NASSAJ_UNIFIED_VENDOR_KEYS = '0';
      const off = (await call('GET', '/', asGrantee)).json.data;
      for (const provider of ['claude', 'codex', 'gemini']) assert.equal(rowOf(off, provider)?.grantorLinkMode, null);

      process.env.NASSAJ_UNIFIED_VENDOR_KEYS = '1';
      const on = (await call('GET', '/', asGrantee)).json.data;
      assert.equal(rowOf(on, 'claude')?.grantorLinkMode, 'subscription');
      assert.equal(rowOf(on, 'codex')?.grantorLinkMode, null, 'no codex credential and no record: mode not chosen');
      assert.equal(rowOf(on, 'gemini')?.grantorLinkMode, null, 'not a link-mode unit');
      // Only the mode leaves: the row keys are the pre-S9 set plus grantorLinkMode (and S4 ownerLinkMode).
      assert.deepEqual(Object.keys(rowOf(on, 'claude') ?? {}).sort(), [
        'createdAt', 'declined', 'grantorLinkMode', 'inUse', 'ownerLinkMode', 'ownerUserId', 'ownerUsername', 'provider',
      ]);

      // An unreadable grantor record reads as null, never a derived mode (B-1547).
      setLinkModeRecord(owner.id, 'claude', { mode: 'not-a-mode' });
      assert.equal(rowOf((await call('GET', '/', asGrantee)).json.data, 'claude')?.grantorLinkMode, null);

      // Member isolation: a member with no grant sees no row of the owner's at all.
      const thirdView = (await call('GET', '/', { id: third.id, role: 'user' })).json.data;
      assert.equal(thirdView.received.some((g: { ownerUserId: number }) => g.ownerUserId === owner.id), false);
      // The owner's own view (given) carries no grantor field.
      const ownerView = (await call('GET', '/', asOwner)).json.data;
      assert.equal(ownerView.given.some((g: Record<string, unknown>) => 'grantorLinkMode' in g), false);
    } finally {
      if (previous === undefined) delete process.env.NASSAJ_UNIFIED_VENDOR_KEYS;
      else process.env.NASSAJ_UNIFIED_VENDOR_KEYS = previous;
      for (const provider of ['claude', 'codex', 'gemini']) credentialGrantsDb.revoke(owner.id, grantee.id, provider);
    }
  });
});
