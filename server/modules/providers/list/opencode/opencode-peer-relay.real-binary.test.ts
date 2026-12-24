/** Real CLI admission before any chat, including a turn delivered by the relay. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { after, it } from 'node:test';

import { removeSandbox, sandboxHome } from '../../tests/helpers/hermetic-sandbox.js';

import { OPENCODE_GEN2_ADAPTER } from './adapter/gen2/index.js';
import { OPENCODE_MAJOR_UNSUPPORTED_CODE, resolveOpenCodeAdapter } from './opencode-version-gate.js';

after(removeSandbox);

for (const [expected, binary] of [
  [1, process.env.NASSAJ_TEST_REAL_OPENCODE_BINARY],
  [2, process.env.NASSAJ_TEST_REAL_OPENCODE2_BINARY],
] as const) {
  it(`OpenCode ${expected}: real binary admission for a chat or relay turn`, { skip: !binary }, async (t) => {
    const admission = await resolveOpenCodeAdapter({
      resolveBinary: () => binary!,
      runVersion: async (cmd, args) => {
        assert.deepEqual(args, ['--version']);
        return execFileSync(cmd, args, {
          cwd: sandboxHome, encoding: 'utf8', timeout: 10_000,
          env: { HOME: sandboxHome, PATH: '/usr/bin:/bin', OPENCODE_DISABLE_AUTOUPDATE: '1' },
        }).trim();
      },
    }, new Map());
    if (expected === 1) {
      assert.equal(admission.adapter, null);
      assert.equal(admission.refusal?.code, OPENCODE_MAJOR_UNSUPPORTED_CODE);
      assert.match(admission.refusal?.installedVersion ?? '', /^1\./u);
      return;
    }
    assert.equal(admission.adapter, OPENCODE_GEN2_ADAPTER);
    t.diagnostic(`Session relay advertised by this adapter: ${admission.adapter?.launch.offersRelay}`);
  });
}
