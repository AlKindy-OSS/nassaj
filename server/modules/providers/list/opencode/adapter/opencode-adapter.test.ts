import assert from 'node:assert/strict';
import { test } from 'node:test';

import { openCodeCredentialsFor } from './credentials.js';
import { OPENCODE_GEN2_ADAPTER } from './gen2/index.js';

test('there is one writable adapter and no fallback credential store', () => {
  assert.ok(openCodeCredentialsFor(OPENCODE_GEN2_ADAPTER));
  for (const generation of [null, 0, 1, 3, 10]) {
    assert.throws(() => openCodeCredentialsFor({ generation } as never), /unsupported/u);
  }
});
