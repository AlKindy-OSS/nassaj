/**
 * B-2133: `providerAccountChanged` forgets one member's catalogs of one provider, and fences the
 * reads that started on the old account, in the service and in the readers' own shared reads.
 */
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { createIdentityCircuit } from '@/modules/providers/list/antigravity/antigravity-identity-circuit.js';
import { providerOfCredentialUnit } from '@/modules/providers/services/provider-account-switch.service.js';
import { createProviderModelsService } from '@/modules/providers/services/provider-models.service.js';
import { VendorCatalogClient } from '@/modules/providers/shared/vendor/vendor-catalog.client.js';
import { GRANTABLE_UNITS } from '@/services/isolation/credential-principal.js';
import type { ProviderModelsDefinition } from '@/shared/types.js';

const list = (value: string): ProviderModelsDefinition => ({ OPTIONS: [{ value, label: value }], DEFAULT: value });

let root = '';
let files = 0;
before(async () => { root = await mkdtemp(path.join(os.tmpdir(), 'provider-account-changed-')); });
after(() => rm(root, { recursive: true, force: true }));

type Load = (userId: string | number | null) => Promise<ProviderModelsDefinition>;
const createService = (load: Load, cachePath = path.join(root, `cache-${files += 1}.json`)) => ({
  cachePath,
  service: createProviderModelsService({
    cachePath,
    runCatalogProbe: async (_provider, _user, _principal, probe) => probe(),
    resolveProvider: () => ({
      models: {
        getSupportedModels: (userId) => load(userId ?? null),
        getCurrentActiveModel: async () => ({ model: 'unused' }),
        changeActiveModel: async () => { throw new Error('unused'); },
      },
    }),
  }),
});

test('every grantable unit names its provider; gemini is antigravity', () => {
  assert.deepEqual(GRANTABLE_UNITS.map((unit) => providerOfCredentialUnit(unit)),
    ['claude', 'codex', 'antigravity', 'opencode', 'kimi', 'deepseek', 'glm']);
  assert.equal(providerOfCredentialUnit('constructor'), null);
});

test('a list still only on disk after a restart is dropped too, for that member and provider alone', async () => {
  let served = 'old';
  const { service, cachePath } = createService(async (userId) => list(`${served}-${userId}`));
  for (const user of [1, 11]) await service.getProviderModels('antigravity', {}, user);
  await service.getProviderModels('codex', {}, 1);

  served = 'new';
  const restarted = createService(async (userId) => list(`${served}-${userId}`), cachePath).service;
  await restarted.providerAccountChanged('antigravity', 1);
  assert.deepEqual(Object.keys(JSON.parse(await readFile(cachePath, 'utf8')).entries).sort(),
    ['antigravity::user:11', 'codex::user:1']);
  assert.equal((await restarted.getProviderModels('antigravity', {}, 1)).models.DEFAULT, 'new-1');
  assert.equal((await restarted.getProviderModels('antigravity', {}, 11)).models.DEFAULT, 'old-11');
  assert.equal((await restarted.getProviderModels('codex', {}, 1)).models.DEFAULT, 'old-1');
});

test('an old read that ends while the new one runs does not unregister the new one', async () => {
  const pending: Array<(models: ProviderModelsDefinition) => void> = [];
  const { service } = createService(() => new Promise((resolve) => { pending.push(resolve); }));
  const old = service.getProviderModels('antigravity', { bypassCache: true }, 1);
  await service.providerAccountChanged('antigravity', 1);
  const fresh = service.getProviderModels('antigravity', { bypassCache: true }, 1);
  pending[0](list('old'));
  await old;
  const joined = service.getProviderModels('antigravity', { bypassCache: true }, 1);
  assert.equal(pending.length, 2, 'the third read joins the second');
  pending[1](list('new'));
  assert.deepEqual([(await fresh).models.DEFAULT, (await joined).models.DEFAULT], ['new', 'new']);
  assert.equal((await service.getProviderModels('antigravity', {}, 1)).models.DEFAULT, 'new');
});

test('Codex dropping its catalog from inside its own read keeps the refreshed result', async () => {
  let reads = 0;
  const { service } = createService(async () => {
    reads += 1;
    await service.invalidateProviderModels('codex', 1);
    return list(`refreshed-${reads}`);
  });
  await service.getProviderModels('codex', {}, 1);
  assert.equal((await service.getProviderModels('codex', {}, 1)).models.DEFAULT, 'refreshed-1');
  assert.equal(reads, 1);
});

test('the breaker forgets one identity and ignores outcomes that started before', () => {
  const circuit = createIdentityCircuit(1, 1_000);
  circuit.recordFailure(1, 0);
  circuit.recordFailure(2, 0);
  const old = circuit.generation(1);
  circuit.forget('1');
  assert.deepEqual([circuit.isOpen(1, 1), circuit.isOpen(2, 1)], [false, true]);
  circuit.recordFailure(1, 1, old);
  assert.equal(circuit.isOpen(1, 2), false, 'a late failure is ignored');
  circuit.recordFailure(1, 2, circuit.generation(1));
  circuit.recordSuccess(1, old);
  assert.equal(circuit.isOpen(1, 3), true, 'a late success is ignored');
});

test('a vendor read begun with the old key is neither joined nor counted after the switch', async () => {
  const realFetch = globalThis.fetch;
  let requests = 0;
  const finish = new Map<string, (response: Response) => void>();
  globalThis.fetch = ((_url: unknown, init?: RequestInit) => new Promise<Response>((resolve) => {
    requests += 1;
    finish.set(new Headers(init?.headers).get('x-api-key') ?? '', resolve);
  })) as typeof fetch;
  let key = 'old-key';
  const client = new VendorCatalogClient({
    provider: 'kimi', modelsUrl: 'https://vendor.invalid/v1/models', getApiKey: () => key, fallback: list('fallback'),
  });
  const settle = () => new Promise((resolve) => { setImmediate(resolve); });
  const answer = (id: string) => Response.json({ data: [{ id }] });
  try {
    const old = client.getCatalog(1);
    await settle();
    client.forgetAccount(1);
    key = 'new-key';
    const fresh = client.getCatalog(1);
    await settle();
    finish.get('old-key')!(new Response('{}', { status: 401 }));
    assert.equal((await old).degraded, true);
    const joined = client.getCatalog(1);
    await settle();
    assert.equal(requests, 2, 'the third read joins the second');
    finish.get('new-key')!(answer('new-model'));
    assert.deepEqual([(await fresh).DEFAULT, (await joined).DEFAULT], ['new-model', 'new-model']);
  } finally {
    globalThis.fetch = realFetch;
  }
});
