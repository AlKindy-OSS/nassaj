/**
 * ADR-273 P2 acceptance (T-2260), in the owner's terms, at API level:
 *
 *   «نادر يضيف مفتاحين باسمين ويشارك هديل بالاثنين؛ هديل ترى اعتمادين كلٌّ باسمه واسم نادر؛
 *    يلغي نادر واحداً فيختفي وحده؛ والاعتماد الجديد لا يظهر لأحد قبل مشاركته».
 *
 * Drives the real router, repositories, gate and env builders over HTTP in a sandboxed HOME with a
 * throwaway DB (os.tmpdir(), run with TMPDIR=/var/tmp). Runner: node:test.
 */

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { getConnection } from '@/modules/database/index.js';
import { createCredentialsApi } from '@/routes/__tests__/credentials-api.harness.js';

const api = await createCredentialsApi('acceptance');
const { credentialsRouterReady, call, member, flag, runEnv } = api;

const nader = member('nader');
const hadeel = member('hadeel');
const stranger = member('stranger');

type Own = { id: string, unit: string, label: string, linked: boolean, grantees: Array<{ userId: number }> };
type Shared = { id: string, unit: string, label: string, owner: { userId: number, username: string }, kind: string };
type Overview = { enabled: boolean, own: Own[], shared: Shared[], members: Array<{ id: number }> };

const overview = async (user: number): Promise<Overview> => (await call(user, 'GET', '/')).body.data as Overview;
const extras = (list: Own[]) => list.filter((row) => row.id.startsWith('c'));

describe('ADR-273 P2: two named keys, shared one by one', () => {
  before(() => { assert.ok(credentialsRouterReady); flag(true); });
  after(async () => { flag(false); await api.close(); });

  const ids: Record<string, string> = {};

  it('a member adds two named keys; nobody else sees them', async () => {
    for (const [name, key] of [['مفتاح العمل', 'glm-work-key-0001'], ['مفتاح التجارب', 'glm-test-key-0002']]) {
      const created = await call(nader, 'POST', '/', { unit: 'glm', kind: 'api_key', displayName: name });
      assert.equal(created.status, 201);
      ids[name] = created.body.data.credential.id;
      const linked = await call(nader, 'PUT', `/${ids[name]}/secret`, { apiKey: key });
      assert.equal(linked.status, 200);
      assert.equal(linked.text.includes(key), false, 'the key is never echoed');
    }
    const mine = extras((await overview(nader)).own);
    assert.deepEqual(mine.map((row) => [row.label, row.linked, row.grantees.length]),
      [['مفتاح العمل', true, 0], ['مفتاح التجارب', true, 0]]);
    for (const other of [hadeel, stranger]) {
      const view = await call(other, 'GET', '/');
      assert.deepEqual(view.body.data.shared, [], 'invisible before sharing');
      for (const id of Object.values(ids)) assert.equal(view.text.includes(id), false);
    }
  });

  it('she shares both; the grantee sees two credentials, each by its name and the grantor', async () => {
    for (const id of Object.values(ids)) {
      assert.equal((await call(nader, 'PUT', `/${id}/grantees`, { userIds: [hadeel] })).status, 200);
    }
    const { shared } = await overview(hadeel);
    assert.deepEqual(shared.map((row) => [row.label, row.owner.username, row.unit, row.kind]).sort(), [
      ['مفتاح التجارب', 'nader', 'glm', 'api_key'],
      ['مفتاح العمل', 'nader', 'glm', 'api_key'],
    ]);
    assert.deepEqual((await overview(stranger)).shared, []);
  });

  it('the grantee runs on the shared key she chose, and only on that one', async () => {
    assert.equal((await call(hadeel, 'PUT', '/api/credential-defaults/glm', { credentialId: ids['مفتاح التجارب'] })).status, 200);
    assert.equal(runEnv(hadeel, 'glm').GLM_API_KEY, 'glm-test-key-0002');
    assert.equal((await call(hadeel, 'PUT', '/api/credential-defaults/glm', { credentialId: ids['مفتاح العمل'] })).status, 200);
    assert.equal(runEnv(hadeel, 'glm').GLM_API_KEY, 'glm-work-key-0001');
  });

  it('a credential of a removed harness stays stored and is shown to nobody', async () => {
    const db = getConnection();
    const id = `p${nader}-cursor`;
    db.prepare("INSERT INTO credentials (id, owner_user_id, unit, seq, is_primary) VALUES (?, ?, 'cursor', 1, 1)").run(id, nader);
    db.prepare('INSERT INTO credential_grants (credential_id, grantee_user_id) VALUES (?, ?)').run(id, hadeel);
    for (const user of [nader, hadeel]) assert.equal((await call(user, 'GET', '/')).text.includes(id), false);
    assert.equal((await call(nader, 'PATCH', `/${id}`, { displayName: 'x' })).status, 404);
    assert.equal((await call(nader, 'PUT', `/${id}/grantees`, { userIds: [] })).status, 404);
    const kept = db.prepare('SELECT COUNT(*) AS n FROM credential_grants WHERE credential_id = ?').get(id) as { n: number };
    assert.equal(kept.n, 1);
  });

  it('revoking one removes only that one', async () => {
    const revoked = await call(nader, 'DELETE', `/${ids['مفتاح العمل']}/grantees/${hadeel}`);
    assert.equal(revoked.status, 200);
    assert.deepEqual((await overview(hadeel)).shared.map((row) => row.label), ['مفتاح التجارب']);
    assert.throws(() => runEnv(hadeel, 'glm'), { code: 'CREDENTIAL_NOT_LINKED' },
      'the revoked choice never moves her onto the other shared key');
  });
});
