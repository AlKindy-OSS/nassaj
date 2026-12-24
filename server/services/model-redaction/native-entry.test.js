import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it } from 'node:test';

import { buildHostSetDocument, ensureHostKey, writeHostSet, writeProvisionedMarker } from './host-fingerprint-set.js';
import { prepareCodexEntry } from './native-entry.js';

const source = path.resolve(import.meta.dirname, '../../assets/claude-hooks/model-secret-redact');

it('Codex masks a made-up credential without a core checkout or a system Node', { skip: process.platform === 'win32' }, async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "home x'y-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dir = path.join(home, '.config/nassaj/redaction');
  writeHostSet(dir, buildHostSetDocument({ key: ensureHostKey(dir), values: [] }));
  writeProvisionedMarker(dir);
  const options = { home, bundle: { verified: true, dir: source }, systemNode: path.join(home, 'absent'),
    cwd: home, userId: null, env: { HOME: home, PATH: '/usr/bin:/bin' } };
  const group = await prepareCodexEntry(options);
  assert.equal(group?.hooks[0].onFailure, 'block');
  assert.ok(group.hooks[0].command.includes(process.execPath));
  assert.ok(!group.hooks[0].command.includes('nassaj-service-gate'));
  assert.equal(await prepareCodexEntry({ ...options, bundle: { verified: false, dir: source } }), null);
  assert.equal(await prepareCodexEntry({ ...options, bundle: { verified: true, dir: home } }), null);
});

it('the installed Codex both replaces output and withholds it if the hook dies', {
  skip: process.env.NASSAJ_TEST_CODEX_REAL !== '1' || !process.env.NASSAJ_TEST_CODEX_BIN,
}, async () => {
  const { probeCodexRedaction } = await import('./codex-redaction-probe.js');
  const group = { matcher: 'Bash', hooks: [{ type: 'command', command: 'exit 0', timeout: 10, onFailure: 'block' }] };
  const trust = await probeCodexRedaction({ executablePath: process.env.NASSAJ_TEST_CODEX_BIN }, group);
  assert.equal(trust?.key, '/<session-flags>/config.toml:post_tool_use:0:0');
  assert.match(trust.hash, /^sha256:[a-f0-9]{64}$/u);
});

it('the real CLI masks the key with and without an existing policy post-hook', {
  skip: process.env.NASSAJ_TEST_CODEX_REAL !== '1' || !process.env.NASSAJ_TEST_CODEX_BIN,
}, async () => {
  const { prepareCodexRedaction } = await import('./codex-redaction-probe.js');
  const { createFixture, runTestTurn } = await import('../permission-parity/codex-policy-probe.js');
  const fixture = createFixture(os.tmpdir());
  const dir = path.join(fixture.env.HOME, '.config/nassaj/redaction');
  const executablePath = process.env.NASSAJ_TEST_CODEX_BIN;
  try {
    writeHostSet(dir, buildHostSetDocument({ key: ensureHostKey(dir), values: [] }));
    writeProvisionedMarker(dir);
    const token = 'ghp_' + 'abc123'.repeat(6);
    fs.writeFileSync(path.join(fixture.workspace, 'key'), 'APP=demo\nGITHUB_TOKEN=' + token);
    for (const lines of [[], ['features.hooks=true', 'hooks.PostToolUse=[{hooks=[{type="command",command="exit 0"}]}]']]) {
      const setup = await prepareCodexRedaction({ identity: { executablePath }, env: fixture.env,
        home: fixture.env.HOME, cwd: fixture.workspace, userId: null, bundle: { verified: true, dir: source }, lines });
      assert.ok(setup?.trust);
      const reads = [];
      await runTestTurn(executablePath, [], ['cat key'], fixture, { hookLines: setup.lines, observe: body => reads.push(body) });
      assert.ok(reads[1]?.includes('APP=demo'));
      assert.match(reads[1], /redacted:github-token/u);
      assert.ok(!reads.some(body => body.includes(token)));
    }
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});
