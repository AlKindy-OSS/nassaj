import { removeSandbox, sandboxRoot } from '../../tests/helpers/hermetic-sandbox.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';

import { OPENCODE_GEN2_ADAPTER } from './adapter/gen2/index.js';
import { resolveOpenCodeAdapter, probeOpenCodeRuntime } from './opencode-version-gate.js';

after(removeSandbox);

const file = path.join(sandboxRoot, 'binary');
const resolveBinary = () => file;
const passed = { verdict: 'passed', check: null } as const;
const failed = { verdict: 'failed', check: 'hello' } as const;
const unavailable = { verdict: 'not_run', check: 'scratch' } as const;

test('a missing binary is distinct from an incompatible one', async () => {
  const result = await resolveOpenCodeAdapter({ resolveBinary: () => { throw new Error('missing'); } });
  assert.equal(result.refusal?.code, 'opencode_not_found');
});

test('one isolated probe per digest, including concurrent requests; replacement revokes admission', async () => {
  fs.writeFileSync(file, 'unversioned compatible binary');
  let probes = 0;
  const probe = async () => { probes++; return passed; };
  const deps = { resolveBinary, probe };
  const [first, next] = await Promise.all([resolveOpenCodeAdapter(deps), resolveOpenCodeAdapter(deps)]);
  assert.equal(first.adapter, OPENCODE_GEN2_ADAPTER);
  assert.equal(next.adapter, first.adapter);
  assert.equal(first.current(), true);
  assert.equal(probes, 1);
  fs.writeFileSync(file, 'new incompatible build');
  assert.equal(first.current(), false);
  const rejected = await resolveOpenCodeAdapter({ resolveBinary, probe: async () => failed });
  assert.equal(rejected.refusal?.code, 'opencode_runtime_incompatible');
  assert.equal((await probeOpenCodeRuntime(file, async () => unavailable, true)).verdict, 'failed');
  const copy = path.join(sandboxRoot, 'moved');
  fs.copyFileSync(file, copy);
  assert.equal((await probeOpenCodeRuntime(copy, async () => passed)).verdict, 'failed');
});

test('a replacement during the probe never inherits the passed result', async () => {
  fs.writeFileSync(file, 'original');
  const result = await resolveOpenCodeAdapter({
    resolveBinary, probe: async () => { fs.writeFileSync(file, 'replacement'); return passed; },
  });
  assert.equal(result.adapter, null);
  assert.equal(result.current(), false);
});

test('unavailable probes never seed a success and are retried', async () => {
  fs.writeFileSync(file, 'unprobed');
  const pending = await resolveOpenCodeAdapter({ resolveBinary, probe: async () => unavailable });
  assert.equal(pending.refusal?.code, 'opencode_probe_unavailable');
  const verified = await resolveOpenCodeAdapter({ resolveBinary, probe: async () => ({ ...unavailable, storeVerified: true }) });
  assert.equal(verified.adapter, OPENCODE_GEN2_ADAPTER);
  assert.equal((await probeOpenCodeRuntime(file, async () => failed)).verdict, 'failed');
});

test('a simultaneous waiter cannot inherit a raced success or a transient error', async () => {
  fs.writeFileSync(file, 'first race');
  const probe = async () => {
    await new Promise(resolve => setTimeout(resolve, 20));
    fs.writeFileSync(file, 'after race');
    return passed;
  };
  const results = await Promise.all([probeOpenCodeRuntime(file, probe), probeOpenCodeRuntime(file, probe)]);
  assert.ok(results.every(result => result.check === 'identity'));
  assert.equal((await probeOpenCodeRuntime(file, async () => { throw new Error('transient'); })).check, 'identity');
  assert.equal((await probeOpenCodeRuntime(file, async () => passed)).verdict, 'passed');
});

test('a successful executable cannot authorize a wrapper at a different location', async () => {
  fs.writeFileSync(file, 'same bytes, different surrounding installation');
  assert.equal((await probeOpenCodeRuntime(file, async () => passed)).verdict, 'passed');
  const copy = path.join(sandboxRoot, 'copy');
  fs.copyFileSync(file, copy);
  assert.equal((await probeOpenCodeRuntime(copy, async () => failed)).verdict, 'failed');
  assert.equal((await probeOpenCodeRuntime(file, async () => passed)).verdict, 'failed');
});
