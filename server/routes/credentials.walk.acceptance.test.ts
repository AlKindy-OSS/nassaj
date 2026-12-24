/**
 * T-2260, what the browser walk of the multi-account settings found: a member with no subscription
 * adds a key and can send; with several he is asked; a switch reaches the other open pages; a
 * notice names the account it is about; the settings card tells his own first account apart.
 * Real routers, registry and gate in a sandboxed HOME. Runner: node:test (TMPDIR=/var/tmp).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

import { createCredentialsApi } from '@/routes/__tests__/credentials-api.harness.js';

const api = await createCredentialsApi('walk', { providerRoutes: true });
const { call, member, flag, addKey, database, sandbox, userConfigDir, answers } = api;
const { sessionsDb, participantsDb, credentialRegistryDb, getConnection } = database;

const { admitCredentialTurn } = await import('@/services/isolation/credential-gate.js');
const { configureSessionCredentialBroadcast, pinTurnCredential } = await import('@/services/isolation/session-credential-pin.js');

const PROJECT = path.join(sandbox, 'project');

before(() => { fs.mkdirSync(PROJECT, { recursive: true }); process.env.NASSAJ_UNIFIED_VENDOR_KEYS = '1'; flag(true); });
after(async () => { flag(false); delete process.env.NASSAJ_UNIFIED_VENDOR_KEYS; await api.close(); });

/** The credential a new chat of `user` runs on, or the details of the refusal. */
function newChat(user: number, provider = 'claude', options = {}): any {
  try { return admitCredentialTurn({ actor: user, provider, ...options }).credentialId; } catch (error) { return (error as { details: unknown }).details; }
}
const defaultOf = (user: number, unit = 'claude') => credentialRegistryDb.getDefault(user, unit);
const linkSubscription = (user: number) => {
  fs.mkdirSync(userConfigDir(user, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(userConfigDir(user, '.claude'), '.credentials.json'),
    JSON.stringify({ claudeAiOauth: { accessToken: 'a', refreshToken: 'r', expiresAt: Date.now() + 3_600_000 } }));
};
function pin(user: number, provider: string, sessionId: string, writer: any = null, options = {}) {
  sessionsDb.insertDiscoveredSession({ sessionId, provider, projectPath: PROJECT });
  participantsDb.recordSpawn(sessionId, user, { provider, projectPath: PROJECT });
  database.projectMembersDb.add(database.projectsDb.getProjectPath(PROJECT)!.project_id, user, 'member', user); // ADR-282
  pinTurnCredential({ sessionId, credential: admitCredentialTurn({ actor: user, provider, sessionId, ...options }), writer });
}

describe('a member with no subscription adds a key', () => {
  it('his only account is the default at once, for Claude and for the others', async () => {
    const user = member('only-key');
    for (const [unit, provider] of [['vendor:anthropic', 'claude'], ['codex', 'codex'], ['glm', 'glm']]) {
      const id = await addKey(user, unit, 'My key', `sk-only-${provider}`);
      assert.equal(newChat(user, provider), id);
    }
  });

  it('a default that works is not changed', async () => {
    const user = member('subscriber');
    linkSubscription(user);
    await addKey(user, 'vendor:anthropic', 'Office', 'sk-office');
    assert.deepEqual([defaultOf(user), newChat(user)], [null, `p${user}-claude`]);
  });

  it('a pinned chat stays where it is', async () => {
    const user = member('pinned');
    const first = await addKey(user, 'glm', 'First', 'glm-first');
    pin(user, 'glm', 'walk-pinned');
    await call(user, 'DELETE', `/${first}`);
    const second = await addKey(user, 'glm', 'Second', 'glm-second');
    assert.equal(defaultOf(user, 'glm'), first, 'he had chosen: his choice is not replaced for him');
    assert.deepEqual(newChat(user, 'glm').actions, ['choose_credential', 'link_own']);
    assert.equal(newChat(user, 'glm', { requestedCredentialId: second }), second);
    assert.equal(credentialRegistryDb.getPin('walk-pinned', user, 'glm'), first);
    const refused = newChat(user, 'glm', { sessionId: 'walk-pinned' });
    assert.deepEqual([refused.reason, refused.lostCredential], ['selected_credential_unavailable',
      { id: first, label: 'First', kind: 'api_key', ownerUsername: null }]);
  });

  it('with several, he is asked to choose', async () => {
    const user = member('several');
    await addKey(user, 'vendor:anthropic', 'One', 'sk-one');
    await addKey(user, 'vendor:anthropic', 'Two', 'sk-two');
    assert.equal((await call(user, 'PUT', '/api/credential-defaults/claude', { credentialId: `p${user}-claude` })).status, 200);
    const refused = newChat(user);
    assert.deepEqual([refused.code, refused.reason, refused.actions], ['CREDENTIAL_NOT_LINKED', 'must_choose_credential', ['choose_credential', 'link_own']]);
  });

  it('a shared account is offered, never taken', async () => {
    const [owner, user] = [member('sharer'), member('sharee')];
    assert.equal((await call(user, 'PUT', '/api/credential-defaults/glm', { credentialId: `p${user}-glm` })).status, 200);
    const shared = await addKey(owner, 'glm', 'Shared', 'glm-shared');
    await call(owner, 'PUT', `/${shared}/grantees`, { userIds: [user] });
    assert.equal(newChat(user, 'glm').reason, 'must_choose_credential');
    assert.equal(defaultOf(user, 'glm'), `p${user}-glm`);
    assert.equal(newChat(user, 'claude', { clientEngine: 'glm' }).reason, 'not_linked', 'a body that takes his own keys only');
  });

  it('with nothing anywhere the refusal is the old one', () => {
    const refused = newChat(member('nothing'));
    assert.deepEqual([refused.reason, refused.actions, 'lostCredential' in refused], ['not_linked', ['link_own', 'request_share'], false]);
  });
});

/** An added key is what a new chat runs on only for a member who never had anything to run on. */
describe('a paid key never replaces what the member had', () => {
  const claudeFile = (user: number, name: string) => path.join(userConfigDir(user, '.claude'), name);
  const mustChoose = (user: number, unit = 'claude') => {
    const refused = newChat(user, unit);
    assert.equal(refused.code, 'CREDENTIAL_NOT_LINKED', `ran on ${JSON.stringify(refused)}`);
    assert.equal(refused.actions[0], 'choose_credential');
    return refused.reason;
  };

  for (const [name, broken] of [['truncated', ''], ['half written', '{"claudeAiOauth":{"accessTo'], ['without its token', '{"claudeAiOauth":{"refreshToken":"r"}}']]) {
    it(`a subscription file that is ${name} while a key is added is still his default when it is back`, async () => {
      const user = member(`rewrite-${name}`);
      linkSubscription(user);
      const saved = fs.readFileSync(claudeFile(user, '.credentials.json'));
      fs.writeFileSync(claudeFile(user, '.credentials.json'), broken);
      await addKey(user, 'vendor:anthropic', 'Paid', 'sk-paid');
      assert.equal(defaultOf(user), null);
      assert.equal(mustChoose(user), 'must_choose_credential');
      fs.writeFileSync(claudeFile(user, '.credentials.json'), saved);
      assert.equal(newChat(user), `p${user}-claude`);
    });
  }

  it('broken settings, an unreadable login and an empty Codex login count as linked too', async () => {
    const [settings, unreadable, codex] = [member('bad-settings'), member('bad-login'), member('bad-codex')];
    for (const user of [settings, unreadable]) fs.mkdirSync(userConfigDir(user, '.claude'), { recursive: true });
    fs.writeFileSync(claudeFile(settings, 'settings.json'), '{');
    fs.mkdirSync(claudeFile(unreadable, '.credentials.json'));
    fs.mkdirSync(userConfigDir(codex, '.codex'), { recursive: true });
    fs.writeFileSync(path.join(userConfigDir(codex, '.codex'), 'auth.json'), '');
    for (const [user, unit, storage] of [[settings, 'claude', 'vendor:anthropic'], [unreadable, 'claude', 'vendor:anthropic'], [codex, 'codex', 'codex']] as const) {
      await addKey(user, storage, 'Paid', 'sk-paid');
      assert.equal(defaultOf(user, unit), null, `${unit} ${user}`);
      mustChoose(user, unit);
    }
  });

  it('a share whose owner is unlinked for a moment stays the default', async () => {
    const [owner, user] = [member('blink-owner'), member('blink-user')];
    linkSubscription(owner);
    await call(owner, 'PUT', `/p${owner}-claude/grantees`, { userIds: [user] });
    assert.equal(newChat(user), `p${owner}-claude`);
    const file = claudeFile(owner, '.credentials.json');
    fs.renameSync(file, `${file}.away`);
    await addKey(user, 'vendor:anthropic', 'Paid', 'sk-paid');
    assert.equal(defaultOf(user), `p${owner}-claude`);
    mustChoose(user);
    fs.renameSync(`${file}.away`, file);
    assert.equal(newChat(user), `p${owner}-claude`);
  });

  it('a stored choice, a declined share and an earlier chat are choices he had', async () => {
    const [owner, chose, declined, chatted] = [member('had-owner'), member('had-choice'), member('had-declined'), member('had-chat')];
    await call(chose, 'PUT', '/api/credential-defaults/glm', { credentialId: `p${chose}-glm` });
    const shared = await addKey(owner, 'glm', 'Shared', 'glm-shared');
    await call(owner, 'PUT', `/${shared}/grantees`, { userIds: [declined] });
    await call(declined, 'PUT', `/${shared}/response`, { declined: true });
    getConnection().prepare('DELETE FROM credential_defaults WHERE user_id = ?').run(declined);
    getConnection().prepare('DELETE FROM provider_credential_selections WHERE grantee_user_id = ?').run(declined);
    sessionsDb.insertDiscoveredSession({ sessionId: 'walk-had-chat', provider: 'glm', projectPath: PROJECT });
    participantsDb.recordSpawn('walk-had-chat', chatted, { provider: 'glm', projectPath: PROJECT });
    for (const user of [chose, declined, chatted]) {
      const before = defaultOf(user, 'glm');
      await addKey(user, 'glm', 'Paid', 'glm-paid');
      assert.equal(defaultOf(user, 'glm'), before);
      mustChoose(user, 'glm');
    }
  });

  it('nor does the main key choose API-key mode for him', async () => {
    const [broken, owner, sharee] = [member('main-broken'), member('main-owner'), member('main-sharee')];
    linkSubscription(broken);
    const saved = fs.readFileSync(claudeFile(broken, '.credentials.json'));
    fs.writeFileSync(claudeFile(broken, '.credentials.json'), '');
    linkSubscription(owner);
    await call(owner, 'PUT', `/p${owner}-claude/grantees`, { userIds: [sharee] });
    fs.rmSync(claudeFile(owner, '.credentials.json'));
    for (const user of [broken, sharee]) {
      const answer = await call(user, 'PUT', '/api/providers/company/anthropic/key', { apiKey: 'sk-ant-main-paid' });
      assert.equal(answer.body.data.slots.find((slot: any) => slot.provider === 'claude').outcome, 'mode_unset', answer.text);
    }
    fs.writeFileSync(claudeFile(broken, '.credentials.json'), saved);
    const first = (await call(broken, 'GET', '/')).body.data.own.find((row: any) => row.id === `p${broken}-claude`);
    assert.deepEqual([first.linked, first.kind], [true, 'subscription']);
  });
});

describe('two open pages of one chat', () => {
  it('a switch tells both, without naming an account, and the old name is refused', async () => {
    const user = member('two-tabs');
    const [first, second] = [await addKey(user, 'glm', 'First', 'glm-1'), await addKey(user, 'glm', 'Second', 'glm-2')];
    pin(user, 'glm', 'walk-tabs');
    const sent: Array<[string, string]> = [];
    configureSessionCredentialBroadcast((sessionId: string, frame: string) => { sent.push([sessionId, frame]); });
    try {
      const switched = await call(user, 'PUT', '/api/providers/glm/sessions/walk-tabs/credential', { credentialId: second });
      assert.equal(switched.status, 200, switched.text);
    } finally { configureSessionCredentialBroadcast(null); }
    assert.deepEqual(sent, [['walk-tabs', JSON.stringify({ type: 'session_credential_changed', sessionId: 'walk-tabs' })]]);
    const refused = newChat(user, 'glm', { sessionId: 'walk-tabs', requestedCredentialId: first });
    assert.deepEqual([refused.code, refused.reason, refused.pinnedCredentialId], ['CREDENTIAL_PIN_MISMATCH', 'credential_changed', second]);
    assert.equal(newChat(user, 'glm', { sessionId: 'walk-tabs' }), second, 'an older client names none');
  });
});

describe('a notice names the account it is about', () => {
  it('a stopped share: its kind and owner but no name of his, in the frame and for nobody else', async () => {
    const [owner, user] = [member('nader'), member('reader')];
    const id = await addKey(owner, 'glm', 'مفتاح المكتب', 'glm-office');
    await call(owner, 'PUT', `/${id}/grantees`, { userIds: [user] });
    pin(user, 'glm', 'walk-share');
    await call(owner, 'DELETE', `/${id}/grantees/${user}`);
    const expected = { id, label: 'GLM', kind: 'api_key', ownerUsername: 'nader', formerShare: true };
    await call(owner, 'PATCH', `/${id}`, { displayName: 'اسم جديد' });
    assert.deepEqual(newChat(user, 'glm', { sessionId: 'walk-share' }).lostCredential, expected);
    const own = await addKey(user, 'glm', 'Mine', 'glm-mine');
    const reports: any[] = [];
    getConnection().prepare('DELETE FROM credential_defaults WHERE user_id = ?').run(user);
    (await import('@/services/isolation/provider-secrets-store.js')).setProviderKey(user, 'glm', 'glm-first');
    pin(user, 'glm', 'walk-share', { noteTurnCredential: (_id: string, report: unknown) => reports.push(report) });
    assert.deepEqual(reports[0].selectionLost, { reason: 'grant_unavailable', credential: expected });
    assert.equal(newChat(member('outsider'), 'glm', { requestedCredentialId: own }).lostCredential, undefined, 'a guessed id says nothing');
  });

  it('an unnamed one says no number, nor its owner\'s email', async () => {
    const [owner, user] = [member('mailer'), member('mail-reader')];
    linkSubscription(owner);
    fs.writeFileSync(path.join(userConfigDir(owner, '.claude'), '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'private@example.test' } }));
    await call(owner, 'PUT', `/p${owner}-claude/grantees`, { userIds: [user] });
    pin(user, 'claude', 'walk-mail');
    await call(owner, 'DELETE', `/p${owner}-claude/grantees/${user}`);
    const { lostCredential } = newChat(user, 'claude', { sessionId: 'walk-mail' });
    assert.deepEqual(lostCredential, { id: `p${owner}-claude`, label: 'Claude', kind: 'subscription', ownerUsername: 'mailer', formerShare: true });
  });
});

describe('the settings card of the first account', () => {
  const status = async (user: number) => (await call(user, 'GET', '/api/providers/claude/auth/status')).body.data;

  it('is not linked while new chats run on an extra key', async () => {
    const user = member('card');
    const id = await addKey(user, 'vendor:anthropic', 'Extra', 'sk-card');
    const { ownAccount, credential } = await status(user);
    assert.deepEqual([ownAccount, credential], [{ linked: false, kind: null }, { id, label: 'Extra', kind: 'api_key', ownerUsername: null }]);
  });

  it('is linked as soon as its main key is saved', async () => {
    const user = member('main-key');
    const saved = await call(user, 'PUT', '/api/providers/company/anthropic/key', { apiKey: 'sk-ant-main-key' });
    assert.equal(saved.status, 200, saved.text);
    const first = (await call(user, 'GET', '/')).body.data.own.find((row: any) => row.id === `p${user}-claude`);
    assert.deepEqual([first.linked, first.kind], [true, 'api_key'], saved.text);
    assert.deepEqual((await status(user)).ownAccount, { linked: true, kind: 'api_key' });
    assert.equal(newChat(user), `p${user}-claude`);
  });

  it('with the feature off the status says none of it, and a first key still asks for the mode', async () => {
    flag(false);
    try {
      const user = member('flag-off');
      const saved = await call(user, 'PUT', '/api/providers/company/anthropic/key', { apiKey: 'sk-ant-flag-off' });
      assert.equal(saved.body.data.slots.find((slot: any) => slot.provider === 'claude').outcome, 'mode_unset');
      const data = await status(user);
      assert.deepEqual(['ownAccount' in data, 'credential' in data], [false, false]);
      assert.equal(newChat(user).reason, 'not_linked');
    } finally { flag(true); }
  });
});

it('no answer of this suite carried a key', () => {
  for (const text of answers) assert.doesNotMatch(text, /sk-(only|office|one|two|card|paid|ant-)|glm-(1|2|first|second|office|mine|paid|shared)/);
});
