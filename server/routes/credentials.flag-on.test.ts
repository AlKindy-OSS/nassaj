/**
 * ADR-273: what the P2 review asked for before the flag turns on (I1–I3) and its hardening items.
 * Real router, repositories, gate and Codex homes in a sandboxed HOME with a throwaway DB.
 * Runner: node:test (TMPDIR=/var/tmp).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

import { createCredentialsApi } from '@/routes/__tests__/credentials-api.harness.js';

const api = await createCredentialsApi('flag-on');
const { call, member, flag, addKey, runEnv, database, sandbox, userConfigDir } = api;
const { getConnection, participantsDb, sessionsDb, credentialGrantsDb } = database;

const { codexCredentialHome } = await import('@/services/isolation/credential-extras.js');
const { resolveCredentialChoice } = await import('@/services/isolation/credential-choice.js');
const { registerWarmCredentialProcess } = await import('@/services/isolation/warm-credential-processes.js');
const { setVendorLedger } = await import('@/services/isolation/provider-secrets-store.js');
const { resolveBackgroundTaskEnv } = await import('@/modules/workflow-supervisor/background-env.js');

const owner = member('owner');
const grantee = member('grantee');

before(() => { process.env.NASSAJ_UNIFIED_VENDOR_KEYS = '1'; flag(true); });
after(async () => { flag(false); delete process.env.NASSAJ_UNIFIED_VENDOR_KEYS; await api.close(); });

const share = async (id: string) => assert.equal((await call(owner, 'PUT', `/${id}/grantees`, { userIds: [grantee] })).status, 200);

/** Runs `body` while a registry table cannot be read. */
function withBrokenRegistry(body: () => void): void {
  getConnection().exec('ALTER TABLE credential_defaults RENAME TO credential_defaults_gone');
  try { body(); } finally { getConnection().exec('ALTER TABLE credential_defaults_gone RENAME TO credential_defaults'); }
}

describe('I1: a grantee\'s Codex chat on a shared extra key gets its transcript path', () => {
  const PROJECT = path.join(sandbox, 'project');
  let home = '';
  const discover = (sessionId: string, jsonlPath: string) => {
    sessionsDb.insertDiscoveredSession({ sessionId, provider: 'codex', projectPath: PROJECT });
    participantsDb.recordSpawn(sessionId, grantee, { provider: 'codex', projectPath: PROJECT });
    fs.mkdirSync(path.dirname(jsonlPath), { recursive: true });
    fs.writeFileSync(jsonlPath, '{}\n');
    sessionsDb.refreshDiscoveredSession({ sessionId, provider: 'codex', projectPath: PROJECT, jsonlPath });
    return sessionsDb.getSessionById(sessionId)?.jsonl_path ?? null;
  };
  before(async () => {
    const id = await addKey(owner, 'codex', 'Shared codex', 'sk-codex-shared');
    await share(id);
    home = codexCredentialHome(owner, id);
  });

  it('fills it from that key\'s own sessions directory', () => {
    const file = path.join(home, 'sessions', '2026', 'rollout-a.jsonl');
    assert.equal(discover('11111111-1111-4111-8111-111111111111', file), file);
  });

  it('never from the rest of the owner\'s tree, another key\'s home, or a link out of the directory', async () => {
    const other = codexCredentialHome(owner, await addKey(owner, 'codex', 'Private codex', 'sk-codex-private'));
    assert.equal(discover('22222222-2222-4222-8222-222222222222', path.join(userConfigDir(owner, '.codex'), 'sessions', 'b.jsonl')), null);
    assert.equal(discover('33333333-3333-4333-8333-333333333333', path.join(other, 'sessions', 'c.jsonl')), null);
    assert.equal(discover('44444444-4444-4444-8444-444444444444', path.join(home, 'history', 'd.jsonl')), null);
    const outside = path.join(userConfigDir(owner, '.codex'), 'sessions');
    fs.symlinkSync(outside, path.join(home, 'sessions', 'planted'));
    assert.equal(discover('55555555-5555-4555-8555-555555555555', path.join(home, 'sessions', 'planted', 'e.jsonl')), null);
  });
});

describe('I2: a registry that cannot be read refuses, it never moves the member onto another credential', () => {
  it('flag on: the choice is lost and the run is refused, although the member has a first credential', () => {
    withBrokenRegistry(() => {
      assert.equal(resolveCredentialChoice({ user: grantee, unit: 'glm' })?.selectionLost?.reason, 'selected_credential_unavailable');
      assert.throws(() => runEnv(grantee, 'glm'), (error: any) => error.details.reason === 'selected_credential_unavailable');
    });
  });

  it('flag off: the registry is not read, so nothing changes', () => {
    flag(false);
    try {
      withBrokenRegistry(() => assert.equal(resolveCredentialChoice({ user: grantee, unit: 'glm' })?.selectionLost, undefined));
    } finally { flag(true); }
  });
});

describe('I3: a background task is gated on the credential it stored, not on the default', () => {
  const claude = (id: number, files: Record<string, unknown>) => {
    fs.mkdirSync(userConfigDir(id, '.claude'), { recursive: true });
    for (const [name, value] of Object.entries(files)) fs.writeFileSync(path.join(userConfigDir(id, '.claude'), name), JSON.stringify(value));
  };
  it('an api_key-mode default with no key does not refuse a task stored on a linked subscription', async () => {
    const { setLinkModeRecord } = await import('@/services/isolation/provider-secrets-store.js');
    claude(grantee, { '.credentials.json': { claudeAiOauth: { accessToken: 'a', refreshToken: 'r', expiresAt: Date.now() + 3_600_000 } } });
    claude(owner, { '.credentials.json': { claudeAiOauth: { accessToken: 'b', refreshToken: 's', expiresAt: Date.now() + 3_600_000 } } });
    setLinkModeRecord(owner, 'claude', { v: 1, mode: 'api_key', source: 'user', updatedAt: new Date().toISOString() });
    credentialGrantsDb.grant(owner, grantee, 'claude');
    credentialGrantsDb.select(grantee, 'claude', owner);
    assert.throws(() => resolveBackgroundTaskEnv(grantee, 'claude', {}), { code: 'LINK_MODE_KEY_MISSING' }, 'the default is refused');
    const env = resolveBackgroundTaskEnv(grantee, 'claude', {}, { credentialId: `p${grantee}-claude` });
    assert.equal(env.CLAUDE_CONFIG_DIR, userConfigDir(grantee, '.claude'));
    assert.throws(() => resolveBackgroundTaskEnv(owner, 'claude', {}, { credentialId: `p${owner}-claude` }), { code: 'LINK_MODE_KEY_MISSING' });
  });
});

describe('hardening', () => {
  it('a new key ends the warm processes still holding the old one, and no other', async () => {
    const [id, other] = [await addKey(owner, 'kimi', 'Rotated', 'kimi-old'), await addKey(owner, 'kimi', 'Kept', 'kimi-kept')];
    const ended: string[] = [];
    for (const [credentialId, userId] of [[id, owner], [id, grantee], [other, owner]] as const) {
      registerWarmCredentialProcess({ userId, unit: 'kimi', credentialId, expire: () => { ended.push(`${credentialId}:${userId}`); }, terminate: () => {} });
    }
    await call(owner, 'PUT', `/${id}/secret`, { apiKey: 'kimi-new' });
    assert.deepEqual(ended.sort(), [`${id}:${owner}`, `${id}:${grantee}`].sort());
  });

  it('invisible characters are refused in a name, except joiners between letters', async () => {
    for (const bad of ['a\u200Bb', 'a\uFEFFb', 'a\u00ADb', '\uD83D', '\u200Cab', 'ab\u200D', 'a \u200Db', '12\u200C3']) {
      const answer = await call(owner, 'POST', '/', { unit: 'glm', kind: 'api_key', displayName: bad });
      assert.deepEqual([answer.status, answer.body.error?.code], [400, 'CREDENTIAL_NAME_INVALID'], JSON.stringify(bad));
    }
    const good = await call(owner, 'POST', '/', { unit: 'glm', kind: 'api_key', displayName: 'می\u200Cخواهم' });
    assert.equal(good.status, 201, good.text);
  });

  it('a unit holds at most ten extra keys', async () => {
    const collector = member('collector');
    for (let index = 0; index < 10; index += 1) assert.equal((await call(collector, 'POST', '/', { unit: 'glm', kind: 'api_key' })).status, 201);
    const eleventh = await call(collector, 'POST', '/', { unit: 'glm', kind: 'api_key' });
    assert.deepEqual([eleventh.status, eleventh.body.error.code], [409, 'CREDENTIAL_LIMIT_REACHED']);
    assert.equal((await call(collector, 'POST', '/', { unit: 'kimi', kind: 'api_key' })).status, 201, 'per unit');
  });

  it('a Codex key whose ledger entry is lost is deleted only once its owner confirms', async () => {
    const id = await addKey(owner, 'codex', 'Lost ledger', 'sk-codex-lost');
    setVendorLedger(owner, 'openai', { v: 1, entries: [] });
    const refused = await call(owner, 'DELETE', `/${id}`);
    assert.deepEqual([refused.status, refused.body.error.code, refused.body.error.details], [409, 'CREDENTIAL_KEY_CHANGED_OUTSIDE', { confirmable: true }]);
    assert.equal((await call(grantee, 'DELETE', `/${id}?confirm=true`)).status, 404, 'the owner only');
    assert.equal((await call(owner, 'DELETE', `/${id}?confirm=true`)).status, 200);
    assert.equal(fs.readFileSync(path.join(codexCredentialHome(owner, id), 'auth.json'), 'utf8').includes('sk-codex-lost'), false);
  });

  it('stored extras can still be found and deleted while the flag is off', async () => {
    const user = member('leaver');
    const id = await addKey(user, 'glm', 'Old', 'glm-old');
    flag(false);
    try {
      const view = (await call(user, 'GET', '/')).body.data;
      assert.deepEqual([view.enabled, view.own, view.removable], [false, [], [{ id, unit: 'glm', label: 'Old' }]]);
      assert.equal((await call(grantee, 'DELETE', `/${id}`)).status, 404);
      const removed = await call(user, 'DELETE', `/${id}`);
      assert.equal(removed.status, 200);
      assert.equal('removable' in removed.body.data, false);
    } finally { flag(true); }
  });
});
