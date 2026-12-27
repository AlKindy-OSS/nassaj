/** Real CLI admission before any chat, including a turn delivered by the relay. */
import assert from 'node:assert/strict';
import { after, it } from 'node:test';

import { removeSandbox } from '../../tests/helpers/hermetic-sandbox.js';

import { OPENCODE_GEN2_ADAPTER } from './adapter/gen2/index.js';
import { resolveOpenCodeAdapter } from './opencode-version-gate.js';

after(removeSandbox);

for (const [expected, binary] of [
  [1, process.env.NASSAJ_TEST_REAL_OPENCODE_BINARY],
  [2, process.env.NASSAJ_TEST_REAL_OPENCODE2_BINARY],
] as const) {
  it(`OpenCode ${expected}: real binary admission for a chat or relay turn`, { skip: !binary }, async (t) => {
    const admission = await resolveOpenCodeAdapter({ resolveBinary: () => binary! });
    if (expected === 1) {
      assert.equal(admission.adapter, null);
      assert.equal(admission.refusal?.code, 'opencode_runtime_incompatible');
      return;
    }
    assert.equal(admission.adapter, OPENCODE_GEN2_ADAPTER);
    t.diagnostic(`Session relay advertised by this adapter: ${admission.adapter?.launch.offersRelay}`);
  });
}
