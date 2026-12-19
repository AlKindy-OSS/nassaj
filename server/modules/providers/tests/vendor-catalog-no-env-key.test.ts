/**
 * vendor-catalog-no-env-key.test.ts — B-487: a member never lists models with
 * the operator's environment key.
 *
 * The kimi/deepseek/glm catalog clients read `process.env.<VENDOR>_API_KEY`
 * before the per-member key store, so any caller without a key of their own
 * enumerated the vendor's catalog with the operator's credential. With the env
 * var set and no member key, the client must send no request at all and serve
 * its built-in fallback.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { ANONYMOUS_CATALOG_IDENTITY } from '@/modules/providers/shared/vendor/vendor-catalog.client.js';
import { kimiCatalogClient } from '@/modules/providers/list/kimi/kimi-catalog.client.js';
import { deepseekCatalogClient } from '@/modules/providers/list/deepseek/deepseek-catalog.client.js';
import { glmCatalogClient } from '@/modules/providers/list/glm/glm-catalog.client.js';

const CASES = [
  { name: 'kimi', envVar: 'KIMI_API_KEY', client: kimiCatalogClient },
  { name: 'deepseek', envVar: 'DEEPSEEK_API_KEY', client: deepseekCatalogClient },
  { name: 'glm', envVar: 'GLM_API_KEY', client: glmCatalogClient },
] as const;

for (const { name, envVar, client } of CASES) {
  test(`${name} catalog ignores ${envVar} when the caller has no key`, async () => {
    const operatorKey = `operator-${name}-secret`;
    const originalEnv = process.env[envVar];
    const originalFetch = globalThis.fetch;
    const sentKeys: string[] = [];
    process.env[envVar] = operatorKey;
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      sentKeys.push(headers['x-api-key'] ?? headers.Authorization ?? '');
      return new Response(JSON.stringify({ data: [{ id: 'leaked-model' }] }), { status: 200 });
    }) as typeof fetch;

    try {
      await client.getCatalog(ANONYMOUS_CATALOG_IDENTITY);
      assert.deepEqual(sentKeys, [], `${name} fetched its catalog with the operator env key`);
    } finally {
      globalThis.fetch = originalFetch;
      if (originalEnv === undefined) delete process.env[envVar];
      else process.env[envVar] = originalEnv;
    }
  });
}
