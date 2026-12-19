/**
 * B-2078 — an installed OpenCode 2 is refused before any OpenCode/GLM spawn with a
 * typed error, instead of failing 30 s later on the parity hello. OpenCode 1 passes,
 * and a version that cannot be resolved or read passes too (unchanged behaviour: the
 * parity hello stays the fail-closed gate for that case).
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  OPENCODE_MAJOR_UNSUPPORTED_CODE,
  openCodeMajorOf,
  resolveOpenCodeAdapter,
  type OpenCodeVersionGateDeps,
} from './opencode-version-gate.js';

/** ADR-268: the gate now answers with the adapter or the refusal; these checks read the refusal. */
async function openCodeMajorRefusal(value: OpenCodeVersionGateDeps, cache: Map<string, string>) {
  return (await resolveOpenCodeAdapter(value, cache)).refusal;
}

function deps(output: string | null, overrides: Partial<OpenCodeVersionGateDeps> = {}) {
  const calls: string[] = [];
  const value: OpenCodeVersionGateDeps = {
    resolveBinary: () => '/home/op/.opencode/bin/opencode',
    runVersion: async (cmd, args) => {
      calls.push(`${cmd} ${args.join(' ')}`);
      return output;
    },
    fileKey: () => 'ino:1:size:2:mtime:3',
    ...overrides,
  };
  return { value, calls };
}

test('openCodeMajorOf parses plain and banner version output', () => {
  assert.equal(openCodeMajorOf('1.18.32\n'), 1);
  assert.equal(openCodeMajorOf('opencode v2.6.4'), 2);
  assert.equal(openCodeMajorOf('10.0.0'), 10);
  assert.equal(openCodeMajorOf(''), null);
  assert.equal(openCodeMajorOf(null), null);
  assert.equal(openCodeMajorOf('unknown'), null);
});

test('only a whole gen-1 or gen-2 version line parses; stray numbers are unreadable', () => {
  assert.equal(openCodeMajorOf('1.19.6'), 1);
  assert.equal(openCodeMajorOf('1.19.6-beta.2\n'), 1);
  assert.equal(openCodeMajorOf('opencode v2.6.4'), 2);
  assert.equal(openCodeMajorOf('opencode v2.6.4-rc.1'), 2);
  for (const raw of [
    'Usage: opencode run [message..]\n  --port  default 4096, retries 2.5 times',
    '{"type":"text","sessionID":"oc-perm-1","time":"2026.12.19"}',
    'opencode 2.6.4', 'v2.6.4', '2.6', '1.19.6 extra', 'opencode v2.6.4\n1.19.6',
  ]) assert.equal(openCodeMajorOf(raw), null, raw);
});

test('a binary that prints a usage text with digits is admitted, not refused', async () => {
  const usage = deps('Usage: opencode [command]\n  --port <n>  2.0.0 compatible, timeout 30.5s');
  assert.equal(await openCodeMajorRefusal(usage.value, new Map()), null);
});

test('an installed OpenCode 2 is refused with the typed code and Arabic text', async () => {
  const { value, calls } = deps('2.6.4\n');
  const refusal = await openCodeMajorRefusal(value, new Map());
  assert.ok(refusal instanceof Error);
  assert.equal(refusal.code, OPENCODE_MAJOR_UNSUPPORTED_CODE);
  assert.equal(refusal.installedVersion, '2.6.4');
  assert.match(refusal.message, /OpenCode 2/u);
  assert.match(refusal.message, /نسّاج/u);
  assert.deepEqual(calls, ['/home/op/.opencode/bin/opencode --version']);
});

test('OpenCode 1.x is admitted', async () => {
  assert.equal(await openCodeMajorRefusal(deps('1.18.32').value, new Map()), null);
  assert.equal(await openCodeMajorRefusal(deps('1.19.6').value, new Map()), null);
});

test('an unreadable or unresolvable version is admitted as today', async () => {
  assert.equal(await openCodeMajorRefusal(deps(null).value, new Map()), null);
  assert.equal(await openCodeMajorRefusal(deps('garbage').value, new Map()), null);
  const unresolved = deps('2.0.0', { resolveBinary: () => { throw new Error('not installed'); } });
  assert.equal(await openCodeMajorRefusal(unresolved.value, new Map()), null);
  assert.deepEqual(unresolved.calls, []);
  const failing = deps('2.0.0', { runVersion: async () => { throw new Error('spawn EACCES'); } });
  assert.equal(await openCodeMajorRefusal(failing.value, new Map()), null);
});

test('the version is read once per binary identity and re-read after it changes', async () => {
  const cache = new Map();
  let key = 'k1';
  const { value, calls } = deps('1.18.32', { fileKey: () => key });
  await openCodeMajorRefusal(value, cache);
  await openCodeMajorRefusal(value, cache);
  assert.equal(calls.length, 1);
  key = 'k2';
  await openCodeMajorRefusal(value, cache);
  assert.equal(calls.length, 2);
});

test('an unreadable version is not cached, so the next spawn reads again', async () => {
  const cache = new Map();
  const { value, calls } = deps(null);
  await openCodeMajorRefusal(value, cache);
  await openCodeMajorRefusal(value, cache);
  assert.equal(calls.length, 2);
});

test('spawnOpenCode refuses on the gate before the permission resolver and any spawn', async () => {
  const fs = await import('node:fs');
  const source = fs.readFileSync(new URL('../../../../opencode-cli.js', import.meta.url), 'utf8');
  const gate = source.indexOf('const { adapter: openCode, refusal: majorRefusal } = await resolveOpenCodeAdapter(');
  const promise = source.indexOf('return new Promise((resolve, reject) => {', gate);
  const thrown = source.indexOf('if (majorRefusal) throw majorRefusal;');
  const resolver = source.indexOf('permissionLaunch = openCode.permissions.resolveLaunch(', thrown);
  const spawned = source.indexOf('openCode.launch.spawnTurn({');
  assert.ok(gate > 0 && promise > gate, 'gate is awaited before the run promise');
  assert.ok(thrown > promise && resolver > thrown && resolver - thrown < 120, 'refusal precedes the resolver');
  assert.ok(spawned > resolver, 'no spawn before the refusal');
});
