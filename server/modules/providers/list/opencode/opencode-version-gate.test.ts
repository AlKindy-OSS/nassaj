/** ADR-268: a turn needs a known, supported OpenCode generation before spawn. */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  OPENCODE_MAJOR_UNSUPPORTED_CODE,
  OPENCODE_NOT_FOUND_CODE,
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

test('a binary that prints a usage text with digits is refused', async () => {
  const usage = deps('Usage: opencode [command]\n  --port <n>  2.0.0 compatible, timeout 30.5s');
  assert.ok(await openCodeMajorRefusal(usage.value, new Map()));
});

test('a future OpenCode major is refused with the typed code and Arabic text', async () => {
  const { value, calls } = deps('3.0.0\n');
  const refusal = await openCodeMajorRefusal(value, new Map());
  assert.ok(refusal instanceof Error);
  assert.equal(refusal.code, OPENCODE_MAJOR_UNSUPPORTED_CODE);
  assert.equal(refusal.installedVersion, '3.0.0');
  assert.match(refusal.message, /OpenCode/u);
  assert.match(refusal.message, /غير مدعوم/u);
  assert.deepEqual(calls, ['/home/op/.opencode/bin/opencode --version']);
});

test('OpenCode 1.x requires an upgrade', async () => {
  assert.ok(await openCodeMajorRefusal(deps('1.18.32').value, new Map()));
  assert.ok(await openCodeMajorRefusal(deps('1.19.6').value, new Map()));
});

test('T-2255: on Windows an OpenCode that is not there is refused as not found; elsewhere as before', async () => {
  const missing = deps(null, { resolveBinary: () => { throw new Error('not installed'); } }).value;
  const onWindows = (await resolveOpenCodeAdapter({ ...missing, platform: 'win32' }, new Map())).refusal;
  assert.equal(onWindows?.code, OPENCODE_NOT_FOUND_CODE);
  assert.match(onWindows?.message ?? '', /غير موجود/u);
  assert.equal((await resolveOpenCodeAdapter({ ...missing, platform: 'linux' }, new Map())).refusal?.code, OPENCODE_MAJOR_UNSUPPORTED_CODE);
  assert.equal((await resolveOpenCodeAdapter({ ...deps('1.19.6').value, platform: 'win32' }, new Map())).refusal?.code,
    OPENCODE_MAJOR_UNSUPPORTED_CODE);
});

test('an unreadable or unresolvable version refuses launch', async () => {
  assert.ok(await openCodeMajorRefusal(deps(null).value, new Map()));
  assert.ok(await openCodeMajorRefusal(deps('garbage').value, new Map()));
  const unresolved = deps('2.0.0', { resolveBinary: () => { throw new Error('not installed'); } });
  assert.ok(await openCodeMajorRefusal(unresolved.value, new Map()));
  assert.deepEqual(unresolved.calls, []);
  const failing = deps('2.0.0', { runVersion: async () => { throw new Error('spawn EACCES'); } });
  assert.ok(await openCodeMajorRefusal(failing.value, new Map()));
});

test('the version is read once per binary identity and re-read after it changes', async () => {
  const cache = new Map();
  let key = 'k1';
  const { value, calls } = deps('1.18.32', { fileKey: () => key });
  assert.equal((await resolveOpenCodeAdapter(value, cache)).refusal?.installedVersion, '1.18.32');
  assert.equal((await resolveOpenCodeAdapter(value, cache)).refusal?.installedVersion, '1.18.32');
  assert.equal(calls.length, 1);
  key = 'k2';
  const updated = deps('opencode v2.6.4', { fileKey: () => key });
  assert.equal((await resolveOpenCodeAdapter(updated.value, cache)).adapter?.generation, 2);
  assert.equal(updated.calls.length, 1);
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
