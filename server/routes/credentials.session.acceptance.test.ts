/**
 * ADR-273 P3 in the owner's words: two chats, each on a different credential; each keeps it after a
 * reload, a server restart and a new default; another credential sent with a message is refused and
 * changes nothing; a revoked shared credential returns the chat to the member's own or refuses it,
 * never to another one; a Codex chat offers a new chat instead of switching.
 * Real routers, registry, gate and pin writer in a sandboxed HOME. Runner: node:test.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

import { createCredentialsApi } from '@/routes/__tests__/credentials-api.harness.js';

const api = await createCredentialsApi('session', { providerRoutes: true });
const { call, member, flag, addKey, database, sandbox, userConfigDir } = api;
const { sessionsDb, participantsDb, credentialRegistryDb, getConnection } = database;

const { admitCredentialTurn, resolveModelRunEnv } = await import('@/services/isolation/credential-gate.js');
const { pinTurnCredential } = await import('@/services/isolation/session-credential-pin.js');
const { resolveCredentialChoice } = await import('@/services/isolation/credential-choice.js');

const PROJECT = path.join(sandbox, 'project');
const noura = member('noura');
const hadeel = member('hadeel');
const stranger = member('stranger');

/** One turn as an entry point and a harness run it: admission, then the pin at the first session id. */
function turn(user: number, provider: string, sessionId: string, options: { fresh?: boolean, credentialId?: string, writer?: any } = {}) {
  const admission = admitCredentialTurn({
    actor: user, provider, sessionId: options.fresh ? null : sessionId, requestedCredentialId: options.credentialId ?? null,
  });
  if (options.fresh) sessionsDb.insertDiscoveredSession({ sessionId, provider, projectPath: PROJECT });
  participantsDb.recordSpawn(sessionId, user, { provider, projectPath: PROJECT });
  pinTurnCredential({ sessionId, credential: admission, writer: options.writer ?? null });
  return admission;
}
const credentialUrl = (provider: string, sessionId: string) => `/api/providers/${provider}/sessions/${sessionId}/credential`;
const pinOf = (sessionId: string, user: number, unit: string) => credentialRegistryDb.getPin(sessionId, user, unit);

before(() => { fs.mkdirSync(PROJECT, { recursive: true }); process.env.NASSAJ_UNIFIED_VENDOR_KEYS = '1'; flag(true); });
after(async () => { flag(false); delete process.env.NASSAJ_UNIFIED_VENDOR_KEYS; await api.close(); });

describe('two chats, each on its own credential', () => {
  let first = ''; let second = '';
  before(async () => {
    first = await addKey(noura, 'glm', 'Work', 'glm-work');
    second = await addKey(noura, 'glm', 'Home', 'glm-home');
    turn(noura, 'glm', 'glm-chat-1', { fresh: true, credentialId: first });
    turn(noura, 'glm', 'glm-chat-2', { fresh: true, credentialId: second });
  });
  const keyOf = (sessionId: string) => resolveModelRunEnv(noura, 'glm', {}, 'chat', { sessionId }).GLM_API_KEY;

  it('each chat runs on the one chosen for it, whatever the default is', async () => {
    assert.deepEqual([keyOf('glm-chat-1'), keyOf('glm-chat-2')], ['glm-work', 'glm-home']);
    assert.equal((await call(noura, 'PUT', '/api/credential-defaults/glm', { credentialId: second })).status, 200);
    assert.deepEqual([keyOf('glm-chat-1'), keyOf('glm-chat-2')], ['glm-work', 'glm-home']);
    assert.equal(admitCredentialTurn({ actor: noura, provider: 'glm' }).credentialId, second, 'the default decides a new chat');
  });

  it('and still does after a server restart', async () => {
    database.closeConnection();
    await database.initializeDatabase();
    assert.deepEqual([keyOf('glm-chat-1'), keyOf('glm-chat-2')], ['glm-work', 'glm-home']);
  });

  it('another credential sent with a message is refused and the chat keeps its own', () => {
    assert.throws(() => turn(noura, 'glm', 'glm-chat-1', { credentialId: second }), { code: 'CREDENTIAL_PIN_MISMATCH', statusCode: 409 });
    assert.equal(pinOf('glm-chat-1', noura, 'glm'), first);
  });

  it('only the switch route moves it, for the writer of the chat and to a credential they may use', async () => {
    const url = credentialUrl('glm', 'glm-chat-1');
    assert.equal((await call(stranger, 'PUT', url, { credentialId: `p${stranger}-glm` })).status, 404);
    assert.equal((await call(noura, 'PUT', url, { credentialId: `c${'z'.repeat(20)}` })).body.error.code, 'CREDENTIAL_NOT_FOUND');
    assert.equal((await call(noura, 'PUT', url, { credentialId: `p${hadeel}-glm` })).body.error.code, 'CREDENTIAL_NOT_FOUND');
    assert.equal((await call(noura, 'PUT', url, { credentialId: `p${noura}-kimi` })).body.error.code, 'CREDENTIAL_UNIT_MISMATCH');
    assert.equal((await call(noura, 'PUT', url, {})).body.error.code, 'CREDENTIAL_BODY_INVALID');
    assert.equal(pinOf('glm-chat-1', noura, 'glm'), first);
    const switched = await call(noura, 'PUT', url, { credentialId: second });
    assert.deepEqual([switched.status, switched.body.data.credentialId, switched.body.data.unit], [200, second, 'glm'], switched.text);
    assert.equal(keyOf('glm-chat-1'), 'glm-home');
    assert.equal((await call(noura, 'PUT', url, { credentialId: first })).status, 200);
    const rows = getConnection().prepare("SELECT metadata FROM audit_log WHERE action = 'session_credential_pinned' ORDER BY rowid").all() as Array<{ metadata: string }>;
    assert.deepEqual(rows.map((row) => JSON.parse(row.metadata).source), ['turn', 'turn', 'switch', 'switch']);
  });

  it('a deleted own credential refuses its chat and asks to choose; the other chat is untouched', async () => {
    assert.equal((await call(noura, 'DELETE', `/${first}`)).status, 200);
    assert.throws(() => turn(noura, 'glm', 'glm-chat-1'), (error: any) => error.code === 'CREDENTIAL_NOT_LINKED'
      && error.details.reason === 'selected_credential_unavailable' && error.details.actions.includes('choose_credential'));
    assert.equal(keyOf('glm-chat-2'), 'glm-home');
    assert.equal((await call(noura, 'PUT', credentialUrl('glm', 'glm-chat-1'), { credentialId: second })).status, 200, 'choosing brings it back');
    assert.equal(keyOf('glm-chat-1'), 'glm-home');
  });
});

describe('a shared credential that is revoked', () => {
  it('returns the chat to the member\'s own credential with a notice, or refuses it; never another', async () => {
    const [shared, other] = [await addKey(noura, 'kimi', 'Shared', 'kimi-shared'), await addKey(noura, 'kimi', 'Other', 'kimi-other')];
    for (const id of [shared, other]) await call(noura, 'PUT', `/${id}/grantees`, { userIds: [hadeel] });
    turn(hadeel, 'kimi', 'kimi-chat', { fresh: true, credentialId: shared });
    await call(noura, 'DELETE', `/${shared}/grantees/${hadeel}`);
    assert.throws(() => turn(hadeel, 'kimi', 'kimi-chat'), { code: 'CREDENTIAL_NOT_LINKED' });
    const { setProviderKey } = await import('@/services/isolation/provider-secrets-store.js');
    setProviderKey(hadeel, 'kimi', 'kimi-own');
    const admission = turn(hadeel, 'kimi', 'kimi-chat');
    assert.deepEqual([admission.credentialId, admission.selectionLost?.reason], [`p${hadeel}-kimi`, 'grant_unavailable']);
    assert.equal(pinOf('kimi-chat', hadeel, 'kimi'), shared, 'the chat keeps naming what was lost');
  });
});

describe('a credential named with the message that cannot be used', () => {
  const named = (credentialId: string, more: object = {}) => admitCredentialTurn({ actor: hadeel, provider: 'deepseek', requestedCredentialId: credentialId, ...more });
  let shared = '';
  before(async () => {
    const { setProviderKey } = await import('@/services/isolation/provider-secrets-store.js');
    setProviderKey(hadeel, 'deepseek', 'deepseek-own');
    shared = await addKey(noura, 'deepseek', 'Shared', 'deepseek-shared');
    await call(noura, 'PUT', `/${shared}/grantees`, { userIds: [hadeel] });
  });
  const refusal = (credentialId: string, reason: string) => (error: any) => {
    assert.deepEqual([error.code, error.statusCode, error.details.reason, error.details.requestedCredentialId, error.details.actions[0]],
      ['CREDENTIAL_NOT_LINKED', 409, reason, credentialId, 'choose_credential']);
    return true;
  };

  it('is refused at once, never paid by the member\'s own; a stored schedule keeps the loss rule', async () => {
    const queued = named(shared);
    assert.equal(queued.credentialId, shared);
    await call(noura, 'DELETE', `/${shared}/grantees/${hadeel}`);
    assert.throws(() => named(shared), refusal(shared, 'selected_grant_unavailable'));
    assert.throws(() => named(shared, { admitted: queued }), refusal(shared, 'selected_grant_unavailable'), 'also when it was revoked while the turn waited');
    const scheduled = named(shared, { storedRequest: true });
    assert.deepEqual([scheduled.credentialId, scheduled.selectionLost?.reason], [`p${hadeel}-deepseek`, 'grant_unavailable']);
    const env = resolveModelRunEnv(hadeel, 'deepseek', {}, 'chat', { credential: scheduled });
    assert.equal(env.DEEPSEEK_API_KEY, 'deepseek-own', 'the launcher takes the admitted loss as it is');
  });

  it('is refused too when the chat is already pinned to it; the same chat without a name keeps the loss rule', async () => {
    await call(noura, 'PUT', `/${shared}/grantees`, { userIds: [hadeel] });
    turn(hadeel, 'deepseek', 'named-pinned-chat', { fresh: true, credentialId: shared });
    const chat = { sessionId: 'named-pinned-chat' };
    const queued = named(shared, chat);
    assert.deepEqual([queued.credentialId, queued.source], [shared, 'session']);
    await call(noura, 'DELETE', `/${shared}/grantees/${hadeel}`);
    assert.throws(() => named(shared, chat), refusal(shared, 'selected_grant_unavailable'));
    assert.throws(() => named(shared, { admitted: queued }), refusal(shared, 'selected_grant_unavailable'), 'also when it was revoked while the turn waited');
    for (const quiet of [turn(hadeel, 'deepseek', 'named-pinned-chat'), named(shared, { ...chat, storedRequest: true })]) {
      assert.deepEqual([quiet.credentialId, quiet.selectionLost?.reason], [`p${hadeel}-deepseek`, 'grant_unavailable']);
    }
  });

  it('is refused too when it belongs to another provider (an old pin sent after an engine change)', () => {
    assert.throws(() => named(`p${hadeel}-claude`), refusal(`p${hadeel}-claude`, 'selected_credential_unavailable'));
  });
});

describe('what the final frame says', () => {
  it('names what the turn ran on and why it left the chat\'s credential, once, to its writer', async () => {
    const { WebSocketWriter } = await import('@/modules/websocket/services/websocket-writer.service.js');
    const { setProviderKey } = await import('@/services/isolation/provider-secrets-store.js');
    const shared = await addKey(noura, 'glm', 'Frame', 'glm-frame');
    await call(noura, 'PUT', `/${shared}/grantees`, { userIds: [hadeel] });
    setProviderKey(hadeel, 'glm', 'glm-own');
    const frames: any[] = [];
    const socket = { userId: hadeel, readyState: 1, bufferedAmount: 0, send: (text: string) => { frames.push(JSON.parse(text)); }, on() {}, once() {} };
    const writer = new WebSocketWriter(socket as never, hadeel);
    const complete = (extra: object = {}) => writer.send({ kind: 'complete', provider: 'glm', sessionId: 'glm-frame', success: true, ...extra });
    const fields = () => { const { pinnedCredentialId, ranOnCredentialId, selectionLost } = frames.at(-1); return { pinnedCredentialId, ranOnCredentialId, selectionLost }; };

    turn(hadeel, 'glm', 'glm-frame', { fresh: true, credentialId: shared, writer });
    complete();
    assert.deepEqual(fields(), { pinnedCredentialId: shared, ranOnCredentialId: shared, selectionLost: undefined });
    await call(noura, 'DELETE', `/${shared}/grantees/${hadeel}`);
    turn(hadeel, 'glm', 'glm-frame', { writer });
    complete({ notStarted: true });
    assert.deepEqual(fields(), { pinnedCredentialId: shared, ranOnCredentialId: undefined, selectionLost: undefined }, 'a refused message ran on nothing');
    complete();
    assert.deepEqual(fields(), { pinnedCredentialId: shared, ranOnCredentialId: `p${hadeel}-glm`, selectionLost: { reason: 'grant_unavailable', credential: { id: shared, kind: 'api_key', label: 'GLM', ownerUsername: 'noura', formerShare: true } } });
    complete();
    assert.equal(fields().ranOnCredentialId, undefined, 'never repeated for a turn that did not report');
  });
});

describe('Codex and the harnesses with no choice', () => {
  it('a Codex chat offers a new chat instead of switching', async () => {
    const [first, second] = [await addKey(noura, 'codex', 'A', 'sk-codex-a'), await addKey(noura, 'codex', 'B', 'sk-codex-b')];
    turn(noura, 'codex', '11111111-1111-4111-8111-111111111111', { fresh: true, credentialId: first });
    const url = credentialUrl('codex', '11111111-1111-4111-8111-111111111111');
    const refused = await call(noura, 'PUT', url, { credentialId: second });
    assert.deepEqual([refused.status, refused.body.error.code, refused.body.error.details],
      [409, 'CREDENTIAL_SWITCH_NEEDS_NEW_CHAT', { action: 'start_new_chat', credentialId: second }]);
    assert.equal((await call(noura, 'PUT', url, { credentialId: first })).status, 200, 'its own credential is not a switch');
    assert.equal(pinOf('11111111-1111-4111-8111-111111111111', noura, 'codex'), first);
  });

  it('/btw on a Codex chat runs on the chat\'s credential, not on the default', async () => {
    const sid = '22222222-2222-4222-8222-222222222222';
    const id = await addKey(noura, 'codex', 'Btw', 'sk-codex-btw');
    turn(noura, 'codex', sid, { fresh: true, credentialId: id });
    const { spawnCodexSideQuery } = await import('@/services/codex-app-server.js');
    const governed: Array<string | undefined> = [];
    const errors: string[] = [];
    await spawnCodexSideQuery({ sessionId: sid, userId: noura, question: 'q' }, { onError: (_code: string, message: string) => { errors.push(message); } }, {
      governanceImpl: (_user: number, credential: { credentialId: string } | null) => { governed.push(credential?.credentialId); return { ok: false }; },
    });
    assert.deepEqual(governed, [id], errors.join());
  });

  it('OpenCode has one credential and no switch', async () => {
    sessionsDb.insertDiscoveredSession({ sessionId: 'ses_open', provider: 'opencode', projectPath: PROJECT });
    participantsDb.recordSpawn('ses_open', noura, { provider: 'opencode', projectPath: PROJECT });
    const answer = await call(noura, 'PUT', credentialUrl('opencode', 'ses_open'), { credentialId: `p${noura}-opencode` });
    assert.deepEqual([answer.status, answer.body.error.code], [409, 'CREDENTIAL_CHOICE_UNSUPPORTED']);
  });
});

describe('a provider that refuses the account', () => {
  /** What a harness sends when the provider itself refused, and errors that only sound like it. */
  const refused = { provider: 'glm', code: 'credential_rejected', content: 'refused', reason: 'glm request failed (HTTP 401).' };
  const others = [
    { provider: 'claude', code: 'spawn_failed', content: 'MCP server "github" failed: 401 Unauthorized' },
    { provider: 'codex', code: 'authentication_required', content: 'x' },
    { provider: 'opencode', content: 'curl: (22) The requested URL returned error: 401' },
    { provider: 'dsh', code: 'dsh_turn_failed', content: 'Invalid API key' },
  ];

  it('gets the account\'s name on every writer, and any other error keeps its code and words', async () => {
    const { WebSocketWriter } = await import('@/modules/websocket/services/websocket-writer.service.js');
    const { SSEStreamWriter } = await import('@/modules/account-wallet/sse-stream-writer.js');
    const { ResponseCollector } = await import('@/routes/agent-response-collector.js');
    const id = await addKey(noura, 'glm', 'Office', 'glm-refused-key');
    const report = { pinnedCredentialId: id, ranOnCredentialId: id };
    const seen: any[] = [];
    const socket = { userId: noura, readyState: 1, bufferedAmount: 0, send: (text: string) => { seen.push(JSON.parse(text)); }, on() {}, once() {} };
    const socketWriter = new WebSocketWriter(socket as never, noura);
    const sse = new SSEStreamWriter({ write: (text: string) => { const line = text.split('data: ')[1]; if (line) seen.push(JSON.parse(line)); return true; }, setHeader() {}, on() {}, end() {} } as never, noura);
    const collector = new ResponseCollector(noura as never);
    for (const writer of [socketWriter, sse, collector] as any[]) {
      const last = () => (writer === collector ? collector.getMessages().at(-1) : seen.at(-1)) as any;
      writer.noteTurnCredential('refused', report);
      writer.send({ kind: 'error', sessionId: 'refused', ...refused });
      assert.deepEqual(last(), { kind: 'error', sessionId: 'refused', ...refused, credential: { id, kind: 'api_key', label: 'Office', ownerUsername: null } });
      for (const other of others) {
        writer.send({ kind: 'error', sessionId: 'refused', ...other });
        assert.deepEqual(last(), { kind: 'error', sessionId: 'refused', ...other });
      }
    }
  });
});

describe('a chat that existed before the feature', () => {
  it('has no pin, follows the default, and gets one from what its next turn ran on', async () => {
    const id = await addKey(noura, 'deepseek', 'DS', 'ds-key');
    sessionsDb.insertDiscoveredSession({ sessionId: 'old-chat', provider: 'deepseek', projectPath: PROJECT });
    await call(noura, 'PUT', '/api/credential-defaults/deepseek', { credentialId: id });
    assert.equal(pinOf('old-chat', noura, 'deepseek'), null);
    turn(noura, 'deepseek', 'old-chat');
    assert.equal(pinOf('old-chat', noura, 'deepseek'), id);
  });
});

describe('flag off', () => {
  it('nothing is pinned, a pin is not read, and the switch route is refused', async () => {
    flag(false);
    try {
      fs.mkdirSync(userConfigDir(noura, '.claude'), { recursive: true });
      fs.writeFileSync(path.join(userConfigDir(noura, '.claude'), '.credentials.json'),
        JSON.stringify({ claudeAiOauth: { accessToken: 'a', refreshToken: 'r', expiresAt: Date.now() + 3_600_000 } }));
      turn(noura, 'claude', 'claude-off', { fresh: true });
      assert.equal(pinOf('claude-off', noura, 'claude'), null);
      const handle = resolveCredentialChoice({ user: noura, unit: 'glm', sessionId: 'glm-chat-1' });
      assert.equal(handle?.credentialId, `p${noura}-glm`);
      assert.equal('source' in (handle ?? {}), false);
      assert.equal((await call(noura, 'PUT', credentialUrl('glm', 'glm-chat-1'), { credentialId: `p${noura}-glm` })).body.error.code, 'MULTI_CREDENTIALS_OFF');
    } finally { flag(true); }
  });
});
