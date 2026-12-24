import assert from 'node:assert/strict';
import test, { mock } from 'node:test';
import path from 'node:path';
import os from 'node:os';

import type { CredentialHandle } from '@/services/isolation/credential-choice.js';

const calls: unknown[] = [];
mock.module('@/services/isolation/multi-credentials-flag.js', { namedExports: { multiCredentialsEnabled: () => true } });
mock.module('@/services/isolation/resolve-provider-env.js', { namedExports: {
  resolveProviderEnv: () => { throw new Error('unexpected process launch'); },
  resolveCatalogEnv: (_user: unknown, _provider: unknown, _env: unknown, credential: unknown) => {
    calls.push(credential);
    if (_user === 9) return { TEST_ACCOUNT: (credential as CredentialHandle).credentialId };
    return null;
  },
} });

test('B-2159: the CLI and HTTP fallback use the pinned account and cache separately', async () => {
  const { createProviderModelsService } = await import('@/modules/providers/services/provider-models.service.js');
  const { AntigravityProviderModels } = await import('../antigravity-models.provider.js');
  const service = createProviderModelsService({
    cachePath: path.join(os.tmpdir(), 'agy-account-cache.json'),
    runCatalogProbe: async (_provider, _userId, _principal, probe) => probe(),
    resolveProvider: () => ({ models: new AntigravityProviderModels() }),
  });
  const first = { unit: 'gemini', credentialId: 'first' } as CredentialHandle;
  const second = { unit: 'gemini', credentialId: 'second' } as CredentialHandle;
  for (const credential of [first, second, first]) await service.getProviderModels('antigravity', { credential }, 7);
  assert.deepEqual(calls, [first, first, second, second]);
});

test('B-2159: failed probes on one account do not suppress a second account', async () => {
  const { AntigravityProviderModels } = await import('../antigravity-models.provider.js');
  const adapter = new AntigravityProviderModels();
  const first = { unit: 'gemini', credentialId: 'first' } as CredentialHandle;
  const second = { unit: 'gemini', credentialId: 'second' } as CredentialHandle;
  for (let n = 0; n < 3; n++) await adapter.getSupportedModels(8, first);
  calls.length = 0;
  await adapter.getSupportedModels(8, second);
  assert.deepEqual(calls, [second, second]);
  adapter.forgetAccount(8);
  calls.length = 0;
  await adapter.getSupportedModels(8, first);
  assert.deepEqual(calls, [first, first]);
});

test('B-2159: three failed CLI runs cool down only the failing account', async () => {
  const { readAntigravityModelsFromCli, __setAgyModelsRunnerForTests, forgetAgyModelsCliAccount }
    = await import('../antigravity-models-cli.client.js');
  const launched: (string | undefined)[] = [];
  const first = { unit: 'gemini', credentialId: 'first' } as CredentialHandle;
  const second = { unit: 'gemini', credentialId: 'second' } as CredentialHandle;
  __setAgyModelsRunnerForTests(async env => {
    launched.push(env.TEST_ACCOUNT);
    return env.TEST_ACCOUNT === 'second' ? 'Gemini 3.5 Flash (Medium)\n' : null;
  });
  try {
    for (let i = 0; i < 3; i++) assert.equal(await readAntigravityModelsFromCli(9, {}, first), null);
    assert.deepEqual(launched, ['first', 'first', 'first']);
    const catalog = await readAntigravityModelsFromCli(9, {}, second);
    assert.ok(catalog?.OPTIONS.some(model => model.label === 'Gemini 3.5 Flash (Medium)'));
    assert.equal(await readAntigravityModelsFromCli(9, {}, first), null);
    assert.deepEqual(launched, ['first', 'first', 'first', 'second']);
  } finally {
    __setAgyModelsRunnerForTests(null);
    forgetAgyModelsCliAccount(9);
  }
});
