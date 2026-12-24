/**
 * ADR-273 P3 §4 and §3.8 in the owner's words: under every harness the picker names the credential
 * its models run on, lists the others I may choose (mine first, then the shared ones by who shares
 * them) with their state, shows the models of the one I pick, and reads the usage of each one.
 * With the feature off every answer is what it was. Runner: node:test, sandboxed HOME.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it, mock } from 'node:test';

import { createCredentialsApi } from '@/routes/__tests__/credentials-api.harness.js';

// The launch-permission gateway has its own suites (it needs a sealed release manifest); here its two
// provider reads are admitted, so the answers below are about the credential only.
mock.module('@/modules/execution-permissions/runtime-catalog.js', {
  namedExports: { runAuthorizedProviderCatalog: (_provider: unknown, _user: unknown, _principal: unknown, load: () => unknown) => load() },
});
mock.module('@/modules/execution-permissions/in-process-read.js', {
  namedExports: {
    IN_PROCESS_READ_MAX_BODY_BYTES: 1_048_576,
    runAuthorizedInProcessRead: async (_scope: unknown, { url, headers }: { url: string, headers: Record<string, string> }) => {
      const response = await fetch(url, { headers });
      return { kind: 'response', status: response.status, body: await response.text() };
    },
  },
});

const api = await createCredentialsApi('picker', { providerRoutes: true });
const { call, member, flag, addKey, database } = api;
const { credentialRegistryDb, participantsDb, sessionsDb } = database;
const { setProviderKey } = await import('@/services/isolation/provider-secrets-store.js');

const noura = member('noura');
const hadeel = member('hadeel');

/** The vendor's own answers: one model and one quota window named after the key that asked. */
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input instanceof Request ? input.url : input);
  if (url.startsWith('http://127.0.0.1')) return realFetch(input, init);
  const key = (new Headers(init?.headers).get('authorization') ?? '').replace('Bearer ', '');
  if (url.includes('/quota/limit')) {
    return Response.json({ data: { level: key, limits: [{ type: 'TOKENS_LIMIT', percentage: 10, nextResetTime: Date.now() + 3_600_000, unit: 3, number: 5 }] } });
  }
  return Response.json({ data: [{ id: `model-of-${key}` }] });
}) as typeof fetch;

const models = async (user: number, query = '', provider = 'glm') => {
  const answer = await call(user, 'GET', `/api/providers/${provider}/models${query}`);
  assert.equal(answer.status, 200, answer.text);
  return answer.body.data;
};
const values = (data: any): string[] => data.models.OPTIONS.map((option: { value: string }) => option.value);
const shape = (data: any) => data.credentials.map((row: any) => [row.id, row.label, row.isOwn, row.owner?.username ?? null, row.state]);

let work = ''; let home = ''; let hidden = '';
before(async () => {
  process.env.NASSAJ_UNIFIED_VENDOR_KEYS = '1';
  flag(true);
  setProviderKey(noura, 'glm', 'glm-first');
  work = await addKey(noura, 'glm', 'Work', 'glm-work');
  home = await addKey(noura, 'glm', 'Home', 'glm-home');
  hidden = await addKey(noura, 'glm', 'Private', 'glm-private');
  for (const id of [work, home]) await call(noura, 'PUT', `/${id}/grantees`, { userIds: [hadeel] });
});
after(async () => {
  globalThis.fetch = realFetch;
  flag(false); delete process.env.NASSAJ_UNIFIED_VENDOR_KEYS;
  await api.close();
});

describe('the picker of one harness', () => {
  it('names the credential in use and lists the others, mine first', async () => {
    const data = await models(noura);
    assert.deepEqual(shape(data), [
      [`p${noura}-glm`, 'GLM 1', true, null, 'usable'], [work, 'Work', true, null, 'usable'],
      [home, 'Home', true, null, 'usable'], [hidden, 'Private', true, null, 'usable'],
    ]);
    assert.deepEqual([data.activeCredentialId, data.activeSource, data.switching], [`p${noura}-glm`, 'own_primary', 'free']);
    assert.deepEqual(values(data), ['model-of-glm-first']);
  });

  it('shows the models of the credential I pick, and remembers each list apart', async () => {
    assert.deepEqual(values(await models(noura, `?credential=${work}`)), ['model-of-glm-work']);
    const data = await models(noura, `?credential=${home}`);
    assert.deepEqual([values(data), data.activeCredentialId, data.activeSource], [['model-of-glm-home'], home, 'request']);
    assert.deepEqual(values(await models(noura)), ['model-of-glm-first']);
  });

  it('follows the default for a new chat and the pin for an existing one', async () => {
    await call(noura, 'PUT', '/api/credential-defaults/glm', { credentialId: work });
    credentialRegistryDb.pinSession('chat-home', noura, 'glm', home);
    const fresh = await models(noura);
    assert.deepEqual([fresh.activeCredentialId, fresh.activeSource, values(fresh)], [work, 'default', ['model-of-glm-work']]);
    const pinned = await models(noura, '?session=chat-home');
    assert.deepEqual([pinned.activeCredentialId, pinned.activeSource, values(pinned)], [home, 'session', ['model-of-glm-home']]);
    const other = await models(hadeel, '?session=chat-home');
    assert.notEqual(other.activeSource, 'session', 'a pin is read for its own writer only');
  });

  it('a grantee sees the two shared ones by name and by who shares them, and nothing else of the owner', async () => {
    const data = await models(hadeel);
    assert.deepEqual(shape(data), [
      [`p${hadeel}-glm`, 'GLM 1', true, null, 'not_linked'],
      [work, 'Work', false, 'noura', 'usable'], [home, 'Home', false, 'noura', 'usable'],
    ]);
    assert.deepEqual(values(await models(hadeel, `?credential=${work}`)), ['model-of-glm-work']);
    const refused = await call(hadeel, 'GET', `/api/providers/glm/models?credential=${hidden}`);
    assert.deepEqual([refused.status, refused.body.error.code], [404, 'CREDENTIAL_NOT_FOUND']);
  });

  it('a credential of another provider is refused by name', async () => {
    const refused = await call(noura, 'GET', `/api/providers/glm/models?credential=p${noura}-kimi`);
    assert.deepEqual([refused.status, refused.body.error.code], [400, 'CREDENTIAL_UNIT_MISMATCH']);
  });

  it('an engine used inside the Claude body offers the member\'s own keys only', async () => {
    const data = await models(hadeel, '?body=claude');
    assert.deepEqual(shape(data).map((row: string[]) => row[0]), [`p${hadeel}-glm`]);
    const refused = await call(hadeel, 'GET', `/api/providers/glm/models?body=claude&credential=${work}`);
    assert.equal(refused.body.error.code, 'CREDENTIAL_NOT_FOUND');
  });

  it('a chat whose shared credential was revoked shows it as lost, with what it falls back to', async () => {
    setProviderKey(hadeel, 'glm', 'glm-hadeel');
    credentialRegistryDb.pinSession('chat-shared', hadeel, 'glm', home);
    await call(noura, 'DELETE', `/${home}/grantees/${hadeel}`);
    const data = await models(hadeel, '?session=chat-shared');
    assert.deepEqual([data.activeCredentialId, data.activeSource, data.fallbackCredentialId], [home, 'session', `p${hadeel}-glm`]);
    const lost = data.credentials.find((row: any) => row.id === home);
    assert.deepEqual([lost.state, lost.reason, lost.label, lost.kind, lost.owner?.username], ['lost', 'grant_unavailable', 'GLM', 'api_key', 'noura']);
    await call(noura, 'PUT', `/${home}/grantees`, { userIds: [hadeel] });
  });

  it('B-2133: failures of the Antigravity account I left do not hide the list of the one I choose', async () => {
    const { __setAgyModelsRunnerForTests } = await import('@/modules/providers/list/antigravity/antigravity-models-cli.client.js');
    const open = async () => values(await models(hadeel, '', 'antigravity'));
    try {
      __setAgyModelsRunnerForTests(async () => null);
      for (let attempt = 0; attempt < 3; attempt += 1) await models(hadeel, '?bypassCache=true', 'antigravity');
      __setAgyModelsRunnerForTests(async () => 'agy-live\tAgy live');
      assert.ok(!(await open()).includes('agy-live'), 'opening the picker does not retry');
      const chosen = await call(hadeel, 'PUT', '/api/credential-defaults/gemini', { credentialId: `p${hadeel}-gemini` });
      assert.equal(chosen.status, 200, chosen.text);
      assert.deepEqual(await open(), ['auto', 'agy-live']);
    } finally {
      __setAgyModelsRunnerForTests(null);
    }
  });

  it('B-2133: after three failed reads, "Try again" or a finished sign-in brings the live list at once', async () => {
    const { __setAgyModelsRunnerForTests } = await import('@/modules/providers/list/antigravity/antigravity-models-cli.client.js');
    const lina = member('lina');
    const tryAgain = async () => values(await models(lina, '?bypassCache=true', 'antigravity'));
    let signedIn = false;
    try {
      __setAgyModelsRunnerForTests(async () => (signedIn ? 'agy-live\tAgy live' : null));
      for (let attempt = 0; attempt < 3; attempt += 1) assert.ok(!(await tryAgain()).includes('agy-live'));
      signedIn = true;
      assert.deepEqual(await tryAgain(), ['auto', 'agy-live']);
    } finally {
      __setAgyModelsRunnerForTests(null);
    }
  });

  it('a chat whose own credential was deleted falls back to nothing: choose another', async () => {
    const gone = await addKey(noura, 'glm', 'Gone', 'glm-gone');
    credentialRegistryDb.pinSession('chat-gone', noura, 'glm', gone);
    await call(noura, 'DELETE', `/${gone}`);
    const data = await models(noura, '?session=chat-gone');
    assert.deepEqual([data.activeCredentialId, data.fallbackCredentialId], [gone, null]);
    const lost = data.credentials.find((row: any) => row.id === gone);
    assert.deepEqual([lost.state, lost.label, lost.kind, lost.isOwn], ['lost', 'Gone', 'api_key', true]);
  });

  it('a chat whose last turn was refused says so again to its member, until the next turn or another account', async () => {
    const { WebSocketWriter } = await import('@/modules/websocket/services/websocket-writer.service.js');
    const { pinTurnCredential } = await import('@/services/isolation/session-credential-pin.js');
    const { providerRefusal } = await import('@/services/isolation/credential-rejection.js');
    const { resolveCredentialChoice } = await import('@/services/isolation/credential-choice.js');
    const socket = { userId: noura, readyState: 1, bufferedAmount: 0, send() {}, on() {}, once() {} };
    const writer = new WebSocketWriter(socket as never, noura);
    sessionsDb.insertDiscoveredSession({ sessionId: 'chat-refused', provider: 'glm', projectPath: '/tmp/refused' });
    participantsDb.recordSpawn('chat-refused', noura, { provider: 'glm', projectPath: '/tmp/refused' });
    database.projectMembersDb.add(database.projectsDb.getProjectPath('/tmp/refused')!.project_id, noura, 'member', noura); // ADR-282
    credentialRegistryDb.pinSession('chat-refused', noura, 'glm', home);
    const start = () => pinTurnCredential({ sessionId: 'chat-refused', credential: resolveCredentialChoice({ user: noura, unit: 'glm', sessionId: 'chat-refused' }), writer });
    const refuse = (words: string | null) => writer.send({ kind: 'error', provider: 'glm', sessionId: 'chat-refused', ...providerRefusal(words) });
    const rejected = async (user = noura, query = '?session=chat-refused') => (await models(user, query)).rejected;
    const credential = { id: home, label: 'Home', kind: 'api_key', ownerUsername: null };

    start();
    // Joined at run time: a whole key-shaped literal fails the secret corpus gate.
    refuse(`glm request failed (HTTP 401). key ${['sk-ant-api03', 'abcdefghijklmnopqrstuvwxyz0123456789ABCDEF'].join('-')}`);
    writer.send({ kind: 'complete', provider: 'glm', sessionId: 'chat-refused', exitCode: 1 });
    const { reason, ...rest } = await rejected();
    assert.deepEqual(rest, { code: 'credential_rejected', credential });
    assert.match(reason, /^glm request failed \(HTTP 401\)\. key /);
    assert.doesNotMatch(reason, /abcdefghijklm/);
    assert.equal(await rejected(hadeel), undefined, 'another member');
    assert.equal(await rejected(noura, ''), undefined, 'a new chat');
    start();
    assert.equal(await rejected(), undefined, 'the next turn');
    refuse(null);
    assert.deepEqual(await rejected(), { code: 'credential_rejected', credential }, 'a harness that gave no sentence');
    const moved = await call(noura, 'PUT', '/api/providers/glm/sessions/chat-refused/credential', { credentialId: work });
    assert.equal(moved.status, 200, moved.text);
    assert.equal(await rejected(), undefined, 'another account');
    refuse(null);
    flag(false);
    try { assert.equal(await rejected(), undefined, 'feature off'); } finally { flag(true); }
  });

  it('OpenCode shows its one credential, no choice, and which key serves its other models', async () => {
    process.env.NASSAJ_OPENCODE_SPAWN_VENDORS = '1';
    setProviderKey(noura, 'deepseek', 'ds-first');
    const data = await models(noura, '', 'opencode');
    delete process.env.NASSAJ_OPENCODE_SPAWN_VENDORS;
    assert.deepEqual([data.switching, shape(data)[0][0], data.activeCredentialId], ['none', `p${noura}-opencode`, `p${noura}-opencode`]);
    assert.ok(Object.values(data.modelCredentialIds).includes(`p${noura}-deepseek`));
    for (const [model, id] of Object.entries(data.modelCredentialIds)) {
      assert.ok(values(data).includes(model));
      assert.ok(id === null || data.credentials.some((row: any) => row.id === id));
    }
  });
});

describe('usage of each credential', () => {
  it('reads the quota of the credential named, with that credential\'s own key', async () => {
    const read = async (user: number, query: string) => (await call(user, 'GET', `/api/providers/glm/quota${query}`));
    const first = await read(noura, `?credential=p${noura}-glm`);
    assert.deepEqual([first.status, first.body.plan, first.body.credentialSource], [200, 'glm-first', { kind: 'own', credentialId: `p${noura}-glm` }], first.text);
    assert.equal((await read(noura, `?credential=${home}`)).body.plan, 'glm-home');
    const shared = await read(hadeel, `?credential=${work}`);
    assert.deepEqual([shared.body.plan, shared.body.credentialSource], ['glm-work', { kind: 'grant', ownerUserId: noura, credentialId: work }]);
    assert.equal((await read(noura, '')).body.plan, 'glm-work', 'no name: the one a new chat runs on');
    assert.equal((await read(hadeel, `?credential=${hidden}`)).body.code, 'CREDENTIAL_NOT_FOUND');
  });

  // The first credential shared with a member who never chose becomes their default, as today.
  it('the options list every credential the member may use', async () => {
    const answer = await call(hadeel, 'GET', '/api/providers/glm/quota/options');
    assert.deepEqual(answer.body.credentials.map((row: any) => [row.credentialId, row.isOwn, row.active, row.quota?.plan ?? null]),
      [[`p${hadeel}-glm`, true, false, 'glm-hadeel'], [work, false, true, 'glm-work'], [home, false, false, 'glm-home']], answer.text);
  });

  it('an API key of Claude or Codex has no subscription window and says so', async () => {
    const claudeKey = await addKey(noura, 'vendor:anthropic', 'Anthropic', 'sk-ant-api03-test');
    const usage = await call(noura, 'GET', `/api/providers/claude/usage?credential=${claudeKey}`);
    assert.deepEqual([usage.status, usage.body.availability, usage.body.code, usage.body.credentialId],
      [200, 'unknown', 'CLAUDE_API_KEY_NO_USAGE', claudeKey], usage.text);
    const own = await call(noura, 'GET', `/api/providers/claude/usage?credential=p${noura}-claude`);
    assert.deepEqual([own.body.source, own.body.code, own.body.credentialId], [{ kind: 'own' }, 'CLAUDE_NOT_LINKED', `p${noura}-claude`]);
    const options = await call(noura, 'GET', '/api/providers/claude/usage/options');
    assert.deepEqual(options.body.options.map((row: any) => row.credentialId), [`p${noura}-claude`, claudeKey]);
    const codexKey = await addKey(noura, 'codex', 'OpenAI', 'sk-codex');
    const quota = await call(noura, 'GET', `/api/providers/codex/quota?credential=${codexKey}`);
    assert.deepEqual([quota.status, quota.body.code], [404, 'PROVIDER_QUOTA_API_KEY']);
    assert.equal((await call(hadeel, 'GET', `/api/providers/claude/usage?credential=${claudeKey}`)).body.code, 'CREDENTIAL_NOT_FOUND');
  });
});

describe('flag off', () => {
  it('every answer keeps its shape and the new parameters change nothing', async () => {
    flag(false);
    try {
      const data = await models(noura, `?credential=${home}&session=chat-home&body=claude`);
      assert.deepEqual(Object.keys(data).sort(), ['cache', 'models', 'provider', 'revalidating']);
      assert.deepEqual(values(data), ['model-of-glm-first']);
      const quota = await call(noura, 'GET', `/api/providers/glm/quota?credential=${home}`);
      assert.deepEqual([quota.body.plan, quota.body.credentialSource], ['glm-first', { kind: 'own' }]);
      assert.equal((await call(noura, 'GET', '/api/providers/glm/quota/options')).status, 404);
      const options = await call(noura, 'GET', '/api/providers/claude/usage/options');
      assert.equal(options.body.options.length, 1);
      assert.equal('credentialId' in options.body.options[0], false);
    } finally { flag(true); }
  });
});

describe('secrets', () => {
  it('no answer carries a key', () => {
    for (const text of api.answers) assert.doesNotMatch(text.replace(/model-of-glm-\w+|"plan":"[^"]*"/g, ''), /glm-(first|work|home|private|hadeel|gone)|sk-(ant|codex)/);
  });
});
