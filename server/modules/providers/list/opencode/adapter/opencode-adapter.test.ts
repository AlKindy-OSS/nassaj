/** ADR-268: only known, supported generations may run. */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { OPENCODE_MAJOR_UNSUPPORTED_CODE, resolveOpenCodeAdapter } from '../opencode-version-gate.js';

import { openCodeCredentialsFor } from './credentials.js';
import { OPENCODE_GEN2_ADAPTER } from './gen2/index.js';
import { openCodeAdapterFor } from './opencode-adapter.js';

test('only the supported engine runs and unknown engines have no credential fallback', () => {
  assert.equal(openCodeAdapterFor(2), OPENCODE_GEN2_ADAPTER);
  for (const major of [null, 0, 1, 3, 10]) {
    assert.equal(openCodeAdapterFor(major), null, `major ${major}`);
    assert.throws(() => openCodeCredentialsFor({ generation: major } as never), /unsupported/u);
  }
});

function gateDeps(output: string | null) {
  return {
    resolveBinary: () => '/home/op/.opencode/bin/opencode',
    runVersion: async () => output,
    fileKey: () => null,
  };
}

test('the installed binary selects the adapter or the typed refusal', async () => {
  for (const output of ['opencode v2.6.4\n', '2.6.4']) {
    const admission = await resolveOpenCodeAdapter(gateDeps(output), new Map());
    assert.equal(admission.refusal, null, output);
    assert.equal(admission.adapter, OPENCODE_GEN2_ADAPTER);
  }
  for (const output of [null, 'unknown', '1.19.6', '0.1.0', 'opencode v3.0.0']) {
    const refused = await resolveOpenCodeAdapter(gateDeps(output), new Map());
    assert.equal(refused.adapter, null, String(output));
    assert.equal(refused.refusal?.code, OPENCODE_MAJOR_UNSUPPORTED_CODE);
  }
});
