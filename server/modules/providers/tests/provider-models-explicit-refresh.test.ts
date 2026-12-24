/**
 * B-2133: an explicit refresh (`bypassCache`) makes one real attempt for its member even while the
 * breaker is open; opening the picker and background refreshes keep respecting it.
 */
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, before, beforeEach, test } from 'node:test';

import { __resetAntigravityCatalogCircuit, getAntigravityModelCatalog } from '@/modules/providers/list/antigravity/antigravity-catalog.client.js';
import { __resetAgyModelsCliCircuit, __setAgyModelsRunnerForTests } from '@/modules/providers/list/antigravity/antigravity-models-cli.client.js';
import { AntigravityProviderModels } from '@/modules/providers/list/antigravity/antigravity-models.provider.js';
import {
  createProviderModelsService, PROVIDER_MODELS_DEGRADED_CACHE_TTL_MS,
} from '@/modules/providers/services/provider-models.service.js';
import { VendorCatalogClient } from '@/modules/providers/shared/vendor/vendor-catalog.client.js';
import { VendorModelsProvider } from '@/modules/providers/shared/vendor/vendor-models.provider.js';
import { userConfigDir } from '@/services/isolation/provision-user-dirs.js';
import type { IProviderModels } from '@/shared/interfaces.js';
import type { ProviderModelsDefinition } from '@/shared/types.js';

const MEMBER = 41;
const OTHER = 42;
const fallback: ProviderModelsDefinition = { OPTIONS: [{ value: 'fallback', label: 'fallback' }], DEFAULT: 'fallback' };
const realFetch = globalThis.fetch;

let root = '';
let files = 0;
let clock = 0;
before(async () => { root = await mkdtemp(path.join(os.tmpdir(), 'provider-explicit-refresh-')); });
after(() => rm(root, { recursive: true, force: true }));
beforeEach(() => {
  clock = 0;
  __resetAgyModelsCliCircuit();
  __resetAntigravityCatalogCircuit();
  globalThis.fetch = (async () => { throw new Error('no network in this suite'); }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
  __setAgyModelsRunnerForTests(null);
});

const createReader = (models: IProviderModels) => {
  const service = createProviderModelsService({
    cachePath: path.join(root, `cache-${files += 1}.json`),
    now: () => clock,
    runCatalogProbe: async (_provider, _user, _principal, probe) => probe(),
    resolveProvider: () => ({ models }),
  });
  return async (user: number, bypassCache = false) =>
    (await service.getProviderModels('antigravity', { bypassCache }, user)).models;
};
const settle = () => new Promise((resolve) => { setTimeout(resolve, 20); });

/** `agy models`, down until `up` is set; counts the runs of each member. */
const fakeAgy = () => {
  const state = { up: false, runs: { [MEMBER]: 0, [OTHER]: 0 } as Record<number, number> };
  __setAgyModelsRunnerForTests(async (env) => {
    state.runs[env.HOME === userConfigDir(OTHER, '') ? OTHER : MEMBER] += 1;
    return state.up ? 'live\tLive' : null;
  });
  return state;
};

test('retry after recovery: one attempt, and the live list', async () => {
  const agy = fakeAgy();
  const read = createReader(new AntigravityProviderModels());
  for (let i = 0; i < 3; i += 1) await read(MEMBER, true);
  agy.up = true;
  assert.equal((await read(MEMBER, true)).degraded, undefined);
  assert.equal(agy.runs[MEMBER], 4);
});

test('a failed explicit attempt leaves the breaker open for ordinary and background reads', async () => {
  const agy = fakeAgy();
  const read = createReader(new AntigravityProviderModels());
  for (let i = 0; i < 4; i += 1) await read(MEMBER, true);
  assert.equal(agy.runs[MEMBER], 4, 'the fourth press is a real attempt');
  agy.up = true;
  clock += PROVIDER_MODELS_DEGRADED_CACHE_TTL_MS + 1;
  assert.equal((await read(MEMBER)).degraded, true, 'served stale, refreshed in the background');
  await settle();
  assert.equal((await read(MEMBER)).degraded, true);
  assert.equal(agy.runs[MEMBER], 4, 'neither of them ran the command');
});

test('presses during a running attempt join it', async () => {
  const agy = fakeAgy();
  const read = createReader(new AntigravityProviderModels());
  for (let i = 0; i < 3; i += 1) await read(MEMBER, true);
  agy.up = true;
  const lists = await Promise.all([read(MEMBER, true), read(MEMBER, true), read(MEMBER, true)]);
  assert.ok(lists.every((list) => list.degraded === undefined));
  assert.equal(agy.runs[MEMBER], 4);
});

test('one member pressing changes nothing for another whose breaker is open', async () => {
  const agy = fakeAgy();
  const models = new AntigravityProviderModels();
  const read = createReader(models);
  for (const user of [MEMBER, OTHER]) for (let i = 0; i < 3; i += 1) await read(user, true);
  agy.up = true;
  await read(MEMBER, true);
  assert.equal((await createReader(models)(OTHER)).degraded, true);
  assert.equal(agy.runs[OTHER], 3);
});

/** Fails three times on the network, then recovers; returns the count of requests. */
const failingNetwork = () => {
  const state = { up: false, requests: 0 };
  globalThis.fetch = (async () => {
    state.requests += 1;
    return state.up ? Response.json({ data: [{ id: 'live' }], models: [{ id: 'live' }] }) : new Response('{}', { status: 503 });
  }) as typeof fetch;
  return state;
};

test('the vendor reader: explicit passes, a failed one leaves it open, ordinary does not pass', async () => {
  const network = failingNetwork();
  const models = new VendorModelsProvider({
    provider: 'kimi',
    fallback,
    catalog: new VendorCatalogClient({ provider: 'kimi', modelsUrl: 'https://vendor.invalid/v1/models', getApiKey: () => 'key', fallback }),
  });
  const read = createReader(models);
  for (let i = 0; i < 4; i += 1) assert.equal((await read(MEMBER, true)).degraded, true);
  assert.equal(network.requests, 4, 'the fourth press is a real attempt');
  network.up = true;
  assert.equal((await createReader(models)(MEMBER)).degraded, true, 'an ordinary read is blocked');
  assert.equal(network.requests, 4);
  assert.equal((await read(MEMBER, true)).DEFAULT, 'live');
});

test('the Antigravity network reader: same rule', async () => {
  const { mkdir, writeFile } = await import('node:fs/promises');
  const dir = userConfigDir(MEMBER, '.gemini/antigravity-cli');
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'antigravity-oauth-token'), JSON.stringify({ token: { access_token: 'fixture' } }));
  const network = failingNetwork();
  for (let i = 0; i < 3; i += 1) await getAntigravityModelCatalog(MEMBER);
  assert.equal(network.requests, 3);
  network.up = true;
  assert.equal((await getAntigravityModelCatalog(MEMBER)).degraded, true);
  assert.equal(network.requests, 3);
  assert.equal((await getAntigravityModelCatalog(MEMBER, { explicitRefresh: true })).degraded, undefined);
  assert.equal(network.requests, 4);
});
