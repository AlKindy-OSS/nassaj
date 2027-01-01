/**
 * ADR-273 P5: أربط اشتراك Codex ثانياً وأبدأ عليه محادثة تظهر في القائمة مرة واحدة وتُستأنف على اعتمادها.
 * Exercise the real HTTP routes and synchronizer. The SDK, login and rollout files are synthetic.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, it, mock } from 'node:test';

import { createCredentialsApi } from '@/routes/__tests__/credentials-api.harness.js';
import { acceptFixtureRuntimeCompat, createCodexMachineFixture } from '@/shared/tests/codex-release-fixture.js';

const chargedHomes: string[] = [];
class QuotaLimitedCodex {
  constructor(private options: { env: NodeJS.ProcessEnv }) {}

  startThread() {
    return { runStreamed: async () => {
      chargedHomes.push(this.options.env.CODEX_HOME!);
      async function* events() {
        yield { type: 'turn.failed', error: { message: 'Usage limit reached' } };
      }
      return { events: events() };
    } };
  }
}
mock.module('@openai/codex-sdk', { namedExports: { Codex: QuotaLimitedCodex } });

const api = await createCredentialsApi('codex-subscription');
const { call, member, userConfigDir, database } = api;
const { codexCredentialHome } = await import('@/services/isolation/credential-extras.js');
const { admitCredentialTurn } = await import('@/services/isolation/credential-gate.js');
const { CREDENTIAL_HANDLE, carriedCredentialHandle, turnCredentialHandle } = await import('@/services/isolation/credential-choice.js');
const { pinTurnCredential } = await import('@/services/isolation/session-credential-pin.js');
const { codexSessionCredential, resolveCodexHomes } = await import('@/modules/providers/list/codex/codex-home.js');
const { CodexSessionSynchronizer } = await import('@/modules/providers/list/codex/codex-session-synchronizer.provider.js');

api.flag(true);
after(async () => { api.flag(false); await api.close(); });

function login(home: string, account: string) {
  const claims = Buffer.from(JSON.stringify({ email: account + '@example.test' })).toString('base64url');
  const tokens = { account_id: account, id_token: 'h.' + claims + '.s', access_token: 'fake-access-' + account, refresh_token: 'fake-refresh-' + account };
  fs.mkdirSync(home, { recursive: true });
  const body = JSON.stringify({ auth_mode: 'chatgpt', OPENAI_API_KEY: null, tokens });
  fs.writeFileSync(path.join(home, 'auth.json'), body);
  return body;
}

async function createSubscription(owner: number) {
  const response = await call(owner, 'POST', '/', { unit: 'codex', kind: 'subscription', displayName: 'العمل' });
  assert.equal(response.status, 201, response.text);
  const { id, linked, grantees } = response.body.data.credential;
  assert.deepEqual([linked, grantees], [false, []]);
  return id as string;
}

it('keeps two Codex logins separate and lists the second chat once, pinned across scans', async () => {
  const owner = member('owner');
  const primary = userConfigDir(owner, '.codex');
  const original = login(primary, 'personal');
  const id = await createSubscription(owner);
  const extra = codexCredentialHome(owner, id);
  login(extra, 'work');

  const overview = await call(owner, 'GET', '/');
  const row = overview.body.data.own.find((item: { id: string }) => item.id === id);
  assert.deepEqual([row.kind, row.label, row.linked], ['subscription', 'العمل', true]);
  assert.doesNotMatch(overview.text, /fake-access-|fake-refresh-/);
  assert.equal(api.runEnv(owner, 'codex').CODEX_HOME, primary);
  const credential = admitCredentialTurn({ actor: owner, provider: 'codex', sessionId: null, requestedCredentialId: id });
  assert.equal(api.runEnv(owner, 'codex', { credential }).CODEX_HOME, extra);
  assert.equal(resolveCodexHomes().filter((home) => home === extra).length, 1);

  const sessionId = '11111111-1111-4111-8111-111111111111';
  const projectPath = path.join(api.sandbox, 'project');
  const directory = path.join(extra, 'sessions', '2026', '12', '22');
  fs.mkdirSync(projectPath);
  fs.mkdirSync(directory, { recursive: true });
  const rollout = path.join(directory, 'rollout-2026-12-22T10-00-00-' + sessionId + '.jsonl');
  fs.writeFileSync(rollout, JSON.stringify({ type: 'session_meta', payload: { id: sessionId, cwd: projectPath } }) + '\n');
  const scanner = new CodexSessionSynchronizer();
  assert.equal(await scanner.synchronize(), 1);
  database.participantsDb.recordSpawn(sessionId, owner, { provider: 'codex', projectPath });
  pinTurnCredential({ sessionId, credential, writer: null });
  await scanner.synchronize();
  const visible = database.sessionsDb.getSessionsByProjectPathPage(projectPath, 50, 0);
  assert.deepEqual(visible.map((item) => item.session_id), [sessionId]);
  assert.equal(visible[0].jsonl_path, rollout);
  const resumed = codexSessionCredential(owner, sessionId, rollout);
  assert.equal(resumed?.credentialId, id);
  assert.equal(api.runEnv(owner, 'codex', { credential: resumed }).CODEX_HOME, extra);
  fs.writeFileSync(path.join(extra, 'auth.json'), '{}');
  assert.throws(() => api.runEnv(owner, 'codex', { sessionId }), { code: 'CREDENTIAL_NOT_LINKED' });
  assert.equal(fs.readFileSync(path.join(primary, 'auth.json'), 'utf8'), original);
});

it('keeps two concurrent chats of one writer on their own subscriptions through resume and dequeue', async () => {
  const actor = member('parallel-chats');
  const primary = userConfigDir(actor, '.codex');
  login(primary, 'personal');
  const workId = await createSubscription(actor);
  const work = codexCredentialHome(actor, workId);
  login(work, 'work');
  const turn = { actor, provider: 'codex' };
  const chats = [
    { sessionId: '22222222-2222-4222-8222-222222222222', id: `p${actor}-codex`, home: primary },
    { sessionId: '33333333-3333-4333-8333-333333333333', id: workId, home: work },
  ];
  const resumed = await Promise.all(chats.map(async ({ sessionId, id, home }) => {
    const credential = admitCredentialTurn({ ...turn, sessionId: null, requestedCredentialId: id });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(api.runEnv(actor, 'codex', { credential, sessionId }).CODEX_HOME, home);
    assert.equal(pinTurnCredential({ sessionId, credential }), id);
    return admitCredentialTurn({ ...turn, sessionId });
  }));
  assert.equal((await call(actor, 'PUT', '/api/credential-defaults/codex', { credentialId: workId })).status, 200);
  assert.equal(api.runEnv(actor, 'codex').CODEX_HOME, work);
  const { queryCodex } = await import('@/openai-codex.js');
  for (const [index, { sessionId, id, home }] of chats.entries()) {
    const admitted = resumed[index];
    const credential = admitCredentialTurn({ ...turn, sessionId, admitted });
    assert.equal(credential, admitted);
    assert.equal(credential.credentialId, id);
    assert.equal(api.runEnv(actor, 'codex', { sessionId, credential }).CODEX_HOME, home);
    const other = resumed[1 - index];
    const options = { sessionId, [CREDENTIAL_HANDLE]: other };
    const refusal = { code: 'CREDENTIAL_PIN_MISMATCH', statusCode: 409 };
    assert.throws(() => api.runEnv(actor, 'codex', { sessionId, credential: other }), refusal);
    assert.throws(() => admitCredentialTurn({ ...turn, sessionId, admitted: other }), refusal);
    assert.throws(() => carriedCredentialHandle(options, actor), refusal);
    assert.throws(() => turnCredentialHandle({ [CREDENTIAL_HANDLE]: other }, actor, 'codex', sessionId), refusal);
    await assert.rejects(queryCodex('ping', options, { userId: actor, send: () => {} }), refusal);
    assert.equal(api.runEnv(actor, 'codex', { sessionId }).CODEX_HOME, home);
  }
  assert.deepEqual(chargedHomes, []);
});

it('shares the subscription by name only, revokes it independently and never exposes tokens', async () => {
  const owner = member('grantor');
  const grantee = member('recipient');
  const id = await createSubscription(owner);
  const home = codexCredentialHome(owner, id);
  login(home, 'private');
  const choose = () => call(grantee, 'PUT', '/api/credential-defaults/codex', { credentialId: id });
  assert.equal((await choose()).status, 404);
  assert.equal((await call(grantee, 'GET', '/')).text.includes(id), false);
  assert.equal((await call(owner, 'PUT', '/' + id + '/grantees', { userIds: [grantee] })).status, 200);

  const shared = await call(grantee, 'GET', '/');
  assert.deepEqual(shared.body.data.shared.map((item: { id: string, label: string, kind: string }) =>
    [item.id, item.label, item.kind]), [[id, 'العمل', 'subscription']]);
  assert.doesNotMatch(shared.text, /private@example\.test/);
  const rename = await call(owner, 'PATCH', '/' + id, { displayName: null });
  assert.equal(rename.body.data.credential.label, 'private@example.test');
  const unnamed = await call(grantee, 'GET', '/');
  assert.equal(unnamed.body.data.shared[0].label, 'Codex 2');
  assert.doesNotMatch(unnamed.text, /private@example\.test/);
  assert.equal((await choose()).status, 200);
  assert.equal(api.runEnv(grantee, 'codex').CODEX_HOME, home);
  assert.equal((await call(grantee, 'DELETE', '/' + id)).status, 404);
  assert.equal((await call(owner, 'DELETE', '/' + id + '/grantees/' + grantee)).status, 200);
  assert.throws(() => api.runEnv(grantee, 'codex'), { code: 'CREDENTIAL_NOT_LINKED' });
  assert.equal(api.runEnv(owner, 'codex', { requestedCredentialId: id }).CODEX_HOME, home);
  const logs = database.auditLogDb.recent(1000);
  assert.doesNotMatch(JSON.stringify([api.answers, logs]), /fake-access-|fake-refresh-|h\.eyJlbWFpbCI/);
});

it('refuses an API key in a subscription slot and never silently uses the primary', async () => {
  const owner = member('no-key');
  login(userConfigDir(owner, '.codex'), 'default');
  const id = await createSubscription(owner);
  const write = await call(owner, 'PUT', '/' + id + '/secret', { apiKey: 'sk-test-unwanted' });
  assert.deepEqual([write.status, write.body.error.code], [409, 'CREDENTIAL_KIND_INVALID']);
  const extra = codexCredentialHome(owner, id);
  fs.mkdirSync(extra, { recursive: true });
  for (const auth of ['{', '{}', '{"tokens":{}}', '{"auth_mode":"apikey","OPENAI_API_KEY":"sk-test-unwanted"}']) {
    fs.writeFileSync(path.join(extra, 'auth.json'), auth);
    assert.throws(() => api.runEnv(owner, 'codex', { requestedCredentialId: id }), { code: 'CREDENTIAL_NOT_LINKED' });
  }
});

it('reports a Codex usage limit without retrying on the linked primary subscription', async () => {
  const owner = member('quota');
  login(userConfigDir(owner, '.codex'), 'available');
  const id = await createSubscription(owner);
  const extra = codexCredentialHome(owner, id);
  login(extra, 'exhausted');
  const credential = admitCredentialTurn({ actor: owner, provider: 'codex', requestedCredentialId: id });
  const { writeCodexTransport } = await import('@/modules/providers/list/codex/codex-transport.service.js');
  const { queryCodex } = await import('@/openai-codex.js');
  process.env.CODEX_PATH = createCodexMachineFixture(path.join(api.sandbox, 'machine')).launcher;
  await acceptFixtureRuntimeCompat();
  assert.ok(writeCodexTransport({ transport: 'sdk' }, { userId: owner }).ok);
  const frames: Array<{ code?: string }> = [];
  const options = { cwd: api.sandbox, model: 'gpt-5-codex', [CREDENTIAL_HANDLE]: credential };

  await queryCodex('ping', options, { userId: owner, send: (frame: string) => frames.push(JSON.parse(frame)) });

  assert.deepEqual(chargedHomes, [extra]);
  assert.ok(frames.some((frame) => frame.code === 'usage_limit'), JSON.stringify(frames));
  assert.doesNotMatch(JSON.stringify(frames), /fake-access-|fake-refresh-/);
});

it('deleting one subscription keeps its history and the other login, and refuses a linked auth file', async () => {
  const owner = member('delete');
  const primary = userConfigDir(owner, '.codex');
  const original = login(primary, 'original');
  const id = await createSubscription(owner);
  const home = codexCredentialHome(owner, id);
  const history = path.join(home, 'sessions', 'rollout.jsonl');
  fs.mkdirSync(path.dirname(history), { recursive: true });
  fs.writeFileSync(history, 'existing conversation');
  const auth = path.join(home, 'auth.json');
  fs.symlinkSync(path.join(primary, 'auth.json'), auth);
  assert.throws(() => api.runEnv(owner, 'codex', { requestedCredentialId: id }), { code: 'CREDENTIAL_NOT_LINKED' });
  const refused = await call(owner, 'DELETE', '/' + id);
  assert.deepEqual([refused.status, refused.body.error.code], [409, 'CREDENTIAL_UNLINK_FAILED']);
  fs.unlinkSync(auth);
  login(home, 'remove');

  assert.equal((await call(owner, 'DELETE', '/' + id)).status, 200);

  assert.equal(fs.existsSync(auth), false);
  assert.equal(fs.readFileSync(history, 'utf8'), 'existing conversation');
  assert.equal(fs.readFileSync(path.join(primary, 'auth.json'), 'utf8'), original);
  assert.equal((await call(owner, 'GET', '/')).text.includes(id), false);
});

it('renews the selected expired subscription and sends only its fresh token and account to the quota endpoint', async () => {
  const owner = member('renew');
  const primary = userConfigDir(owner, '.codex');
  const original = login(primary, 'personal');
  const id = await createSubscription(owner);
  const extra = codexCredentialHome(owner, id);
  const { providerQuotaService } = await import('@/modules/providers/services/usage/provider-quota.service.js');
  const { createCodexLoginRenewer } = await import('@/modules/providers/list/codex/codex-login-renewal.js');
  const renew = createCodexLoginRenewer();
  const calls: unknown[] = [];
  const now = new Date('2026-12-22T12:00:00Z');
  const token = (exp: number) => 'h.' + Buffer.from(JSON.stringify({ exp })).toString('base64url') + '.s';
  const fresh = token(now.getTime() / 1000 + 3600);
  const writeToken = (home: string, value: string) => {
    const body = JSON.parse(login(home, 'selected'));
    body.tokens.access_token = value;
    fs.writeFileSync(path.join(home, 'auth.json'), JSON.stringify(body));
  };
  writeToken(extra, token(now.getTime() / 1000 - 3600));
  const deps = {
    now: () => now,
    renewCodexLogin: async (loginOwnerId: string | number, credentialId?: string) => {
      calls.push([loginOwnerId, credentialId]);
      await renew(loginOwnerId, owner, {}, {
        credentialId, admit: (effect) => effect(),
        run: async ({ codexHome }) => {
          assert.equal(codexHome, extra);
          writeToken(codexHome, fresh);
        },
      });
    },
    fetchImpl: async (_url: unknown, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      calls.push([headers.get('Authorization'), headers.get('ChatGPT-Account-Id')]);
      const primaryWindow = { used_percent: 76, limit_window_seconds: 604800, reset_at: now.getTime() / 1000 + 3600 };
      return Response.json({ plan_type: 'pro', rate_limit: { primary_window: primaryWindow } });
    },
  };

  const usage = await providerQuotaService.getWindows('codex', owner, deps, null, id);

  assert.deepEqual(calls, [[owner, id], ['Bearer ' + fresh, 'selected']]);
  assert.deepEqual(usage?.credentialSource, { kind: 'own', credentialId: id });
  assert.equal(usage?.windows[0].usedPercent, 76);
  assert.equal(fs.readFileSync(path.join(primary, 'auth.json'), 'utf8'), original);
});

async function sharedLogin(label: string) {
  const owner = member(label + '-owner');
  const reader = member(label + '-reader');
  const id = await createSubscription(owner);
  const home = codexCredentialHome(owner, id);
  login(home, 'confidential');
  database.credentialExtrasDb.grantExtra(id, reader, 'codex');
  return { owner, reader, id, home, revoke: () => database.credentialExtrasDb.revokeExtra(id, reader) };
}

it('redacts the grant email at source, and rejects a status read if its selection is revoked or switched', async () => {
  const { CodexProviderAuth } = await import('@/modules/providers/list/codex/codex-auth.provider.js');
  const { providerAuthService } = await import('@/modules/providers/services/provider-auth.service.js');
  const auth = new CodexProviderAuth(() => true);
  const { reader, owner, revoke } = await sharedLogin('status');
  assert.equal((await auth.getStatus(reader)).email, null);
  const pending = auth.getStatus(reader);
  revoke();
  await assert.rejects(pending, { code: 'CREDENTIAL_SELECTION_CHANGED' });
  const second = await createSubscription(reader);
  login(codexCredentialHome(reader, second), 'my-own');
  const changed = providerAuthService.getProviderAuthStatus('codex', reader);
  database.credentialExtrasDb.setExtraDefault(reader, 'codex', second);
  await assert.rejects(changed, { code: 'CREDENTIAL_SELECTION_CHANGED' });
  assert.equal((await auth.getStatus(reader)).email, 'my-own@example.test');
  assert.notEqual(owner, reader);
});

it('shows the stored subscription kind in the removal list while the flag is off', async () => {
  const owner = member('disabled');
  await createSubscription(owner);
  api.flag(false);
  try {
    assert.equal((await call(owner, 'GET', '/')).body.data.removable[0].kind, 'subscription');
  } finally { api.flag(true); }
});

it('stops before the quota GET if the owner revoked the grant while reading the login', async () => {
  const { providerQuotaService } = await import('@/modules/providers/services/usage/provider-quota.service.js');
  const { reader, id, revoke } = await sharedLogin('revoked-quota');
  let requests = 0;
  const pending = providerQuotaService.getWindows('codex', reader, {
    fetchImpl: async () => { requests += 1; return Response.json({}); },
  }, null, id);
  revoke();
  assert.equal(await pending, null);
  assert.equal(requests, 0);
});

it('checks the grant again at the renewal spawn after resolving the launch identity', async () => {
  const { createCodexLoginRenewer } = await import('@/modules/providers/list/codex/codex-login-renewal.js');
  const { runCodexModelsRefreshProcess } = await import('@/modules/providers/list/codex/codex-models-refresh.js');
  const { reader, id, owner, revoke } = await sharedLogin('revoked-refresh');
  let spawned = false;
  let checked = false;
  await createCodexLoginRenewer()(owner, reader, {}, {
    credentialId: id, admit: effect => effect(), log: () => {},
    run: target => runCodexModelsRefreshProcess(target, {
      scope: { signal: new AbortController().signal } as never,
      identityFor: async () => { revoke(); checked = true; return {}; },
      spawnReserved: () => { spawned = true; throw new Error('unexpected spawn'); },
    }),
  });
  assert.equal(checked, true);
  assert.equal(spawned, false);
});

it('relinking drops owner and grantee quota caches and discards outstanding reads', async () => {
  const { providerQuotaService } = await import('@/modules/providers/services/usage/provider-quota.service.js');
  const { namedCredentialsService } = await import('@/modules/providers/services/named-credentials.service.js');
  const { owner, reader, id } = await sharedLogin('relink');
  const response = (used: number) => Response.json({ rate_limit: {
    primary_window: { used_percent: used, limit_window_seconds: 604800, reset_at: 1987654321 },
  } });
  const read = (user: number, used: number) =>
    providerQuotaService.getWindows('codex', user, { fetchImpl: async () => response(used) }, null, id);
  const relink = () => {
    const attempt = namedCredentialsService.codexLogin({ userId: owner, ipAddress: null }, id).begin();
    login(attempt.home, 'new-account');
    assert.equal(attempt.finish(true), true);
  };
  for (const user of [owner, reader]) assert.equal((await read(user, 20))?.windows[0].usedPercent, 20);
  relink();
  for (const user of [owner, reader]) assert.equal((await read(user, 50))?.windows[0].usedPercent, 50);
  relink();
  const gate = Promise.withResolvers<Response>();
  const started = Promise.withResolvers<void>();
  const pending = providerQuotaService.getWindows('codex', reader, {
    fetchImpl: async () => { started.resolve(); return gate.promise; },
  }, null, id);
  await started.promise;
  relink();
  const next = read(reader, 80);
  gate.resolve(response(12));
  assert.equal(await pending, null);
  assert.equal((await next)?.windows[0].usedPercent, 80);
  assert.equal((await read(reader, 90))?.windows[0].usedPercent, 80);
});
