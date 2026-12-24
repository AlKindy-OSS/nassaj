/** ADR-273 S10: credential writes are limited per member, not per address. Runner: node:test. */
import assert from 'node:assert/strict';
import { after, it } from 'node:test';

import { createCredentialsApi } from '@/routes/__tests__/credentials-api.harness.js';

const api = await createCredentialsApi('limiter', { limitWrites: true });
after(async () => { api.flag(false); await api.close(); });

it('one member runs out of writes from any address; another member does not', async () => {
  api.flag(true);
  const [busy, calm] = [api.member('busy'), api.member('calm')];
  const write = (user: number) => api.call(user, 'POST', '/', { unit: 'nope', kind: 'api_key' });
  for (let index = 0; index < 30; index += 1) assert.equal((await write(busy)).status, 400);
  const limited = await write(busy);
  assert.deepEqual([limited.status, limited.body.code], [429, 'CREDENTIAL_RATE_LIMITED']);
  assert.equal((await write(calm)).status, 400);
});
