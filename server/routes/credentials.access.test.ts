/**
 * ADR-273 P2: who may do what on `/api/credentials` (S1 IDOR, S2 no secret, S9 audit, S10 input),
 * and that nothing changes while the flag is off. Real router over HTTP in a sandboxed HOME with a
 * throwaway DB. Runner: node:test (TMPDIR=/var/tmp).
 */
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';

import { createCredentialsApi } from '@/routes/__tests__/credentials-api.harness.js';

const api = await createCredentialsApi('access');
const { call, member, flag, addKey, database } = api;
const { auditLogDb, credentialGrantsDb, credentialRegistryDb, getConnection, userDb } = database;

const owner = member('owner');
const grantee = member('grantee');
const stranger = member('stranger');
const KEY = 'glm-secret-value-9f3a';

/** Everything any route answered or the server logged while the suite ran. */
const seen: string[] = [];
const consoleMethods = ['log', 'info', 'warn', 'error'] as const;
const originals = consoleMethods.map((name) => console[name]);

let id = '';
before(async () => {
  for (const name of consoleMethods) console[name] = (...args: unknown[]) => { seen.push(args.map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(arg))).join(' ')); };
  flag(true);
  id = await addKey(owner, 'glm', 'Work', KEY);
  assert.equal((await call(owner, 'PUT', `/${id}/grantees`, { userIds: [grantee] })).status, 200);
});
after(async () => {
  consoleMethods.forEach((name, index) => { console[name] = originals[index]; });
  flag(false);
  await api.close();
});

const code = (answer: { body: any }) => answer.body.error?.code;
const item = async (user: number, list: 'own' | 'shared', credentialId: string) =>
  (await call(user, 'GET', '/')).body.data[list].find((row: { id: string }) => row.id === credentialId);

describe('S1: an id is not a capability', () => {
  const ownerRoutes = (target: string): Array<[string, string, unknown?]> => [
    ['PATCH', `/${target}`, { displayName: 'mine now' }],
    ['PUT', `/${target}/secret`, { apiKey: 'attacker-key' }],
    ['DELETE', `/${target}`],
    ['PUT', `/${target}/grantees`, { userIds: [] }],
    ['DELETE', `/${target}/grantees/${grantee}`],
    ['GET', `/${target}/usage-log`],
  ];
  const UNKNOWN = `c${'a'.repeat(20)}`;

  it('no owner route answers a grantee or a stranger, and a foreign id looks like an unknown one', async () => {
    for (const actor of [grantee, stranger]) {
      for (const [index, [method, url, body]] of ownerRoutes(id).entries()) {
        const foreign = await call(actor, method, url, body);
        const [, unknownUrl] = ownerRoutes(UNKNOWN)[index];
        const unknown = await call(actor, method, unknownUrl, body);
        assert.deepEqual([foreign.status, code(foreign)], [404, 'CREDENTIAL_NOT_FOUND'], `${method} ${url}`);
        assert.equal(foreign.text, unknown.text, 'no difference to read from');
      }
    }
    const kept = await item(owner, 'own', id);
    assert.deepEqual([kept.displayName, kept.linked, kept.grantees.length], ['Work', true, 1], 'nothing changed');
  });

  it('a stranger can neither answer nor choose a credential that was not shared with them', async () => {
    for (const target of [id, UNKNOWN, `p${owner}-glm`, '../../etc/passwd', 'p1-glm\' OR 1=1 --']) {
      const answer = await call(stranger, 'PUT', `/${encodeURIComponent(target)}/response`, { declined: false });
      assert.deepEqual([answer.status, code(answer)], [404, 'CREDENTIAL_NOT_FOUND'], target);
      const chosen = await call(stranger, 'PUT', '/api/credential-defaults/glm', { credentialId: target });
      assert.deepEqual([chosen.status, code(chosen)], [404, 'CREDENTIAL_NOT_FOUND'], target);
    }
  });

  it('every route needs a member', async () => {
    const routes: Array<[string, string, unknown?]> = [
      ['GET', '/'], ['POST', '/', { unit: 'glm', kind: 'api_key' }], ...ownerRoutes(id),
      ['PUT', `/${id}/response`, { declined: true }], ['PUT', '/api/credential-defaults/glm', { credentialId: id }]];
    for (const [method, url, body] of routes) assert.equal((await call(null, method, url, body)).status, 401, `${method} ${url}`);
  });

  it('a disabled owner stops sharing', async () => {
    getConnection().prepare("UPDATE users SET status = 'disabled' WHERE id = ?").run(owner);
    try {
      assert.equal(await item(grantee, 'shared', id), undefined);
      assert.equal((await call(grantee, 'PUT', '/api/credential-defaults/glm', { credentialId: id })).status, 404);
    } finally {
      getConnection().prepare("UPDATE users SET status = 'active' WHERE id = ?").run(owner);
    }
  });
});

describe('input (S10)', () => {
  it('refuses a bad unit, kind, name, key, grantee or page', async () => {
    const bad: Array<[string, string, unknown, number, string]> = [
      ['POST', '/', { unit: 'opencode', kind: 'api_key' }, 400, 'CREDENTIAL_UNIT_UNSUPPORTED'],
      ['POST', '/', { unit: 'constructor', kind: 'api_key' }, 400, 'CREDENTIAL_UNIT_UNSUPPORTED'],
      ['POST', '/', { unit: 'glm', kind: 'token' }, 400, 'CREDENTIAL_KIND_INVALID'],
      ['POST', '/', { unit: 'claude', kind: 'subscription' }, 409, 'CREDENTIAL_DELIVERY_OFF'],
      ['POST', '/', { unit: 'glm', kind: 'api_key', displayName: 'x'.repeat(65) }, 400, 'CREDENTIAL_NAME_INVALID'],
      ['POST', '/', { unit: 'glm', kind: 'api_key', displayName: 'a\u202Eb' }, 400, 'CREDENTIAL_NAME_INVALID'],
      ['POST', '/', { unit: 'glm', kind: 'api_key', displayName: 'Work' }, 409, 'CREDENTIAL_NAME_TAKEN'],
      ['PATCH', `/${id}`, {}, 400, 'CREDENTIAL_BODY_INVALID'],
      ['PATCH', `/${id}`, { displayName: '   ' }, 400, 'CREDENTIAL_NAME_INVALID'],
      ['PUT', `/${id}/secret`, { apiKey: 'two words' }, 400, 'INVALID_API_KEY'],
      ['PUT', `/${id}/secret`, { apiKey: '' }, 400, 'INVALID_API_KEY'],
      ['PUT', `/${id}/secret`, { apiKey: 'sk-ant-oat01-abcdefghij' }, 400, 'SUBSCRIPTION_TOKEN_FORBIDDEN_TARGET'],
      ['PUT', `/${id}/grantees`, { userIds: 'all' }, 400, 'CREDENTIAL_BODY_INVALID'],
      ['PUT', `/${id}/grantees`, { userIds: [stranger, owner] }, 400, 'CREDENTIAL_GRANTEE_INVALID'],
      ['PUT', `/${id}/grantees`, { userIds: [stranger, 99999] }, 400, 'CREDENTIAL_GRANTEE_INVALID'],
      ['PUT', '/api/credential-defaults/nope', { credentialId: id }, 400, 'CREDENTIAL_UNIT_UNSUPPORTED'],
      ['PUT', '/api/credential-defaults/kimi', { credentialId: id }, 400, 'CREDENTIAL_UNIT_MISMATCH'],
      ['GET', `/${id}/usage-log?limit=0`, undefined, 400, 'CREDENTIAL_PAGE_INVALID'],
      ['DELETE', `/p${owner}-glm`, undefined, 409, 'CREDENTIAL_IS_PRIMARY'],
      ['PUT', `/p${owner}-glm/secret`, { apiKey: 'k' }, 409, 'CREDENTIAL_IS_PRIMARY'],
    ];
    for (const [method, url, body, status, expected] of bad) {
      const answer = await call(owner, method, url, body);
      assert.deepEqual([answer.status, code(answer)], [status, expected], `${method} ${url} ${JSON.stringify(body)}`);
    }
    assert.equal(await item(stranger, 'shared', id), undefined, 'an invalid member refuses the whole set');
  });

  it('a credential with no key cannot be chosen, and an unnamed one is «<vendor> N»', async () => {
    const created = await call(owner, 'POST', '/', { unit: 'deepseek', kind: 'api_key' });
    const { credential } = created.body.data;
    assert.deepEqual([credential.label, credential.labelSource, credential.linked, credential.grantees], ['DeepSeek 2', 'fallback', false, []]);
    const chosen = await call(owner, 'PUT', '/api/credential-defaults/deepseek', { credentialId: credential.id });
    assert.deepEqual([chosen.status, code(chosen)], [409, 'CREDENTIAL_HAS_NO_KEY']);
  });
});

describe('Q2: an unnamed shared subscription never shows its account email', () => {
  it('the owner reads the email, the grantee «Codex 1» and the grantor name; a rename reaches both', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const home = api.userConfigDir(owner, '.codex');
    fs.mkdirSync(home, { recursive: true });
    const claims = Buffer.from(JSON.stringify({ email: 'owner@example.test' })).toString('base64url');
    fs.writeFileSync(path.join(home, 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt', tokens: { id_token: `h.${claims}.s`, access_token: 'a', refresh_token: 'r' } }));
    const primary = `p${owner}-codex`;
    assert.equal((await call(owner, 'PUT', `/${primary}/grantees`, { userIds: [grantee] })).status, 200);
    assert.deepEqual([(await item(owner, 'own', primary)).label, (await item(owner, 'own', primary)).labelSource], ['owner@example.test', 'email']);
    const view = await call(grantee, 'GET', '/');
    assert.equal(view.text.includes('owner@example.test'), false);
    const shared = await item(grantee, 'shared', primary);
    assert.deepEqual([shared.label, shared.owner.username], ['Codex 1', 'owner']);
    assert.equal((await call(owner, 'PATCH', `/${primary}`, { displayName: 'اشتراك الفريق' })).status, 200);
    assert.equal((await item(grantee, 'shared', primary)).label, 'اشتراك الفريق');
  });
});

describe('sharing, one credential at a time', () => {
  it('a primary shared here is the same grant the legacy settings page shows', async () => {
    const primary = `p${owner}-kimi`;
    await call(owner, 'PUT', `/${primary}/grantees`, { userIds: [grantee] });
    assert.equal(credentialGrantsDb.listByOwner(owner).some((row) => row.provider === 'kimi' && row.granteeUserId === grantee), true);
    await call(grantee, 'PUT', `/${primary}/response`, { declined: true });
    assert.equal(credentialGrantsDb.listUsableForGrantee(grantee, 'kimi').length, 0);
    await call(owner, 'DELETE', `/${primary}/grantees/${grantee}`);
    assert.equal(credentialGrantsDb.listByOwner(owner).some((row) => row.provider === 'kimi'), false);
  });

  it('the first shared key becomes the default only of a member who never chose', async () => {
    assert.equal(credentialRegistryDb.getDefault(grantee, 'glm'), id);
    assert.equal(credentialGrantsDb.getSelection(grantee, 'glm')?.ownerUserId, null, 'the legacy side reads own (§6.2)');
    const second = await addKey(owner, 'glm', 'Second', 'glm-second-key');
    await call(owner, 'PUT', `/${second}/grantees`, { userIds: [grantee] });
    assert.equal(credentialRegistryDb.getDefault(grantee, 'glm'), id, 'a later grant never changes a choice');
  });

  it('declining hides nothing from the owner, refuses the run, and choosing takes it back', async () => {
    await call(grantee, 'PUT', `/${id}/response`, { declined: true });
    assert.equal((await item(owner, 'own', id)).grantees[0].declined, true);
    assert.throws(() => api.runEnv(grantee, 'glm'), { code: 'CREDENTIAL_NOT_LINKED' });
    const { defaults } = (await call(grantee, 'GET', '/')).body.data;
    assert.deepEqual([defaults.glm.credentialId, defaults.glm.lost], [id, true]);
    assert.equal((await call(grantee, 'PUT', '/api/credential-defaults/glm', { credentialId: id })).status, 200);
    assert.deepEqual([(await item(grantee, 'shared', id)).declined, (await item(grantee, 'shared', id)).inUse], [false, true]);
    assert.equal(api.runEnv(grantee, 'glm').GLM_API_KEY, KEY);
  });

  it('the usage log names who ran on this key only', async () => {
    const { recordCredentialGrantUse } = await import('@/services/isolation/credential-grant-use.js');
    recordCredentialGrantUse({ granteeUserId: grantee, ownerUserId: owner, unit: 'glm', sessionId: 'session-one', credentialId: id });
    const log = (await call(owner, 'GET', `/${id}/usage-log`)).body.data;
    assert.equal(log.total, 1);
    assert.equal(log.items[0].granteeUsername, 'grantee');
    assert.equal((await call(owner, 'GET', `/p${owner}-glm/usage-log`)).body.data.total, 0, 'not the first credential');
  });

  it('deleting removes the key, the row and its grants, and never reuses its number', async () => {
    const first = await addKey(owner, 'kimi', undefined, 'kimi-key-one');
    await call(owner, 'PUT', `/${first}/grantees`, { userIds: [grantee] });
    assert.equal((await call(owner, 'DELETE', `/${first}`)).status, 200);
    assert.equal(await item(owner, 'own', first), undefined);
    assert.equal(await item(grantee, 'shared', first), undefined);
    const { getNamespacedSecret } = await import('@/services/isolation/provider-secrets-store.js');
    assert.equal(getNamespacedSecret(owner, 'credential', first), null);
    assert.equal((await call(owner, 'DELETE', `/${first}`)).status, 404);
    const next = (await call(owner, 'POST', '/', { unit: 'kimi', kind: 'api_key' })).body.data.credential;
    assert.equal(next.label, 'Kimi 3');
  });
});

describe('S2 and S9: what is recorded', () => {
  it('audits every change with ids only', () => {
    const rows = auditLogDb.recent(500);
    const actions = new Set(rows.map((row) => row.action));
    for (const action of ['credential_created', 'credential_linked', 'credential_renamed', 'credential_unlinked', 'credential_removed',
      'credential_default_set', 'credential_grant_created', 'credential_grant_revoked', 'credential_grant_declined', 'credential_grant_accepted']) {
      assert.equal(actions.has(action as never), true, action);
    }
    const text = JSON.stringify(rows.filter((row) => row.action.startsWith('credential_')));
    for (const secret of [KEY, 'Work', 'اشتراك الفريق', 'owner@example.test', 'kimi-key-one']) assert.equal(text.includes(secret), false, secret);
  });

  it('no answer and no log line ever carried a key', () => {
    const text = [...api.answers, ...seen].join('\n');
    for (const secret of [KEY, 'glm-second-key', 'kimi-key-one', 'attacker-key', 'sk-ant-oat01-abcdefghij']) assert.equal(text.includes(secret), false, secret);
  });
});

describe('flag off: identical to today', () => {
  beforeEach(() => flag(false));
  after(() => flag(true));

  it('the list is empty and says so; every change but a deletion is refused', async () => {
    const { removable, ...view } = (await call(owner, 'GET', '/')).body.data;
    assert.ok(removable.some((item: { id: string }) => item.id === id), 'stored extras stay deletable, as an ADR-200 key does');
    assert.equal('removable' in (await call(grantee, 'GET', '/')).body.data, false);
    assert.deepEqual(view, { enabled: false, own: [], shared: [], members: [], defaults: {}, creatable: [] });
    const writes: Array<[string, string, unknown?]> = [
      ['POST', '/', { unit: 'glm', kind: 'api_key' }], ['PATCH', `/${id}`, { displayName: 'x' }], ['PUT', `/${id}/secret`, { apiKey: 'k' }],
      ['DELETE', `/p${owner}-glm`], ['PUT', `/${id}/grantees`, { userIds: [] }], ['DELETE', `/${id}/grantees/${grantee}`],
      ['PUT', `/${id}/response`, { declined: true }], ['PUT', '/api/credential-defaults/glm', { credentialId: id }], ['GET', `/${id}/usage-log`]];
    for (const [method, url, body] of writes) {
      const answer = await call(owner, method, url, body);
      assert.deepEqual([answer.status, code(answer)], [409, 'MULTI_CREDENTIALS_OFF'], `${method} ${url}`);
    }
  });

  it('a run ignores every extra key: the grantee is back on her own, unlinked', () => {
    assert.throws(() => api.runEnv(grantee, 'glm'), { code: 'CREDENTIAL_NOT_LINKED' });
    assert.ok(userDb.getUserById(grantee));
  });
});
